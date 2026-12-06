// Offboarding (M10-T4, spec §6.3 e §7; DUVIDAS Q7 e Q16): a conta cancelada fica em leitura e
// exportacao por N dias (90, PULSO_DIAS_ATE_PURGE); 7 dias antes do fim o cron manda o aviso final
// e gera a exportacao obrigatoria; no fim do prazo o cron enfileira o `tenant.purge` em ensaio
// (dryRun: so o relatorio) e, um dia depois (e pelo menos 7 dias depois do aviso), o real.
//
// O purge real:
//   1. rele a conta: so segue se ainda esta `cancelled`, com o mesmo cancelamento do pedido e com o
//      prazo vencido (conta reativada aborta, com auditoria);
//   2. exige uma exportacao pronta de cada clinica feita depois do cancelamento (Q16). Faltando,
//      gera agora, manda o link e adia o purge por 72 h (a validade do link);
//   3. marca `purge_started_at` (dai em diante a conta nao e reativada nem exporta de novo);
//   4. tira a instancia do WhatsApp gerenciado (melhor esforco) e apaga os objetos do storage de
//      cada clinica (inclusive os pacotes de exportacao: a plataforma nao guarda prontuario, Q16);
//   5. numa tx apaga as clinicas (as linhas filhas vao em cascata), o audit_log delas, os usuarios
//      que so existiam nelas e os e-mails da outbox para eles; mantem a conta (registro minimo de
//      faturamento) com `purged_at`, as assinaturas, os eventos de cobranca sem o payload, o
//      registro das exportacoes (`purged`) e a platform_audit;
//   6. varre o storage de novo (pacote gravado no meio do caminho) e audita.
// O ensaio so le e audita o relatorio. Tudo com relogio injetado (`agora`).
//
// Revisao de seguranca M10y:
//   I-1  PULSO_PURGE_REAL=0 tambem para o purge real que ja estava na fila (aborta e audita);
//   I-2  pedido de exportacao pendente ha menos de 2 h adia o purge (o pacote ainda vai ao
//        storage); a exportacao rele a conta depois do `put` e apaga o pacote se o purge comecou;
//   I-3  a exportacao obrigatoria roda na fila dela (uma por conta); a que falhou por tamanho nao
//        libera o purge: adia e alerta a plataforma (`tenant.purge.alert`);
//   menor 4  chave do storage que nao passa no `assertKey` e pulada com log;
//   menor 5  e-mails apagados pela conta (`email_outbox.account_id`); sem conta, so os de
//        verificacao e de senha dos usuarios apagados.
//
// Revisao M11 (filas):
//   menor 4  na tx do passo 5 saem do `pgboss.job` os jobs com `data->>'clinicId'` das clinicas
//        apagadas, em todas as filas (inclusive `*.dead` e os concluidos): o payload do
//        `wa.inbound`, `webhook.deliver`, `ai.reply` e `wa.send` tem telefone, nome e texto;
//   menor 5  a instancia `pulso_<clinica>` da Evolution (provedor gerenciado ou com o token do
//        gerenciado ainda gravado, ex.: `sairDoGerenciado` que falhou) que nao sai no passo 4
//        (rede, Evolution fora, worker sem PULSO_EVOLUTION_URL) vira o job `wa.instance.del`, com
//        retentativa; o payload e so o nome;
//   menor 8  a foto da pessoa fica em `users/<userId>/` (fora do prefixo da clinica): o purge so
//        apaga `users/<id>/` dos usuarios apagados no passo 5 (quem continua em outra conta fica).
import { forNoKeyUpdate, lockResource } from "../data/locks.mjs";
import { diasAtePurge } from "../billing/crons.mjs";
import { QUEUES } from "../jobs/boss.mjs";
import { chaveWaInstanceDel, removerInstancia } from "../jobs/handlers/wa-instance-del.mjs";
import { auditarPlataforma } from "../platform/audit.mjs";
import { prefixoDaClinica, prefixoDoUsuario } from "../storage/index.mjs";
import { apagarOuAgendar } from "../storage/limpeza.mjs";
import { nomeDaInstancia } from "../wa/evolution-client.mjs";
import {
  ERRO_GRANDE_DEMAIS,
  EXPORTACAO_EM_CURSO_MS,
  FORA_DA_EXPORTACAO,
  TABELAS_DA_CLINICA,
  VALIDADE_LINK_MS,
  chaveDaFilaExportacao,
  chaveValida,
  exportarConta,
} from "./exportacao.mjs";

