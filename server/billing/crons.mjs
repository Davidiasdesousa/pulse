// Crons de cobranca (M7-T7, spec §6.3, DUVIDAS Q7 e Q27). Uma execucao diaria as 08:00
// America/Sao_Paulo (fila `billing.daily` do pg-boss, no worker) roda, nesta ordem:
//   1. aviso de fim do teste (D-3 e D-0, e-mail);
//   2. teste vencido -> read_only (e-mail);
//   3. carencia vencida -> read_only (e-mail);
//   4. reconciliacao com listPayments (pagamento que o webhook perdeu);
//   5. conta cancelada (M10-T4): 7 dias antes do fim do prazo (90, Q7) aviso final + exportacao
//      obrigatoria; no fim do prazo, tenant.purge em ensaio e, depois, o real.
// Tudo com relogio injetado (`agora`) para os testes.
//
// Idempotencia: cada acao grava uma linha em billing_events (provider 'pulso', event_id
// `cron:<acao>:<conta>:<referencia>`, unico). Rodar duas vezes no mesmo dia nao manda e-mail em
// dobro nem enfileira duas vezes. As mudancas de status relem a conta dentro da tx com a trava
// `billing-account` antes da linha (M2-T5); e-mail e Asaas ficam fora de tx.
import { forNoKeyUpdate, lockResource } from "../data/locks.mjs";
import { makeId } from "../db.mjs";
import { chaveDaFilaExportacao } from "../lgpd/exportacao.mjs";
import { auditarPlataforma } from "../platform/audit.mjs";
import { origemDoApp } from "../security.mjs";
import { dataBr, enviarAvisoCobranca } from "./avisos.mjs";
import { dataSp } from "./checkout.mjs";
import { EVENTOS_PAGO, carenciaDias, dataDoEvento, lerAtrasos, processarEvento } from "./estado.mjs";

export const FILA_COBRANCA = "billing.daily";
export const CRON_COBRANCA = "0 8 * * *";
export const FUSO_COBRANCA = "America/Sao_Paulo";
export const DIAS_ATE_PURGE_PADRAO = 90;
const DIA = 86_400_000;

/** Dias de leitura e exportacao depois do cancelamento (PULSO_DIAS_ATE_PURGE, padrao 90). */
export function diasAtePurge(env = process.env) {
  const n = Number(env.PULSO_DIAS_ATE_PURGE);
  return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : DIAS_ATE_PURGE_PADRAO;
}

/** Dias de calendario (Brasilia) entre hoje e a data. */
function diasDeCalendario(agora, iso) {
  const a = Date.parse(`${dataSp(agora)}T00:00:00Z`);
  const b = Date.parse(`${dataSp(new Date(iso))}T00:00:00Z`);
  return Math.round((b - a) / DIA);
}

