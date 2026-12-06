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
import { forNoKeyUpdate, lockResource } from "../data/locks.mjs";
import { diasAtePurge } from "../billing/crons.mjs";
import { QUEUES } from "../jobs/boss.mjs";
import { auditarPlataforma } from "../platform/audit.mjs";
import { prefixoDaClinica } from "../storage/index.mjs";
import { FORA_DA_EXPORTACAO, TABELAS_DA_CLINICA, VALIDADE_LINK_MS, exportarConta } from "./exportacao.mjs";

const DIA = 86_400_000;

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
  const emails = usuarios.length
    ? Number((await db.one(`SELECT COUNT(*) AS n FROM email_outbox WHERE lower(to_email) IN (${marcas(usuarios.length)})`, usuarios.map((u) => String(u.email).toLowerCase())))?.n || 0)
    : 0;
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

async function apagarStorage(storage, ids, log) {
  let n = 0;
  for (const id of ids) {
    for (const o of await storage.list(prefixoDaClinica(id))) {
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

  // 2. Exportacao obrigatoria (Q16): uma pronta por clinica, feita depois do cancelamento.
  const semExportacao = await db.all(
    `SELECT c.id FROM clinics c WHERE c.account_id = ?
        AND NOT EXISTS (SELECT 1 FROM tenant_exports e WHERE e.clinic_id = c.id AND e.account_id = c.account_id AND e.status = 'ready' AND e.created_at >= ?)`,
    [conta.id, conta.cancelled_at],
  );
  if (semExportacao.length) {
    const r = await exportarConta(db, { storage, mailer, log, agora, jobId: jobId ? `purge:${jobId}` : null }, { accountId: conta.id, origem: "offboarding", motivo: "exportação obrigatória antes da exclusão" });
    const depois = new Date(agora.getTime() + VALIDADE_LINK_MS);
    if (enfileirar) {
      await enfileirar(QUEUES.TENANT_PURGE, { accountId: conta.id, dryRun: false, cancelledAt: conta.cancelled_at, motivo }, { startAfter: depois });
    }
    await auditar(db, "tenant.purge.postponed", conta, motivo, { motivo: "exportacao_obrigatoria", exportIds: r.exportIds || [], ate: depois.toISOString(), reagendado: Boolean(enfileirar) });
    return { adiado: "exportacao_obrigatoria", ate: depois.toISOString(), exportIds: r.exportIds || [] };
  }

  // 3. Marca o inicio (relendo com a trava da cobranca: a mesma ordem do webhook e do superadmin).
  const inicio = await db.tx(async (tx) => {
    await lockResource(tx, "billing-account", conta.id);
    const c = await tx.one(`SELECT * FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [conta.id]);
    const b = bloqueio(c, { agora, env, cancelledAt });
    if (b) return { barrado: b, conta: c };
    if (!c.purge_started_at) await tx.run("UPDATE accounts SET purge_started_at = ?, updated_at = ? WHERE id = ?", [agora.toISOString(), agora.toISOString(), c.id]);
    return { conta: c };
  });
  if (inicio.barrado) {
    if (inicio.barrado === "ja_apagada") return { jaApagada: true, dryRun: false };
    await auditar(db, "tenant.purge.aborted", inicio.conta, motivo, { motivo: inicio.barrado, dryRun: false });
    return { abortado: inicio.barrado, dryRun: false };
  }

  const relatorio = await relatorioDoPurge(db, storage, inicio.conta);
  const ids = relatorio.clinicas.map((c) => c.id);

  // 4. Fora de tx: WhatsApp gerenciado e storage.
  if (wa?.disconnectManaged && ids.length) {
    const gerenciadas = await db.all(`SELECT clinic_id FROM wa_connections WHERE provider = 'evolution_managed' AND clinic_id IN (${marcas(ids.length)})`, ids);
    for (const g of gerenciadas) {
      await wa.disconnectManaged(g.clinic_id, { wipe: true }).catch((e) => log.error?.(`[purge] whatsapp de ${g.clinic_id}: ${/** @type {any} */ (e)?.message || e}`));
    }
  }
  let objetos = await apagarStorage(storage, ids, log);

  // 5. Banco, numa tx.
  const apagado = await db.tx(async (tx) => {
    await lockResource(tx, "billing-account", conta.id);
    const c = await tx.one(`SELECT * FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [conta.id]);
    if (!c || c.purged_at) return { jaApagada: true };
    const usuarios = await usuariosSoDaConta(tx, c, ids);
    const n = { clinicas: 0, usuarios: 0, auditLog: 0, emails: 0 };
    if (ids.length) {
      n.auditLog = (await tx.run(`DELETE FROM audit_log WHERE clinic_id IN (${marcas(ids.length)})`, ids)).changes;
      n.clinicas = (await tx.run(`DELETE FROM clinics WHERE id IN (${marcas(ids.length)}) AND account_id = ?`, [...ids, c.id])).changes;
    }
    if (usuarios.length) {
      n.emails = (await tx.run(`DELETE FROM email_outbox WHERE lower(to_email) IN (${marcas(usuarios.length)})`, usuarios.map((u) => String(u.email).toLowerCase()))).changes;
      n.usuarios = (await tx.run(`DELETE FROM users WHERE id IN (${marcas(usuarios.length)})`, usuarios.map((u) => u.id))).changes;
    }
    // Registro minimo de faturamento: os eventos ficam, sem o payload do provedor.
    await tx.run("UPDATE billing_events SET payload_json = '{\"redacted\":true}' WHERE account_id = ?", [c.id]);
    await tx.run("UPDATE tenant_exports SET status = 'purged', storage_key = NULL WHERE account_id = ?", [c.id]);
    const iso = agora.toISOString();
    await tx.run("UPDATE accounts SET purged_at = ?, owner_user_id = NULL, updated_at = ? WHERE id = ?", [iso, iso, c.id]);
    await auditarPlataforma(tx, null, { action: "tenant.purge", targetType: "account", targetId: c.id, reason: motivo, meta: { ...relatorio, apagado: n }, adminUserId: null });
    return { n };
  });
  if (apagado.jaApagada) return { jaApagada: true, dryRun: false };

  // 6. Pacote gravado entre o passo 4 e o 5 (exportacao que estava rodando): sai tambem.
  objetos += await apagarStorage(storage, ids, log);
  log.info?.(`[purge] conta ${conta.id} apagada: ${JSON.stringify(apagado.n)}, ${objetos} objetos`);
  return { purgada: true, apagado: { ...apagado.n, objetos }, relatorio };
}

/**
 * Handler do `tenant.purge`.
 * @param {{ db: import("../data/types.mjs").Db, storage: any, mailer?: any, wa?: any, log?: any, enfileirar?: any, env?: any }} deps
 * @param {{ agora?: () => Date }} [opts]
 */
export function createTenantPurgeHandler(deps, { agora = () => new Date() } = {}) {
  return async (data, job) => purgarConta(deps.db, { ...deps, agora: agora(), jobId: job?.id ? String(job.id) : null }, data || {});
}
