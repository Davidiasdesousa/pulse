// Configuracao dinamica do Traefik do Coolify para os dominios proprios (M8-T3, spec D14).
//
// O job `domains.sync` (disparado ao cadastrar, ativar ou remover um dominio, e por um cron a cada
// 10 min) gera `bioleitura-dominios.yaml` com, por dominio ativo, um router HTTPS (Host(`dominio`),
// entrypoint https, certResolver letsencrypt) e, por dominio ativo ou pendente, um router HTTP so
// para o desafio `/.well-known/pulso/` (revisao M8, I-2), apontando para o service da API. Grava de
// forma atomica (temporario no mesmo diretorio + rename) em PULSO_TRAEFIK_DYNAMIC_DIR (o volume
// /data/coolify/proxy/dynamic, montado so no worker) e marca `routed_at` nos ativos que entraram
// no arquivo: so entao o dominio vai para os links (publicOriginFor).
//
// Quem grava e so o processo com PULSO_TRAEFIK_DYNAMIC_DIR (o worker). A API so dispara o job
// (`criarDisparoSync`); sem a variavel, o disparo na API nao grava nada e o dominio fica sem
// `routed_at` ate o worker rodar.
//
// O cron tambem reverifica os ativos (TXT + desafio HTTP): 3 falhas seguidas e o dominio volta a
// pending, sai do router HTTPS e dos links.
//
// Variaveis:
//  - PULSO_TRAEFIK_DYNAMIC_DIR   diretorio da configuracao dinamica (sem ela, o sync nao grava).
//  - PULSO_TRAEFIK_SERVICE_URL   URL interna da API para o Traefik (ex.: http://pulso-app:4320).
//  - PULSO_TRAEFIK_ENTRYPOINT    entrypoint HTTPS (padrao `https`, o do Coolify).
//  - PULSO_TRAEFIK_ENTRYPOINT_HTTP entrypoint HTTP do desafio (padrao `http`, o do Coolify).
//  - PULSO_TRAEFIK_CERTRESOLVER  resolvedor de certificado (padrao `letsencrypt`).
//
// A emissao real do certificado num dominio de teste e da M9a-T4.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { CAMINHO_DESAFIO, checarDominio, expirarPendentes, resolverTxtPadrao, verificarHttpPadrao } from "./dominios.mjs";
import { forNoKeyUpdate, lockResource } from "./data/locks.mjs";
import { dominioValido } from "./hosts.mjs";
import { jobsDoDb } from "./jobs/boss.mjs";

export const ARQUIVO_TRAEFIK = "bioleitura-dominios.yaml";
export const FILA_DOMINIOS = "domains.sync";
export const CRON_DOMINIOS = "*/10 * * * *";
/** singletonKey do cron (a do disparo e a do boot e `domains.sync`): ver registerDomainJobs. */
export const CHAVE_CRON_DOMINIOS = "domains.sync:cron";
/** Falhas seguidas da reverificacao ate o dominio voltar a pending (revisao M8, I-2). */
export const FALHAS_ATE_SUSPENDER = 3;
const SERVICO = "bioleitura-dominios";

/** Nome de router unico e estavel: `-` vira `--` e `.` vira `-` (a.b.com != a-b.com). */
export function nomeDoRouter(dominio) {
  return `bioleitura-dominio-${dominio.replace(/-/g, "--").replace(/\./g, "-")}`;
}

/**
 * YAML da configuracao dinamica. Dominios invalidos ou repetidos ficam de fora; a ordem e a
 * alfabetica (o arquivo so muda quando a lista muda). Sem dominio, o arquivo continua valido
 * (routers vazio e o service). `status` ausente = ativo. Ativo: router HTTPS + router HTTP do
 * desafio; pendente: so o router HTTP do desafio (`PathPrefix(/.well-known/pulso/)`).
 * @param {{domain: string, status?: string}[]} domains
 * @param {string} serviceUrl
 * @param {{entrypoint?: string, entrypointHttp?: string, certResolver?: string}} [opts]
 * @returns {string}
 */