/** Registra a acao do cron; false se ja estava registrada (rodou antes). */
async function marcar(db, { eventId, tipo, accountId, agora, payload = {} }) {
  const r = await db.run(
    `INSERT INTO billing_events (id, provider, event_id, type, account_id, payload_json, event_at, received_at, processed_at)
     VALUES (?, 'pulso', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
    [makeId("bev"), eventId, tipo, accountId, JSON.stringify(payload), agora.toISOString(), agora.toISOString(), agora.toISOString()],
  );
  return r.changes > 0;
}

const jaMarcado = async (db, eventId) => Boolean(await db.one("SELECT 1 AS x FROM billing_events WHERE event_id = ?", [eventId]));

/**
 * 1. E-mail de fim do teste: 3 dias antes e no dia (calendario de Brasilia).
 * @param {import("../data/types.mjs").Db} db
 */
export async function avisarFimDoTeste(db, { agora = new Date(), mailer = null, log = console } = {}) {
  const ate = new Date(agora.getTime() + 4 * DIA).toISOString();
  const contas = await db.all(
    "SELECT id, trial_ends_at FROM accounts WHERE status = 'trial' AND trial_ends_at IS NOT NULL AND trial_ends_at > ? AND trial_ends_at <= ? ORDER BY id",
    // So teste que ainda nao acabou (o que ja acabou recebe o aviso de somente leitura).
    [agora.toISOString(), ate],
  );
  let enviados = 0;
  for (const c of contas) {
    const dias = diasDeCalendario(agora, c.trial_ends_at);
    if (dias !== 3 && dias !== 0) continue;
    const eventId = `cron:trial_d${dias}:${c.id}:${dataSp(new Date(c.trial_ends_at))}`;
    if (!(await marcar(db, { eventId, tipo: `TRIAL_ENDING_D${dias}`, accountId: c.id, agora }))) continue;
    if (await enviarAvisoCobranca(db, mailer, { tipo: "trial-acabando", accountId: c.id, dias }, { log })) enviados += 1;
  }
  return enviados;
}

/**
 * Passa para read_only as contas que casam com `filtro` (relido dentro da tx).
 * @returns {Promise<string[]>} contas que mudaram
 */
async function paraSomenteLeitura(db, { agora, ids, aindaVale, tipo, referencia }) {
  const mudaram = [];
  for (const id of ids) {
    const mudou = await db.tx(async (tx) => {
      await lockResource(tx, "billing-account", id);
      const conta = await tx.one(`SELECT * FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [id]);
      if (!conta || !aindaVale(conta)) return false;
      const iso = agora.toISOString();
      await tx.run("UPDATE accounts SET status = 'read_only', updated_at = ? WHERE id = ?", [iso, id]);
      await marcar(tx, { eventId: `cron:${tipo.toLowerCase()}:${id}:${referencia(conta) || "sem-data"}`, tipo, accountId: id, agora, payload: { de: conta.status } });
      return true;
    });
    if (mudou) mudaram.push(id);
  }
  return mudaram;
}

/**
 * 2. Teste vencido -> read_only. No SaaS, teste sem data conta como vencido (fail-closed).
 * @param {import("../data/types.mjs").Db} db
 */
export async function expirarTestes(db, { agora = new Date(), mailer = null, log = console, env = process.env } = {}) {
  const semData = env.PULSO_SAAS === "1";
  const venceu = (c) => c.status === "trial" && (c.trial_ends_at ? c.trial_ends_at <= agora.toISOString() : semData);
  const ids = (
    await db.all(`SELECT id FROM accounts WHERE status = 'trial' AND (trial_ends_at <= ?${semData ? " OR trial_ends_at IS NULL" : ""}) ORDER BY id`, [agora.toISOString()])
  ).map((r) => r.id);
  const mudaram = await paraSomenteLeitura(db, { agora, ids, aindaVale: venceu, tipo: "TRIAL_EXPIRED", referencia: (c) => c.trial_ends_at });
  for (const id of mudaram) await enviarAvisoCobranca(db, mailer, { tipo: "somente-leitura", accountId: id }, { log });
  return mudaram.length;
}

/**
 * 3. Carencia vencida -> read_only.
 * @param {import("../data/types.mjs").Db} db
 */
export async function expirarCarencias(db, { agora = new Date(), mailer = null, log = console, env = process.env } = {}) {
  const semData = env.PULSO_SAAS === "1";
  const venceu = (c) => c.status === "overdue" && (c.grace_until ? c.grace_until <= agora.toISOString() : semData);
  const ids = (
    await db.all(`SELECT id FROM accounts WHERE status = 'overdue' AND (grace_until <= ?${semData ? " OR grace_until IS NULL" : ""}) ORDER BY id`, [agora.toISOString()])
  ).map((r) => r.id);
  const mudaram = await paraSomenteLeitura(db, { agora, ids, aindaVale: venceu, tipo: "GRACE_EXPIRED", referencia: (c) => c.grace_until });
  for (const id of mudaram) await enviarAvisoCobranca(db, mailer, { tipo: "somente-leitura", accountId: id }, { log });
  return mudaram.length;
}