const DIA = 86_400_000;
/** Exportacao grande demais: o purge confere de novo no dia seguinte (o suporte resolve antes). */
const ESPERA_GRANDE_DEMAIS_MS = DIA;
/** E-mails sem conta que sao do proprio usuario (saem com ele). */
const EMAILS_DO_USUARIO = Object.freeze(["verificar-email", "redefinir-senha"]);

/** O purge real esta ligado? (`PULSO_PURGE_REAL=0` desliga; o ensaio continua.) */
export const purgeRealLigado = (env = process.env) => env.PULSO_PURGE_REAL !== "0";

const marcas = (n) => Array.from({ length: n }, () => "?").join(", ");

/** Prazo do purge (cancelamento + N dias) ou null se a data e ilegivel. */
export function prazoDoPurge(cancelledAt, env = process.env) {
  const t = Date.parse(String(cancelledAt || ""));
  return Number.isFinite(t) ? new Date(t + diasAtePurge(env) * DIA) : null;
}

/** Linhas da clinica por tabela (as mesmas tabelas da exportacao e as de fora dela). */
async function contarLinhas(db, clinicId) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const t of TABELAS_DA_CLINICA) {
    const sql = t.sql ? `SELECT COUNT(*) AS n FROM (${t.sql}) x` : `SELECT COUNT(*) AS n FROM ${t.tabela} WHERE clinic_id = ?`;
    out[t.tabela] = Number((await db.one(sql, [clinicId]))?.n || 0);
  }
  for (const t of Object.keys(FORA_DA_EXPORTACAO)) out[t] = Number((await db.one(`SELECT COUNT(*) AS n FROM ${t} WHERE clinic_id = ?`, [clinicId]))?.n || 0);
  return out;
}

/** Usuarios que so existem nas clinicas da conta (nem admin da plataforma, nem dono de outra conta viva). */
async function usuariosSoDaConta(db, conta, ids) {
  const membros = ids.length ? `u.id IN (SELECT user_id FROM clinic_members WHERE clinic_id IN (${marcas(ids.length)}))` : "FALSE";
  const fora = ids.length ? `AND m.clinic_id NOT IN (${marcas(ids.length)})` : "";
  return db.all(
    `SELECT u.id, u.email FROM users u
      WHERE (${membros} OR u.id = ?)
        AND NOT EXISTS (SELECT 1 FROM clinic_members m WHERE m.user_id = u.id ${fora})
        AND NOT EXISTS (SELECT 1 FROM platform_admins p WHERE p.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.owner_user_id = u.id AND a.id <> ? AND a.purged_at IS NULL)
      ORDER BY u.id`,
    [...ids, conta.owner_user_id || "", ...ids, conta.id],
  );
}

/** E-mails da outbox que saem com a conta: os dela e, sem conta, os de verificacao/senha dos usuarios apagados. */
function filtroDosEmails(nUsuarios) {
  const doUsuario = nUsuarios
    ? ` OR (account_id IS NULL AND template IN (${marcas(EMAILS_DO_USUARIO.length)}) AND lower(to_email) IN (${marcas(nUsuarios)}))`
    : "";
  return `(account_id = ?${doUsuario})`;
}
const paramsDosEmails = (accountId, usuarios) =>
  usuarios.length ? [accountId, ...EMAILS_DO_USUARIO, ...usuarios.map((u) => String(u.email).toLowerCase())] : [accountId];

/**
 * Relatorio do que o purge apagaria (so leitura).
 * @param {import("../data/types.mjs").Db} db
 * @param {any} storage
 * @param {any} conta linha de accounts
 */