export function renderTraefikDomains(domains, serviceUrl, { entrypoint = "https", entrypointHttp = "http", certResolver = "letsencrypt" } = {}) {
  let url;
  try {
    url = new URL(String(serviceUrl || ""));
  } catch {
    throw new Error(`serviceUrl invalida: ${serviceUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("serviceUrl precisa ser http(s)");
  const nome = /^[A-Za-z0-9_-]+$/;
  if (!nome.test(entrypoint) || !nome.test(entrypointHttp) || !nome.test(certResolver)) throw new Error("entrypoint e certResolver so com letras, numeros, _ e -");
  const ativos = new Set();
  const todos = new Set();
  for (const d of domains || []) {
    const dom = dominioValido(d?.domain);
    if (!dom) continue;
    todos.add(dom);
    if (!d.status || d.status === "active") ativos.add(dom);
  }
  const lista = [...todos].sort();
  const linhas = [
    "# Gerado pelo Bio Leitura (M8-T3, job domains.sync). Nao edite: o arquivo e regravado a cada mudanca.",
    `# Dominios ativos: ${ativos.size}; so desafio (pendentes): ${lista.length - ativos.size}`,
    "http:",
  ];
  if (!lista.length) {
    linhas.push("  routers: {}");
  } else {
    linhas.push("  routers:");
    for (const d of lista) {
      if (ativos.has(d)) {
        linhas.push(
          `    ${nomeDoRouter(d)}:`,
          `      rule: "Host(\`${d}\`)"`,
          "      entryPoints:",
          `        - ${entrypoint}`,
          `      service: ${SERVICO}`,
          "      tls:",
          `        certResolver: ${certResolver}`,
        );
      }
      linhas.push(
        `    ${nomeDoRouter(d)}-desafio:`,
        `      rule: "Host(\`${d}\`) && PathPrefix(\`${CAMINHO_DESAFIO}\`)"`,
        "      entryPoints:",
        `        - ${entrypointHttp}`,
        `      service: ${SERVICO}`,
      );
    }
  }
  linhas.push(
    "  services:",
    `    ${SERVICO}:`,
    "      loadBalancer:",
    "        passHostHeader: true",
    "        servers:",
    `          - url: "${url.origin}"`,
    "",
  );
  return linhas.join("\n");
}

/**
 * Grava de forma atomica: temporario no mesmo diretorio (mesmo sistema de arquivos), fsync e
 * rename por cima. Quem le (o Traefik) ve o arquivo antigo ou o novo inteiro, nunca pela metade.
 * Devolve false se o conteudo ja era esse (nao regrava).
 * @param {string} dir
 * @param {string} nome
 * @param {string} conteudo
 */
export async function gravarAtomico(dir, nome, conteudo) {
  const destino = path.join(dir, nome);
  try {
    if ((await fs.readFile(destino, "utf8")) === conteudo) return false;
  } catch {
    // nao existe ainda
  }
  const tmp = path.join(dir, `.${nome}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fh = await fs.open(tmp, "w", 0o644);
  try {
    await fh.writeFile(conteudo, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await fs.rename(tmp, destino);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return true;
}

/** Configuracao do sync lida do ambiente, ou null se nao ha diretorio. */
export function configTraefik(env = process.env) {
  const dir = String(env.PULSO_TRAEFIK_DYNAMIC_DIR || "").trim();
  if (!dir) return null;
  return {
    dir,
    serviceUrl: String(env.PULSO_TRAEFIK_SERVICE_URL || `http://127.0.0.1:${env.PORT || 4320}`).trim(),
    entrypoint: String(env.PULSO_TRAEFIK_ENTRYPOINT || "https").trim(),
    entrypointHttp: String(env.PULSO_TRAEFIK_ENTRYPOINT_HTTP || "http").trim(),
    certResolver: String(env.PULSO_TRAEFIK_CERTRESOLVER || "letsencrypt").trim(),
  };
}

/**
 * Reverificacao dos ativos (cron): TXT + desafio HTTP, fora da tx; depois, por dominio, tx com a
 * trava 'clinic-domain' relendo a linha. Sucesso zera as falhas; a 3a falha seguida volta o
 * dominio a pending (sai do router HTTPS e dos links; expira em 7 dias se nao verificar de novo).
 * @param {import("./data/types.mjs").Db} db
 */
export async function reverificarAtivos(db, { resolverTxt = resolverTxtPadrao, verificarHttp = verificarHttpPadrao, log = console, agora = () => new Date() } = {}) {
  const ativos = await db.all("SELECT domain, clinic_id, verification_token, http_proof FROM clinic_domains WHERE status = 'active' ORDER BY domain");
  const out = { ok: 0, falhas: 0, suspensos: 0 };
  for (const row of ativos) {
    const r = await checarDominio(row, { resolverTxt, verificarHttp });
    const iso = agora().toISOString();
    const efeito = await db.tx(async (tx) => {
      await lockResource(tx, "clinic-domain", row.domain);
      const atual = await tx.one(`SELECT status, verification_token, check_failures FROM clinic_domains WHERE domain = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [row.domain, row.clinic_id]);
      if (!atual || atual.status !== "active" || atual.verification_token !== row.verification_token) return "mudou";
      if (r.ok) {
        await tx.run("UPDATE clinic_domains SET check_failures = 0, last_check_at = ?, last_error = NULL, updated_at = ? WHERE domain = ? AND clinic_id = ?", [iso, iso, row.domain, row.clinic_id]);
        return "ok";
      }
      const falhas = Number(atual.check_failures || 0) + 1;
      if (falhas >= FALHAS_ATE_SUSPENDER) {
        await tx.run(
          "UPDATE clinic_domains SET status = 'pending', pending_since = ?, routed_at = NULL, check_failures = 0, last_check_at = ?, last_error = ?, updated_at = ? WHERE domain = ? AND clinic_id = ?",
          [iso, iso, r.falha, iso, row.domain, row.clinic_id],
        );
        return "suspenso";
      }
      await tx.run("UPDATE clinic_domains SET check_failures = ?, last_check_at = ?, last_error = ?, updated_at = ? WHERE domain = ? AND clinic_id = ?", [falhas, iso, r.falha, iso, row.domain, row.clinic_id]);
      return "falha";
    });
    if (efeito === "ok") out.ok += 1;
    else if (efeito === "falha") out.falhas += 1;
    else if (efeito === "suspenso") {
      out.suspensos += 1;
      log?.warn?.(`[dominios] ${row.domain} falhou ${FALHAS_ATE_SUSPENDER} verificacoes seguidas (${r.falha}): voltou a pendente`);
    }
  }
  return out;
}

/**
 * Handler do job `domains.sync`: expira pendentes, reverifica os ativos (so no cron), le os
 * dominios e regrava o YAML se mudou; marca `routed_at` nos ativos que estao no arquivo.
 * @param {import("./data/types.mjs").Db} db
 * @param {{env?: Record<string, string|undefined>, log?: any, reverificar?: boolean, resolverTxt?: any, verificarHttp?: any, agora?: () => Date}} [opts]
 * @returns {Promise<{gravado: boolean, dominios: number, motivo?: string, reverificacao?: object}>}
 */
export async function sincronizarDominios(db, { env = process.env, log = console, reverificar = false, resolverTxt, verificarHttp, agora = () => new Date() } = {}) {
  // Housekeeping (revisao M8, I-1): pendente ha mais de 7 dias sai, mesmo sem o diretorio.
  const expirados = await expirarPendentes(db, agora());
  if (expirados) log?.info?.(`[dominios] ${expirados} dominio(s) pendente(s) expirado(s)`);
  const reverificacao = reverificar ? await reverificarAtivos(db, { resolverTxt, verificarHttp, log, agora }) : undefined;
  const cfg = configTraefik(env);
  if (!cfg) return { gravado: false, dominios: 0, motivo: "sem PULSO_TRAEFIK_DYNAMIC_DIR", ...(reverificacao ? { reverificacao } : {}) };
  // Serializado (revisao M8, menor 4): dois syncs ao mesmo tempo (disparo + cron, dois workers)
  // nao gravam fora de ordem. A leitura do banco vem DEPOIS da trava, entao quem grava por ultimo
  // grava o estado mais novo. A escrita e local (volume do worker) e curta; nada de rede na tx.
  const { gravado, ativos } = await db.tx(async (tx) => {
    await lockResource(tx, "domains-sync", ARQUIVO_TRAEFIK);
    const rows = await tx.all("SELECT domain, status FROM clinic_domains WHERE status IN ('active', 'pending') ORDER BY domain");
    const yaml = renderTraefikDomains(rows, cfg.serviceUrl, cfg);
    const escreveu = await gravarAtomico(cfg.dir, ARQUIVO_TRAEFIK, yaml);
    const lista = [...new Set(rows.filter((r) => r.status === "active").map((r) => r.domain))];
    // O arquivo (novo ou igual) tem o router HTTPS desses: ja podem ir para os links.
    if (lista.length) {
      const iso = agora().toISOString();
      await tx.run(
        `UPDATE clinic_domains SET routed_at = ?, updated_at = ? WHERE status = 'active' AND routed_at IS NULL AND domain IN (${lista.map(() => "?").join(", ")})`,
        [iso, iso, ...lista],
      );
    }
    return { gravado: escreveu, ativos: lista };
  });
  if (gravado) log?.info?.(`[dominios] ${ARQUIVO_TRAEFIK} regravado com ${ativos.length} dominio(s) ativo(s)`);
  return { gravado, dominios: ativos.length, ...(reverificacao ? { reverificacao } : {}) };
}

/**
 * Ponto unico de disparo do sync depois de ativar ou remover um dominio. Com a fila do app
 * (pg-boss da trilha A, vinculada ao db), enfileira `domains.sync` com singletonKey: so o worker
 * (que tem o volume do Traefik) grava, e a fila `stately` segura no maximo um sync esperando.
 * Sem fila (scripts), roda em segundo plano no proprio processo. Devolve a promessa do
 * enfileiramento (nunca rejeita): o router espera o job entrar na fila antes de responder.
 * @param {import("./data/types.mjs").Db} db
 * @param {{env?: Record<string, string|undefined>, log?: any, enfileirar?: ((fila: string, dados: object, opts?: object) => Promise<any>) | null}} [opts]
 */
export function criarDisparoSync(db, { env = process.env, log = console, enfileirar = null } = {}) {
  return async (motivo = "") => {
    const fila = jobsDoDb(db);
    const mandar = enfileirar || (fila ? (f, d, o) => fila.enqueue(f, d, o) : null);
    if (mandar) {
      await mandar(FILA_DOMINIOS, { motivo: motivo || "mudanca" }, { singletonKey: FILA_DOMINIOS }).catch((e) => log?.error?.(`[dominios] ${FILA_DOMINIOS} nao entrou na fila: ${e?.message || e}`));
      return;
    }
    if (!configTraefik(env)) return;
    setImmediate(() => {
      sincronizarDominios(db, { env, log }).catch((e) => log?.error?.(`[dominios] sync falhou: ${e?.message || e}`));
    });
  };
}

/**
 * Registro na fila do app (pg-boss da trilha A, `Jobs` de server/jobs/boss.mjs): handler de
 * `domains.sync`, cron a cada 10 minutos (que tambem reverifica os ativos) e um sync no boot do
 * worker (revisao M8, menor 4). A fila e criada no boot da fila (QUEUE_OPTIONS, `stately`). No
 * papel `api` nao faz nada.
 *
 * Chaves (integracao com a revisao M8): disparo e boot usam `singletonKey = domains.sync` (no
 * maximo um esperando; o que esperar le o banco depois da trava `domains-sync`, entao cobre todas
 * as mudancas anteriores). O cron usa uma chave propria (`domains.sync:cron`) para a reverificacao
 * nunca ser engolida por um disparo que ja estava na fila. Dois syncs seguidos sao inofensivos: a
 * trava serializa e o segundo nao regrava se o arquivo nao mudou.
 * @param {import("./jobs/boss.mjs").Jobs} jobs
 * @param {{db: import("./data/types.mjs").Db, env?: Record<string, string|undefined>, log?: any, resolverTxt?: any, verificarHttp?: any}} deps
 *   resolverTxt/verificarHttp: os mesmos do router de dominios (os testes injetam; padrao: DNS e HTTP reais).
 */
export async function registerDomainJobs(jobs, { db, env = process.env, log = console, resolverTxt = undefined, verificarHttp = undefined }) {
  // O cron (e so ele) manda sem `motivo` e reverifica os ativos; o disparo por mudanca so regrava o arquivo.
  jobs.handle(FILA_DOMINIOS, async (data) => sincronizarDominios(db, { env, log, reverificar: !data?.motivo, resolverTxt, verificarHttp }));
  await jobs.schedule(FILA_DOMINIOS, CRON_DOMINIOS, {}, { singletonKey: CHAVE_CRON_DOMINIOS });
  // Sync no boot do worker: o arquivo nasce/volta ao estado do banco logo que o worker sobe.
  await jobs.enqueue(FILA_DOMINIOS, { motivo: "boot" }, { singletonKey: FILA_DOMINIOS });
}