/** Status de cobranca do Asaas -> evento equivalente (para a reconciliacao). */
const EVENTO_POR_STATUS = {
  CONFIRMED: "PAYMENT_CONFIRMED",
  RECEIVED: "PAYMENT_RECEIVED",
  RECEIVED_IN_CASH: "PAYMENT_RECEIVED",
  OVERDUE: "PAYMENT_OVERDUE",
  REFUNDED: "PAYMENT_REFUNDED",
  CHARGEBACK_REQUESTED: "PAYMENT_CHARGEBACK_REQUESTED",
  CHARGEBACK_DISPUTE: "PAYMENT_CHARGEBACK_DISPUTE",
};

/** Data do "evento" de uma cobranca listada (pagamento, vencimento + 1 dia no atraso). */
function dataDaCobranca(p, tipo) {
  if (tipo === "PAYMENT_OVERDUE") {
    const venc = dataDoEvento(p.dueDate);
    return venc ? new Date(new Date(venc).getTime() + DIA).toISOString() : null;
  }
  return dataDoEvento(p.confirmedDate) || dataDoEvento(p.paymentDate) || dataDoEvento(p.clientPaymentDate) || dataDoEvento(p.dateCreated);
}

/**
 * 4. Reconciliacao: le as cobrancas de cada assinatura no Asaas (fora de tx) e passa as que
 * mudam status pela mesma maquina de estados do webhook, em ordem de data. Evento sintetico com
 * id `reconc:<cobranca>:<status>`: o que o webhook ja aplicou fica sem efeito (ordem por data).
 * @param {import("../data/types.mjs").Db} db
 * @param {{agora?: Date, asaas?: any, log?: any, env?: Record<string, string|undefined>}} [opts]
 */
export async function reconciliar(db, { agora = new Date(), asaas = null, log = console, env = process.env } = {}) {
  if (!asaas) return { contas: 0, eventos: 0, erros: 0 };
  const subs = await db.all(
    `SELECT s.account_id, s.asaas_subscription_id FROM subscriptions s JOIN accounts a ON a.id = s.account_id
      WHERE s.asaas_subscription_id IS NOT NULL AND s.status <> 'cancelled'
        AND a.status IN ('trial', 'active', 'overdue', 'read_only')
      ORDER BY s.account_id`,
  );
  let eventos = 0;
  let erros = 0;
  for (const s of subs) {
    let cobrancas;
    try {
      cobrancas = (await asaas.listPayments({ subscription: s.asaas_subscription_id, limit: 100 })).data;
    } catch (e) {
      erros += 1;
      log?.error?.(`[cobranca] reconciliacao da conta ${s.account_id} falhou: ${/** @type {any} */ (e)?.code || e}`);
      continue;
    }
    // Revisao M7b (I2): o status listado e a verdade de agora. A data do pagamento so tem o dia
    // (00:00), mais antiga que o OVERDUE do mesmo dia; o pagamento de uma cobranca que a conta
    // tem em atraso entra com a data de agora.
    const emAtraso = new Set(lerAtrasos((await db.one("SELECT overdue_payment_ids FROM accounts WHERE id = ?", [s.account_id]))?.overdue_payment_ids));
    const evs = [];
    for (const p of cobrancas) {
      const tipo = EVENTO_POR_STATUS[String(p?.status || "")];
      if (!tipo || !p?.id) continue;
      const eventAt = EVENTOS_PAGO.has(tipo) && emAtraso.has(String(p.id)) ? agora.toISOString() : dataDaCobranca(p, tipo);
      if (!eventAt) continue;
      evs.push({
        eventId: `reconc:${String(p.id).slice(0, 120)}:${p.status}`,
        tipo,
        eventAt,
        paymentId: String(p.id).slice(0, 200),
        subscriptionId: s.asaas_subscription_id,
        customerId: p.customer ? String(p.customer).slice(0, 200) : null,
        externalReference: null,
        invoiceUrl: p.invoiceUrl ? String(p.invoiceUrl).slice(0, 500) : null,
        dueDate: p.dueDate ? String(p.dueDate).slice(0, 20) : null,
        valor: typeof p.value === "number" ? p.value : null,
      });
    }
    evs.sort((a, b) => (a.eventAt < b.eventAt ? -1 : a.eventAt > b.eventAt ? 1 : 0));
    for (const ev of evs) {
      try {
        // Descartado so pela ordem: o id sintetico nao e queimado (a proxima reconciliacao tenta de novo).
        const r = await processarEvento(db, ev, { agora, carencia: carenciaDias(env), payload: { reconciliacao: true, status: ev.tipo }, provider: "asaas", descartarForaDeOrdem: true });
        if (!r.duplicado && r.aplicado) eventos += 1;
      } catch (e) {
        erros += 1;
        log?.error?.(`[cobranca] reconciliacao: ${ev.eventId} falhou: ${/** @type {any} */ (e)?.message || e}`);
      }
    }
  }
  return { contas: subs.length, eventos, erros };
}