export async function relatorioDoPurge(db, storage, conta) {
  const clinicas = await db.all("SELECT id, name FROM clinics WHERE account_id = ? ORDER BY created_at, id", [conta.id]);
  const ids = clinicas.map((c) => c.id);
  const porClinica = [];
  for (const c of clinicas) {
    const objetos = storage ? await storage.list(prefixoDaClinica(c.id)) : [];
    porClinica.push({ id: c.id, name: c.name, linhas: await contarLinhas(db, c.id), arquivos: objetos.length, bytes: objetos.reduce((s, o) => s + Number(o.size || 0), 0) });
  }
  const usuarios = await usuariosSoDaConta(db, conta, ids);
  const emails = Number((await db.one(`SELECT COUNT(*) AS n FROM email_outbox WHERE ${filtroDosEmails(usuarios.length)}`, paramsDosEmails(conta.id, usuarios)))?.n || 0);
  const exportacoes = await db.all("SELECT id, clinic_id, status, origin, created_at, ready_at FROM tenant_exports WHERE account_id = ? ORDER BY created_at", [conta.id]);
  return {
    accountId: conta.id,
    status: conta.status,
    cancelledAt: conta.cancelled_at || null,
    clinicas: porClinica,
    usuarios: usuarios.length,
    emailsNaOutbox: emails,
    eventosDeCobranca: Number((await db.one("SELECT COUNT(*) AS n FROM billing_events WHERE account_id = ?", [conta.id]))?.n || 0),
    exportacoes: exportacoes.map((e) => ({ id: e.id, clinicId: e.clinic_id, status: e.status, origin: e.origin, createdAt: e.created_at, readyAt: e.ready_at })),
  };
}

/** Motivo para nao apagar agora (ou null). */
function bloqueio(conta, { agora, env, cancelledAt }) {
  if (!conta) return "conta_inexistente";
  if (conta.purged_at) return "ja_apagada";
  if (conta.status !== "cancelled") return "conta_reativada";
  if (cancelledAt && conta.cancelled_at !== cancelledAt) return "cancelamento_mudou";
  const prazo = prazoDoPurge(conta.cancelled_at, env);
  if (!prazo || prazo.getTime() > agora.getTime()) return "prazo_nao_venceu";
  return null;
}

const auditar = (db, action, conta, motivo, meta) =>
  auditarPlataforma(db, null, { action, targetType: "account", targetId: conta?.id || "", reason: motivo, meta, adminUserId: null });

/**
 * Revisao M11 (filas, menor 5): tira da Evolution a instancia de cada clinica gerenciada (ou que
 * ainda tem o token do gerenciado). A que nao sai agora vai para a fila `wa.instance.del` (com
 * retentativa). Devolve quantas ficaram para a fila (ou so no log, sem fila).
 * @param {import("../data/types.mjs").Db} db
 * @param {{ wa?: any, enfileirar?: any, log?: any }} deps
 * @param {string[]} ids
 */
async function tirarInstancias(db, { wa, enfileirar, log }, ids) {
  if (!ids.length) return 0;
  const gerenciadas = await db.all(
    `SELECT clinic_id FROM wa_connections WHERE (provider = 'evolution_managed' OR managed_token_hash IS NOT NULL) AND clinic_id IN (${marcas(ids.length)}) ORDER BY clinic_id`,
    ids,
  );
  let pendentes = 0;
  for (const g of gerenciadas) {
    const nome = nomeDaInstancia(g.clinic_id);
    if (wa?.evolution) {
      try {
        await removerInstancia(wa.evolution, nome);
        continue;
      } catch (e) {
        log.error?.(`[purge] instancia ${nome} nao saiu da Evolution agora: ${/** @type {any} */ (e)?.message || e}`);
      }
    }
    pendentes += 1;
    if (!enfileirar) {
      log.error?.(`[purge] instancia ${nome} ficou na Evolution (sem fila para tentar de novo): apague pelo runbook do Evolution travado`);
      continue;
    }
    await enfileirar(QUEUES.WA_INSTANCE_DEL, { instance: nome }, { singletonKey: chaveWaInstanceDel(nome) }).catch((e) =>
      log.error?.(`[purge] wa.instance.del de ${nome} nao entrou na fila: ${/** @type {any} */ (e)?.message || e}`),
    );
  }
  return pendentes;
}

/**
 * `users/<id>/` de cada usuario apagado. Roda depois do commit (as linhas ja sairam): falha do
 * storage num objeto vira `storage.del` com retentativa; falha ao listar fica no log (sem linha no
 * banco, o objeto nao e mais servido por ninguem).
 */
async function apagarArquivosDeUsuarios(storage, db, userIds, log) {
  let n = 0;
  for (const id of userIds) {
    let prefixo;
    let lista = [];
    try {
      prefixo = prefixoDoUsuario(id);
      lista = await storage.list(prefixo);
    } catch (e) {
      log.error?.(`[purge] arquivos do usuario ${id} nao listados: ${/** @type {any} */ (e)?.message || e}`);
      continue;
    }
    for (const o of lista) {
      if (!chaveValida(o.key, log) || !String(o.key).startsWith(prefixo)) continue;
      await apagarOuAgendar(storage, db, o.key, log);
      n += 1;
    }
  }
  return n;
}

