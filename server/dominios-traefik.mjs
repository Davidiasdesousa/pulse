// Configuracao dinamica do Traefik do Coolify para os dominios proprios (M8-T3, spec D14).
//
// O job `domains.sync` (disparado ao ativar ou remover um dominio, e por um cron a cada 10 min)
// gera `bioleitura-dominios.yaml` com um router por dominio ativo (Host(`dominio`), entrypoint
// https, certResolver letsencrypt) apontando para o service da API, e grava de forma atomica
// (arquivo temporario no mesmo diretorio + rename) em PULSO_TRAEFIK_DYNAMIC_DIR (o volume
// /data/coolify/proxy/dynamic, montado so no worker). O Traefik recarrega o arquivo sozinho.
//
// Variaveis:
//  - PULSO_TRAEFIK_DYNAMIC_DIR   diretorio da configuracao dinamica (sem ela, o sync nao grava).
//  - PULSO_TRAEFIK_SERVICE_URL   URL interna da API para o Traefik (ex.: http://pulso-app:4320).
//  - PULSO_TRAEFIK_ENTRYPOINT    entrypoint HTTPS (padrao `https`, o do Coolify).
//  - PULSO_TRAEFIK_CERTRESOLVER  resolvedor de certificado (padrao `letsencrypt`).
//
// A emissao real do certificado num dominio de teste e da M9a-T4.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { dominioValido } from "./hosts.mjs";
import { jobsDoDb } from "./jobs/boss.mjs";

export const ARQUIVO_TRAEFIK = "bioleitura-dominios.yaml";
export const FILA_DOMINIOS = "domains.sync";
export const CRON_DOMINIOS = "*/10 * * * *";
const SERVICO = "bioleitura-dominios";

/** Nome de router unico e estavel: `-` vira `--` e `.` vira `-` (a.b.com != a-b.com). */
export function nomeDoRouter(dominio) {
  return `bioleitura-dominio-${dominio.replace(/-/g, "--").replace(/\./g, "-")}`;
}

/**
 * YAML da configuracao dinamica. Dominios invalidos ou repetidos ficam de fora; a ordem e a
 * alfabetica (o arquivo so muda quando a lista muda). Sem dominio, o arquivo continua valido
 * (routers vazio e o service).
 * @param {{domain: string}[]} domains
 * @param {string} serviceUrl
 * @param {{entrypoint?: string, certResolver?: string}} [opts]
 * @returns {string}
 */
export function renderTraefikDomains(domains, serviceUrl, { entrypoint = "https", certResolver = "letsencrypt" } = {}) {
  let url;
  try {
    url = new URL(String(serviceUrl || ""));
  } catch {
    throw new Error(`serviceUrl invalida: ${serviceUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("serviceUrl precisa ser http(s)");
  const nome = /^[A-Za-z0-9_-]+$/;
  if (!nome.test(entrypoint) || !nome.test(certResolver)) throw new Error("entrypoint e certResolver so com letras, numeros, _ e -");
  const lista = [...new Set((domains || []).map((d) => dominioValido(d?.domain)).filter(Boolean))].sort();
  const linhas = [
    "# Gerado pelo Bio Leitura (M8-T3, job domains.sync). Nao edite: o arquivo e regravado a cada mudanca.",
    `# Dominios ativos: ${lista.length}`,
    "http:",
  ];
  if (!lista.length) {
    linhas.push("  routers: {}");
  } else {
    linhas.push("  routers:");
    for (const d of lista) {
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
    certResolver: String(env.PULSO_TRAEFIK_CERTRESOLVER || "letsencrypt").trim(),
  };
}

/**
 * Handler do job `domains.sync`: le os dominios ativos e regrava o YAML se mudou.
 * @param {import("./data/types.mjs").Db} db
 * @param {{env?: Record<string, string|undefined>, log?: any}} [opts]
 * @returns {Promise<{gravado: boolean, dominios: number, motivo?: string}>}
 */
export async function sincronizarDominios(db, { env = process.env, log = console } = {}) {
  const cfg = configTraefik(env);
  if (!cfg) return { gravado: false, dominios: 0, motivo: "sem PULSO_TRAEFIK_DYNAMIC_DIR" };
  const rows = await db.all("SELECT domain FROM clinic_domains WHERE status = 'active' ORDER BY domain");
  const yaml = renderTraefikDomains(rows, cfg.serviceUrl, cfg);
  const gravado = await gravarAtomico(cfg.dir, ARQUIVO_TRAEFIK, yaml);
  if (gravado) log?.info?.(`[dominios] ${ARQUIVO_TRAEFIK} regravado com ${rows.length} dominio(s)`);
  return { gravado, dominios: rows.length };
}

/**
 * Ponto unico de disparo do sync depois de ativar ou remover um dominio. Com a fila do app
 * (pg-boss da trilha A, vinculada ao db), enfileira `domains.sync` com singletonKey: so o worker
 * (que tem o volume do Traefik) grava, e a fila `stately` segura no maximo um sync esperando.
 * Sem fila (scripts), roda em segundo plano no proprio processo.
 * @param {import("./data/types.mjs").Db} db
 * @param {{env?: Record<string, string|undefined>, log?: any, enfileirar?: ((fila: string, dados: object, opts?: object) => Promise<any>) | null}} [opts]
 */
export function criarDisparoSync(db, { env = process.env, log = console, enfileirar = null } = {}) {
  return (motivo = "") => {
    const fila = jobsDoDb(db);
    const mandar = enfileirar || (fila ? (f, d, o) => fila.enqueue(f, d, o) : null);
    if (mandar) {
      mandar(FILA_DOMINIOS, { motivo }, { singletonKey: FILA_DOMINIOS }).catch((e) => log?.error?.(`[dominios] ${FILA_DOMINIOS} nao entrou na fila: ${e?.message || e}`));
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
 * `domains.sync` e cron a cada 10 minutos (mesma chave do disparo, para a fila `stately` valer
 * para os dois). A fila e criada no boot da fila (QUEUE_OPTIONS). No papel `api` nao faz nada.
 * @param {import("./jobs/boss.mjs").Jobs} jobs
 * @param {{db: import("./data/types.mjs").Db, env?: Record<string, string|undefined>, log?: any}} deps
 */
export async function registerDomainJobs(jobs, { db, env = process.env, log = console }) {
  jobs.handle(FILA_DOMINIOS, async () => sincronizarDominios(db, { env, log }));
  await jobs.schedule(FILA_DOMINIOS, CRON_DOMINIOS, {}, { singletonKey: FILA_DOMINIOS });
}