/** Dias antes do fim do prazo em que sai o aviso final (e a exportacao obrigatoria). */
export const DIAS_AVISO_FINAL = 7;
/** O purge real sai pelo menos 1 dia depois do ensaio (da para ler o relatorio antes). */
const ESPERA_DO_PURGE_REAL_MS = DIA;

/**
 * 5a. Aviso final (M10-T4, Q7/Q16): 7 dias antes do fim do prazo da conta cancelada, gera a
 * exportacao obrigatoria (o link sai por e-mail; marca `cron:purge:exportacao:`) e manda o aviso
 * de exclusao ao dono. Uma vez por cancelamento (`cron:purge:aviso:<conta>:<cancelled_at>`), so
 * quando o e-mail sai (revisao M10y, menor 3). Prazo menor que 7 dias: avisa no dia do
 * cancelamento.
 * @param {import("../data/types.mjs").Db} db
 * @param {{agora?: Date, enfileirar?: ((fila: string, dados: object, opts?: object) => Promise<any>)|null, mailer?: any, env?: Record<string, string|undefined>, log?: any}} [opts]
 */
export async function avisarExclusao(db, { agora = new Date(), enfileirar = null, mailer = null, env = process.env, log = console } = {}) {
  const dias = diasAtePurge(env);
  const limite = new Date(agora.getTime() - Math.max(0, dias - DIAS_AVISO_FINAL) * DIA).toISOString();
  const contas = await db.all(
    `SELECT a.id, a.cancelled_at, u.name, u.email FROM accounts a LEFT JOIN users u ON u.id = a.owner_user_id
      WHERE a.status = 'cancelled' AND a.cancelled_at IS NOT NULL AND a.cancelled_at <= ? AND a.purged_at IS NULL ORDER BY a.id`,
    [limite],
  );
  let avisadas = 0;
  for (const c of contas) {
    const eventId = `cron:purge:aviso:${c.id}:${c.cancelled_at}`;
    if (await jaMarcado(db, eventId)) continue;
    // Exportacao obrigatoria: na fila uma vez por cancelamento (marca propria), uma por conta.
    const marcaExportacao = `cron:purge:exportacao:${c.id}:${c.cancelled_at}`;
    if (enfileirar && !(await jaMarcado(db, marcaExportacao))) {
      try {
        await enfileirar(
          "tenant.export",
          { accountId: c.id, origem: "offboarding", motivo: "aviso final antes da exclusão" },
          { singletonKey: chaveDaFilaExportacao(c.id) },
        );
        await marcar(db, { eventId: marcaExportacao, tipo: "PURGE_EXPORT_SCHEDULED", accountId: c.id, agora, payload: { cancelledAt: c.cancelled_at } });
      } catch (e) {
        log?.error?.(`[cobranca] exportacao obrigatoria da conta ${c.id} nao entrou na fila: ${/** @type {any} */ (e)?.message || e}`);
        continue;
      }
    }
    // Revisao M10y (menor 3): o aviso so conta como dado quando o e-mail sai. Sem mailer, sem
    // e-mail do dono ou com o envio falhando, nao marca (o purge real nao entra na fila) e a
    // plataforma e alertada; tenta de novo no dia seguinte.
    const fim = new Date(Date.parse(c.cancelled_at) + dias * DIA).toISOString();
    let falha = !mailer ? "sem_mailer" : !c.email ? "dono_sem_email" : null;
    if (!falha) {
      try {
        const origem = await origemDoApp(db);
        await mailer.sendEmail({ to: c.email, template: "aviso-exclusao", data: { nome: c.name || "", dataExclusao: dataBr(fim), link: `${origem}/admin/conta`, origem }, accountId: c.id });
      } catch (e) {
        falha = "envio_falhou";
        log?.error?.(`[cobranca] aviso de exclusao da conta ${c.id} nao saiu: ${/** @type {any} */ (e)?.message || e}`);
      }
    }
    if (falha) {
      await auditarPlataforma(db, null, {
        action: "tenant.purge.alert",
        targetType: "account",
        targetId: c.id,
        reason: "aviso final de exclusão não enviado",
        meta: { motivo: "aviso_nao_enviado", detalhe: falha, cancelledAt: c.cancelled_at, purgeAt: fim },
        adminUserId: null,
      }).catch((e) => log?.error?.(`[cobranca] alerta da conta ${c.id} nao gravou: ${/** @type {any} */ (e)?.message || e}`));
      continue;
    }
    if (await marcar(db, { eventId, tipo: "PURGE_FINAL_NOTICE", accountId: c.id, agora, payload: { cancelledAt: c.cancelled_at, purgeAt: fim, fila: Boolean(enfileirar) } })) avisadas += 1;
  }
  return avisadas;
}