async function apagarStorage(storage, ids, log) {
  let n = 0;
  for (const id of ids) {
    const prefixo = prefixoDaClinica(id);
    for (const o of await storage.list(prefixo)) {
      // Revisao M10y (menor 4): chave torta (ou de fora do prefixo) e pulada, nunca derruba o purge.
      if (!chaveValida(o.key, log) || !String(o.key).startsWith(prefixo)) continue;
      await storage.del(o.key);
      n += 1;
    }
  }
  if (n) log.log?.(`[purge] ${n} objetos apagados do storage`);
  return n;
}

/**
 * `tenant.purge` de uma conta.
 * @param {import("../data/types.mjs").Db} db
 * @param {{ storage: any, mailer?: any, wa?: any, log?: any, agora?: Date, env?: Record<string, string|undefined>, enfileirar?: ((fila: string, dados: object, opts?: object) => Promise<any>)|null, jobId?: string|null }} deps
 * @param {{ accountId: string, dryRun?: boolean, cancelledAt?: string, motivo?: string }} data
 */
export async function purgarConta(db, deps, data) {
  const { storage, mailer = null, wa = null, log = console, agora = new Date(), env = process.env, enfileirar = null, jobId = null } = deps;
  const accountId = String(data?.accountId || "");
  // Sem `dryRun: false` explicito e ensaio: nada se apaga por engano.
  const ensaio = data?.dryRun !== false;
  const motivo = String(data?.motivo || "cancelada").slice(0, 200);
  const cancelledAt = data?.cancelledAt ? String(data.cancelledAt) : null;
  const conta = accountId ? await db.one("SELECT * FROM accounts WHERE id = ?", [accountId]) : null;

  // Revisao M10y (I-1): a chave desligada para tambem o real que ja estava na fila.
  if (!ensaio && !purgeRealLigado(env)) {
    if (conta) await auditar(db, "tenant.purge.aborted", conta, motivo, { motivo: "purge_real_desligado", dryRun: false, status: conta.status, cancelledAt: conta.cancelled_at || null });
    log.info?.(`[purge] conta ${accountId}: purge real desligado (PULSO_PURGE_REAL=0)`);
    return { abortado: "purge_real_desligado", dryRun: false };
  }

  const barrado = bloqueio(conta, { agora, env, cancelledAt });
  if (barrado && barrado !== "ja_apagada") {
    if (conta) await auditar(db, "tenant.purge.aborted", conta, motivo, { motivo: barrado, dryRun: ensaio, status: conta.status, cancelledAt: conta.cancelled_at || null });
    log.info?.(`[purge] conta ${accountId}: abortado (${barrado})`);
    return { abortado: barrado, dryRun: ensaio };
  }
  if (barrado === "ja_apagada") return { jaApagada: true, dryRun: ensaio };

  if (ensaio) {
    const relatorio = await relatorioDoPurge(db, storage, conta);
    await auditar(db, "tenant.purge.dry_run", conta, motivo, relatorio);
    return { dryRun: true, relatorio };
  }

  /** Reagenda o proprio purge real (so com a chave ligada e com fila). */
  const reagendar = async (depois) => {
    if (!enfileirar || !purgeRealLigado(env)) return false;
    await enfileirar(QUEUES.TENANT_PURGE, { accountId: conta.id, dryRun: false, cancelledAt: conta.cancelled_at, motivo }, { startAfter: depois });
    return true;
  };

  // 2. Exportacao obrigatoria (Q16): uma pronta por clinica, feita depois do cancelamento.
  const semExportacao = await db.all(
    `SELECT c.id,
            (SELECT e.error FROM tenant_exports e WHERE e.clinic_id = c.id AND e.account_id = c.account_id AND e.created_at >= ?
              ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS ultimo_erro,
            (SELECT e.status FROM tenant_exports e WHERE e.clinic_id = c.id AND e.account_id = c.account_id AND e.created_at >= ?
              ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS ultimo_status
       FROM clinics c WHERE c.account_id = ?
        AND NOT EXISTS (SELECT 1 FROM tenant_exports e WHERE e.clinic_id = c.id AND e.account_id = c.account_id AND e.status IN ('ready', 'expired') AND e.created_at >= ?)
      ORDER BY c.id`,
    [conta.cancelled_at, conta.cancelled_at, conta.id, conta.cancelled_at],
  );
  // Revisao M10y (I-3): a ultima exportacao da clinica falhou por tamanho: pedir de novo falharia
  // igual. Adia, alerta a plataforma (o suporte aumenta o teto ou entrega por outro meio e gera a
  // exportacao pelo superadmin) e confere de novo no dia seguinte.
  const grandes = semExportacao.filter((c) => c.ultimo_status === "failed" && String(c.ultimo_erro || "").startsWith(ERRO_GRANDE_DEMAIS));
  if (grandes.length) {
    const depois = new Date(agora.getTime() + ESPERA_GRANDE_DEMAIS_MS);
    const reagendado = await reagendar(depois);
    await auditar(db, "tenant.purge.alert", conta, "exportação obrigatória grande demais", { motivo: "exportacao_grande_demais", clinicas: grandes.map((c) => c.id), ate: depois.toISOString(), reagendado });
    await auditar(db, "tenant.purge.postponed", conta, motivo, { motivo: "exportacao_grande_demais", clinicas: grandes.map((c) => c.id), ate: depois.toISOString(), reagendado });
    log.error?.(`[purge] conta ${conta.id}: exportacao obrigatoria grande demais (${grandes.map((c) => c.id).join(", ")}); purge adiado`);
    return { adiado: "exportacao_grande_demais", ate: depois.toISOString(), clinicas: grandes.map((c) => c.id) };
  }
  if (semExportacao.length) {
    // Com fila: a exportacao roda no job dela (uma por conta por vez, teto de memoria proprio).
    // Sem fila (script): gera aqui.
    let exportIds = [];
    let jobExportacao = null;
    if (enfileirar) {
      jobExportacao = await enfileirar(
        QUEUES.TENANT_EXPORT,
        { accountId: conta.id, origem: "offboarding", motivo: "exportação obrigatória antes da exclusão" },
        { singletonKey: chaveDaFilaExportacao(conta.id) },
      );
    } else {
      const r = await exportarConta(db, { storage, mailer, log, agora, env, jobId: jobId ? `purge:${jobId}` : null }, { accountId: conta.id, origem: "offboarding", motivo: "exportação obrigatória antes da exclusão" });
      exportIds = r.exportIds || [];
    }
    const depois = new Date(agora.getTime() + VALIDADE_LINK_MS);
    const reagendado = await reagendar(depois);
    await auditar(db, "tenant.purge.postponed", conta, motivo, { motivo: "exportacao_obrigatoria", exportIds, jobExportacao, ate: depois.toISOString(), reagendado });
    return { adiado: "exportacao_obrigatoria", ate: depois.toISOString(), exportIds };
  }

  // 3. Marca o inicio (relendo com a trava da cobranca: a mesma ordem do webhook e do superadmin).
  // Revisao M10y (I-2): com a trava da exportacao, um pedido pendente ha menos de 2 h adia (o
  // pacote dele ainda vai ao storage); pedido novo depois daqui ja ve `purge_started_at`.
  const emCursoDesde = new Date(agora.getTime() - EXPORTACAO_EM_CURSO_MS).toISOString();
  const inicio = await db.tx(async (tx) => {
    await lockResource(tx, "billing-account", conta.id);
    await lockResource(tx, "tenant-export", conta.id);
    const c = await tx.one(`SELECT * FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [conta.id]);
    const b = bloqueio(c, { agora, env, cancelledAt });
    if (b) return { barrado: b, conta: c };
    if (!c.purge_started_at) {
      const pendente = await tx.one("SELECT id FROM tenant_exports WHERE account_id = ? AND status = 'pending' AND created_at > ? ORDER BY created_at LIMIT 1", [c.id, emCursoDesde]);
      if (pendente) return { emCurso: pendente.id, conta: c };
      await tx.run("UPDATE accounts SET purge_started_at = ?, updated_at = ? WHERE id = ?", [agora.toISOString(), agora.toISOString(), c.id]);
    }
    return { conta: c };
  });
  if (inicio.emCurso) {
    const depois = new Date(agora.getTime() + EXPORTACAO_EM_CURSO_MS);
    const reagendado = await reagendar(depois);
    await auditar(db, "tenant.purge.postponed", conta, motivo, { motivo: "exportacao_em_andamento", exportId: inicio.emCurso, ate: depois.toISOString(), reagendado });
    return { adiado: "exportacao_em_andamento", ate: depois.toISOString() };
  }
  if (inicio.barrado) {
    if (inicio.barrado === "ja_apagada") return { jaApagada: true, dryRun: false };
    await auditar(db, "tenant.purge.aborted", inicio.conta, motivo, { motivo: inicio.barrado, dryRun: false });
    return { abortado: inicio.barrado, dryRun: false };
  }

  const relatorio = await relatorioDoPurge(db, storage, inicio.conta);
  const ids = relatorio.clinicas.map((c) => c.id);

  // 4. Fora de tx: WhatsApp gerenciado e storage.
  const instanciasPendentes = await tirarInstancias(db, { wa, enfileirar, log }, ids);
  let objetos = await apagarStorage(storage, ids, log);

  // 5. Banco, numa tx.
  const apagado = await db.tx(async (tx) => {
    await lockResource(tx, "billing-account", conta.id);
    const c = await tx.one(`SELECT * FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [conta.id]);
    if (!c || c.purged_at) return { jaApagada: true };
    const usuarios = await usuariosSoDaConta(tx, c, ids);
    const n = { clinicas: 0, usuarios: 0, auditLog: 0, emails: 0, jobs: 0 };
    if (ids.length) {
      // Revisao M11 (filas, menor 4): jobs das clinicas (o worker que ainda segura um deles so
      // nao consegue concluir; a clinica ja nao existe).
      const temFila = await tx.one("SELECT to_regclass('pgboss.job') IS NOT NULL AS ok");
      if (temFila?.ok) n.jobs = (await tx.run(`DELETE FROM pgboss.job WHERE data->>'clinicId' IN (${marcas(ids.length)})`, ids)).changes;
      n.auditLog = (await tx.run(`DELETE FROM audit_log WHERE clinic_id IN (${marcas(ids.length)})`, ids)).changes;
      n.clinicas = (await tx.run(`DELETE FROM clinics WHERE id IN (${marcas(ids.length)}) AND account_id = ?`, [...ids, c.id])).changes;
    }
    n.emails = (await tx.run(`DELETE FROM email_outbox WHERE ${filtroDosEmails(usuarios.length)}`, paramsDosEmails(c.id, usuarios))).changes;
    if (usuarios.length) {
      n.usuarios = (await tx.run(`DELETE FROM users WHERE id IN (${marcas(usuarios.length)})`, usuarios.map((u) => u.id))).changes;
    }
    // Registro minimo de faturamento: os eventos ficam, sem o payload do provedor.
    await tx.run("UPDATE billing_events SET payload_json = '{\"redacted\":true}' WHERE account_id = ?", [c.id]);
    await tx.run("UPDATE tenant_exports SET status = 'purged', storage_key = NULL WHERE account_id = ?", [c.id]);
    const iso = agora.toISOString();
    await tx.run("UPDATE accounts SET purged_at = ?, owner_user_id = NULL, updated_at = ? WHERE id = ?", [iso, iso, c.id]);
    await auditarPlataforma(tx, null, { action: "tenant.purge", targetType: "account", targetId: c.id, reason: motivo, meta: { ...relatorio, apagado: n }, adminUserId: null });
    return { n, usuarios: usuarios.map((u) => u.id) };
  });
  if (apagado.jaApagada) return { jaApagada: true, dryRun: false };

  // 6. Pacote gravado entre o passo 4 e o 5 (exportacao que estava rodando): sai tambem.
  objetos += await apagarStorage(storage, ids, log);
  // Revisao M11 (filas, menor 8): arquivos dos usuarios apagados (a foto do perfil).
  const objetosDeUsuarios = await apagarArquivosDeUsuarios(storage, db, apagado.usuarios || [], log);
  log.info?.(`[purge] conta ${conta.id} apagada: ${JSON.stringify(apagado.n)}, ${objetos} objetos, ${objetosDeUsuarios} de usuarios`);
  return { purgada: true, apagado: { ...apagado.n, objetos, objetosDeUsuarios, instanciasPendentes }, relatorio };
}

/**
 * Handler do `tenant.purge`.
 * @param {{ db: import("../data/types.mjs").Db, storage: any, mailer?: any, wa?: any, log?: any, enfileirar?: any, env?: any }} deps
 * @param {{ agora?: () => Date }} [opts]
 */
export function createTenantPurgeHandler(deps, { agora = () => new Date() } = {}) {
  return async (data, job) => purgarConta(deps.db, { ...deps, agora: agora(), jobId: job?.id ? String(job.id) : null }, data || {});
}