/**
 * 5b. Cancelada ha N dias (90, Q7): enfileira o `tenant.purge` em ensaio (relatorio, marca
 * `cron:purge:dry:`) e o real (`cron:purge:`), este com startAfter de pelo menos 1 dia depois do
 * ensaio e 7 dias depois do aviso final. `PULSO_PURGE_REAL=0` deixa so o ensaio. O handler rele a
 * conta antes de apagar (reativada aborta) e exige a exportacao obrigatoria (M10-T4).
 * @param {import("../data/types.mjs").Db} db
 * @param {{agora?: Date, enfileirar?: ((fila: string, dados: object, opts?: object) => Promise<any>)|null, env?: Record<string, string|undefined>, log?: any}} [opts]
 */
export async function agendarPurges(db, { agora = new Date(), enfileirar = null, env = process.env, log = console } = {}) {
  const limite = new Date(agora.getTime() - diasAtePurge(env) * DIA).toISOString();
  const contas = await db.all(
    "SELECT id, cancelled_at FROM accounts WHERE status = 'cancelled' AND cancelled_at IS NOT NULL AND cancelled_at <= ? AND purged_at IS NULL ORDER BY id",
    [limite],
  );
  const real = env.PULSO_PURGE_REAL !== "0";
  let agendadas = 0;
  for (const c of contas) {
    // Revisao M7b (Minor 4): marca do ensaio separada da do purge real.
    const dry = `cron:purge:dry:${c.id}:${c.cancelled_at}`;
    let mudou = false;
    if (!(await jaMarcado(db, dry))) {
      try {
        if (enfileirar) await enfileirar("tenant.purge", { accountId: c.id, motivo: "cancelada", dryRun: true, cancelledAt: c.cancelled_at }, { singletonKey: `tenant.purge:dry:${c.id}` });
      } catch (e) {
        log?.error?.(`[cobranca] purge (ensaio) da conta ${c.id} nao entrou na fila: ${/** @type {any} */ (e)?.message || e}`);
        continue;
      }
      if (await marcar(db, { eventId: dry, tipo: "PURGE_SCHEDULED", accountId: c.id, agora, payload: { cancelledAt: c.cancelled_at, fila: Boolean(enfileirar), dryRun: true } })) mudou = true;
    }
    const marcaReal = `cron:purge:${c.id}:${c.cancelled_at}`;
    if (real && enfileirar && !(await jaMarcado(db, marcaReal))) {
      // Sem o aviso final registrado ainda (fila fora ontem), o real espera o proximo dia.
      const aviso = await db.one("SELECT event_at FROM billing_events WHERE event_id = ?", [`cron:purge:aviso:${c.id}:${c.cancelled_at}`]);
      if (aviso) {
        const quando = new Date(Math.max(agora.getTime() + ESPERA_DO_PURGE_REAL_MS, Date.parse(aviso.event_at) + DIAS_AVISO_FINAL * DIA));
        try {
          await enfileirar("tenant.purge", { accountId: c.id, motivo: "cancelada", dryRun: false, cancelledAt: c.cancelled_at }, { singletonKey: `tenant.purge:${c.id}`, startAfter: quando });
          if (await marcar(db, { eventId: marcaReal, tipo: "PURGE_SCHEDULED", accountId: c.id, agora, payload: { cancelledAt: c.cancelled_at, dryRun: false, startAfter: quando.toISOString() } })) mudou = true;
        } catch (e) {
          log?.error?.(`[cobranca] purge da conta ${c.id} nao entrou na fila: ${/** @type {any} */ (e)?.message || e}`);
        }
      }
    }
    if (mudou) agendadas += 1;
  }
  return agendadas;
}

/**
 * Uma execucao completa do cron diario. Cada etapa isolada: erro numa nao impede as outras.
 * @param {import("../data/types.mjs").Db} db
 */
export async function rodarCronsCobranca(db, { agora = new Date(), mailer = null, asaas = null, enfileirar = null, env = process.env, log = console } = {}) {
  const out = { avisosTeste: 0, testesVencidos: 0, carenciasVencidas: 0, reconciliacao: { contas: 0, eventos: 0, erros: 0 }, avisosExclusao: 0, purgesAgendados: 0, erros: [] };
  const etapa = async (nome, fn) => {
    try {
      return await fn();
    } catch (e) {
      out.erros.push(nome);
      log?.error?.(`[cobranca] cron ${nome} falhou: ${/** @type {any} */ (e)?.message || e}`);
      return undefined;
    }
  };
  out.avisosTeste = (await etapa("avisos-teste", () => avisarFimDoTeste(db, { agora, mailer, log }))) ?? 0;
  out.testesVencidos = (await etapa("testes-vencidos", () => expirarTestes(db, { agora, mailer, log, env }))) ?? 0;
  out.carenciasVencidas = (await etapa("carencias-vencidas", () => expirarCarencias(db, { agora, mailer, log, env }))) ?? 0;
  out.reconciliacao = (await etapa("reconciliacao", () => reconciliar(db, { agora, asaas, log, env }))) ?? out.reconciliacao;
  out.avisosExclusao = (await etapa("aviso-exclusao", () => avisarExclusao(db, { agora, enfileirar, mailer, env, log }))) ?? 0;
  out.purgesAgendados = (await etapa("purges", () => agendarPurges(db, { agora, enfileirar, env, log }))) ?? 0;
  return out;
}

/**
 * Registro na fila do app (pg-boss da trilha A, `Jobs` de server/jobs/boss.mjs): liga o handler
 * de `billing.daily` e agenda as 08:00 de Brasilia. As filas (`billing.daily`, `tenant.export`,
 * `tenant.purge`) sao criadas no boot da fila (QUEUE_OPTIONS). Num processo que so enfileira
 * (papel `api`), `handle` e `schedule` nao fazem nada.
 * @param {import("../jobs/boss.mjs").Jobs} jobs
 * @param {{db: import("../data/types.mjs").Db, mailer?: any, asaas?: (() => any)|null, env?: Record<string, string|undefined>, log?: any}} deps
 */
export async function registerBillingCrons(jobs, { db, mailer = null, asaas = null, env = process.env, log = console }) {
  jobs.handle(FILA_COBRANCA, async () => {
    const r = await rodarCronsCobranca(db, {
      agora: new Date(),
      mailer,
      asaas: asaas ? asaas() : null,
      enfileirar: (fila, dados, opts) => jobs.enqueue(fila, dados, opts),
      env,
      log,
    });
    log?.info?.(`[cobranca] cron diario: ${JSON.stringify(r)}`);
    return r;
  });
  await jobs.schedule(FILA_COBRANCA, CRON_COBRANCA, {}, { tz: FUSO_COBRANCA });
}
