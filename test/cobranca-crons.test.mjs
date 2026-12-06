// M7-T7: handlers dos crons de cobranca com relogio injetado: avisos do teste (D-3 e D-0), teste
// e carencia vencidos -> read_only, reconciliacao com listPayments, purge agendado depois de 90
// dias do cancelamento, idempotencia (rodar duas vezes) e o registro no pg-boss.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import {
  agendarPurges,
  avisarExclusao,
  avisarFimDoTeste,
  expirarCarencias,
  expirarTestes,
  reconciliar,
  registerBillingCrons,
  rodarCronsCobranca,
} from "../server/billing/crons.mjs";
import { createMailer, createOutboxDriver } from "../server/email/index.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

const DIA = 86_400_000;
// 06/12/2026 08:00 em Brasilia.
const AGORA = new Date("2026-12-06T11:00:00.000Z");
const em = (dias, horas = 0) => new Date(AGORA.getTime() + dias * DIA + horas * 3_600_000).toISOString();
let A, mailer;
let n = 0;

before(async () => {
  A = await subirApp("cobranca-crons");
  mailer = createMailer(A.db, { driver: createOutboxDriver(), log: {} });
});
after(async () => {
  await A?.fechar();
});

/** Conta nova com dono e o estado pedido. */
async function conta(set, params = []) {
  n += 1;
  const id = `acc_cron_${n}`;
  const dono = await A.criarUsuario(`dono${n}@crons.com`);
  await A.criarClinicaComDono(`cli_cron_${n}`, dono, { accountId: id });
  await A.db.run(`UPDATE accounts SET ${set} WHERE id = '${id}'`, params);
  return id;
}
const status = async (id) => (await A.db.one("SELECT status FROM accounts WHERE id = ?", [id])).status;
const emails = async (id, template) =>
  Number(
    (
      await A.db.one(
        "SELECT COUNT(*) AS n FROM email_outbox e JOIN users u ON u.email = e.to_email JOIN accounts a ON a.owner_user_id = u.id WHERE a.id = ? AND e.template = ?",
        [id, template],
      )
    ).n,
  );

test("aviso de fim do teste: D-3 e D-0 por e-mail, uma vez so; D-2 e teste ja acabado nao", async () => {
  const d3 = await conta("status = 'trial', trial_ends_at = ?", [em(3, 2)]);
  const d2 = await conta("status = 'trial', trial_ends_at = ?", [em(2)]);
  const d0 = await conta("status = 'trial', trial_ends_at = ?", [em(0, 6)]);
  const acabou = await conta("status = 'trial', trial_ends_at = ?", [em(0, -2)]);
  const ativa = await conta("status = 'active', trial_ends_at = ?", [em(3, 2)]);
  const enviados = await avisarFimDoTeste(A.db, { agora: AGORA, mailer, log: {} });
  assert.equal(enviados, 2);
  assert.deepEqual(
    [await emails(d3, "trial-acabando"), await emails(d2, "trial-acabando"), await emails(d0, "trial-acabando"), await emails(acabou, "trial-acabando"), await emails(ativa, "trial-acabando")],
    [1, 0, 1, 0, 0],
  );
  const payload = JSON.parse((await A.db.one("SELECT payload_json FROM email_outbox WHERE template = 'trial-acabando' AND payload_json LIKE '%\"dias\":3%'")).payload_json);
  assert.match(payload.link, /\/admin\/conta#assinatura$/);
  assert.equal(await avisarFimDoTeste(A.db, { agora: AGORA, mailer, log: {} }), 0, "rodar de novo nao repete");
  assert.equal(await avisarFimDoTeste(A.db, { agora: new Date(AGORA.getTime() + 3_600_000), mailer, log: {} }), 0, "nem uma hora depois");
  // As contas deste teste nao entram nos proximos (que contam as que vencem).
  await A.db.run("UPDATE accounts SET status = 'active' WHERE id IN (?, ?, ?, ?)", [d3, d2, d0, acabou]);
});

test("teste vencido vira read_only com e-mail; no SaaS teste sem data tambem; idempotente", async () => {
  const vencido = await conta("status = 'trial', trial_ends_at = ?", [em(0, -1)]);
  const vale = await conta("status = 'trial', trial_ends_at = ?", [em(1)]);
  const semData = await conta("status = 'trial', trial_ends_at = NULL");
  assert.equal(await expirarTestes(A.db, { agora: AGORA, mailer, log: {}, env: {} }), 1);
  assert.deepEqual([await status(vencido), await status(vale), await status(semData)], ["read_only", "trial", "trial"]);
  assert.equal(await emails(vencido, "somente-leitura"), 1);
  assert.equal(await expirarTestes(A.db, { agora: AGORA, mailer, log: {}, env: { PULSO_SAAS: "1" } }), 1);
  assert.equal(await status(semData), "read_only");
  assert.equal(await expirarTestes(A.db, { agora: AGORA, mailer, log: {}, env: { PULSO_SAAS: "1" } }), 0);
  assert.equal(await emails(vencido, "somente-leitura"), 1, "sem e-mail em dobro");
  // O relogio decide: um dia depois, o teste que valia vence.
  assert.equal(await expirarTestes(A.db, { agora: new Date(AGORA.getTime() + 2 * DIA), mailer, log: {}, env: {} }), 1);
  assert.equal(await status(vale), "read_only");
});

test("carencia vencida vira read_only com e-mail; dentro da carencia nao", async () => {
  const vencida = await conta("status = 'overdue', grace_until = ?", [em(0, -1)]);
  const dentro = await conta("status = 'overdue', grace_until = ?", [em(2)]);
  assert.equal(await expirarCarencias(A.db, { agora: AGORA, mailer, log: {}, env: {} }), 1);
  assert.deepEqual([await status(vencida), await status(dentro)], ["read_only", "overdue"]);
  assert.equal(await emails(vencida, "somente-leitura"), 1);
  assert.equal(await expirarCarencias(A.db, { agora: AGORA, mailer, log: {}, env: {} }), 0);
  assert.equal(await expirarCarencias(A.db, { agora: new Date(AGORA.getTime() + 3 * DIA), mailer, log: {}, env: {} }), 1);
});

test("reconciliacao: pagamento perdido pelo webhook ativa; atraso perdido abre carencia; ordem por data; erro do Asaas nao para as outras", async () => {
  const pagou = await conta("status = 'read_only'");
  const atrasou = await conta("status = 'active'");
  const misto = await conta("status = 'overdue', grace_until = ?", [em(3)]);
  const falha = await conta("status = 'overdue', grace_until = ?", [em(3)]);
  const agora = new Date().toISOString();
  for (const [acc, sub] of [[pagou, "sub_r1"], [atrasou, "sub_r2"], [misto, "sub_r3"], [falha, "sub_r4"]]) {
    await A.db.run(
      "INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at) VALUES (?, ?, 'essencial', 'active', ?, ?, ?)",
      [`s_${sub}`, acc, sub, agora, agora],
    );
  }
  const cobrancas = {
    sub_r1: [{ id: "pay_r1", status: "RECEIVED", paymentDate: "2026-12-05", dueDate: "2026-12-01" }],
    sub_r2: [{ id: "pay_r2", status: "OVERDUE", dueDate: "2026-12-04" }],
    // Pagou a de novembro e atrasou a de dezembro: o resultado final e o atraso (mais novo).
    sub_r3: [
      { id: "pay_r3b", status: "OVERDUE", dueDate: "2026-12-04" },
      { id: "pay_r3a", status: "CONFIRMED", confirmedDate: "2026-11-04" },
    ],
  };
  const pedidas = [];
  const asaas = {
    async listPayments({ subscription }) {
      pedidas.push(subscription);
      if (subscription === "sub_r4") throw Object.assign(new Error("fora"), { code: "ASAAS_TIMEOUT" });
      return { data: cobrancas[subscription] || [], hasMore: false };
    },
  };
  const r = await reconciliar(A.db, { agora: AGORA, asaas, log: {}, env: {} });
  assert.equal(r.erros, 1);
  assert.ok(pedidas.includes("sub_r4"));
  assert.equal(await status(pagou), "active");
  assert.equal(await status(atrasou), "overdue");
  const g = (await A.db.one("SELECT grace_until FROM accounts WHERE id = ?", [atrasou])).grace_until;
  assert.equal(g, new Date(AGORA.getTime() + 7 * DIA).toISOString(), "carencia de 7 dias a partir do cron");
  assert.equal(await status(misto), "overdue");
  assert.equal(await status(falha), "overdue");
  // De novo: tudo ja registrado, nada muda.
  await A.db.run("UPDATE accounts SET status = 'read_only' WHERE id = ?", [pagou]);
  const r2 = await reconciliar(A.db, { agora: AGORA, asaas, log: {}, env: {} });
  assert.equal(r2.eventos, 0);
  assert.equal(await status(pagou), "read_only", "o evento sintetico ja aplicado nao reaplica");
  assert.deepEqual(await reconciliar(A.db, { agora: AGORA, asaas: null }), { contas: 0, eventos: 0, erros: 0 });
});

test("I2: pagamento do mesmo dia do OVERDUE (data so com o dia) reativa pela reconciliacao; evento descartado so pela ordem nao queima o id", async () => {
  // OVERDUE pelo webhook ao meio-dia de 05/12; o pagamento da mesma cobranca no dia 05/12 so foi visto
  // pela reconciliacao (paymentDate "2026-12-05" = 00:00, mais antigo que o OVERDUE).
  const id = await conta("status = 'overdue', grace_until = ?, billing_state_at = '2026-12-05T15:00:00.000Z', overdue_payment_ids = '[\"pay_i2\"]'", [em(6)]);
  const legado = await conta("status = 'overdue', grace_until = ?, billing_state_at = '2026-12-05T15:00:00.000Z'", [em(6)]);
  const agora = new Date().toISOString();
  for (const [acc, sub] of [[id, "sub_i2"], [legado, "sub_i2b"]]) {
    await A.db.run(
      "INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at) VALUES (?, ?, 'essencial', 'overdue', ?, ?, ?)",
      [`s_${sub}`, acc, sub, agora, agora],
    );
  }
  const asaas = {
    async listPayments({ subscription }) {
      if (subscription === "sub_i2") return { data: [{ id: "pay_i2", status: "RECEIVED", paymentDate: "2026-12-05", dueDate: "2026-12-04" }], hasMore: false };
      if (subscription === "sub_i2b") return { data: [{ id: "pay_i2b", status: "RECEIVED", paymentDate: "2026-12-05", dueDate: "2026-12-04" }], hasMore: false };
      return { data: [], hasMore: false };
    },
  };
  await reconciliar(A.db, { agora: AGORA, asaas, log: {}, env: {} });
  const c = await A.db.one("SELECT status, overdue_payment_ids FROM accounts WHERE id = ?", [id]);
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["active", []]);
  // Conta sem a lista (anterior a revisao): o pagamento mais antigo que o ultimo evento e
  // descartado pela ordem, mas o id sintetico nao fica gravado (tenta de novo amanha).
  assert.equal(await status(legado), "overdue");
  assert.equal((await A.db.one("SELECT COUNT(*) AS n FROM billing_events WHERE event_id = 'reconc:pay_i2b:RECEIVED'")).n, 0);
  await A.db.run("UPDATE accounts SET billing_state_at = NULL WHERE id = ?", [legado]);
  await reconciliar(A.db, { agora: AGORA, asaas, log: {}, env: {} });
  assert.equal(await status(legado), "active", "na proxima rodada o mesmo evento ainda vale");
});

test("I-3 (revisao M8): a reconciliacao refaz a lista de atrasos pelo Asaas e tira a conta de overdue se ela esvaziar", async () => {
  // Sonda: a cobranca atrasada sumiu do Asaas (apagada) e o webhook PAYMENT_DELETED se perdeu.
  const presa = await conta("status = 'overdue', grace_until = ?, overdue_payment_ids = '[\"pay_sumiu\"]'", [em(3)]);
  const ainda = await conta("status = 'overdue', grace_until = ?, overdue_payment_ids = '[\"pay_sumiu2\", \"pay_vale\"]'", [em(3)]);
  const incompleta = await conta("status = 'overdue', grace_until = ?, overdue_payment_ids = '[\"pay_talvez\"]'", [em(3)]);
  const agora = new Date().toISOString();
  for (const [acc, sub] of [[presa, "sub_i3a"], [ainda, "sub_i3b"], [incompleta, "sub_i3c"]]) {
    await A.db.run(
      "INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at) VALUES (?, ?, 'essencial', 'overdue', ?, ?, ?)",
      [`s_${sub}`, acc, sub, agora, agora],
    );
  }
  const asaas = {
    async listPayments({ subscription }) {
      if (subscription === "sub_i3a") return { data: [{ id: "pay_futura", status: "PENDING", dueDate: "2027-01-04" }], hasMore: false };
      if (subscription === "sub_i3b") return { data: [{ id: "pay_vale", status: "OVERDUE", dueDate: "2026-12-01" }], hasMore: false };
      // Lista com mais paginas: nao da para afirmar que o id sumiu; nao mexe.
      return { data: [], hasMore: true };
    },
    async getSubscription(id) {
      return { id, status: "ACTIVE", deleted: false };
    },
  };
  await reconciliar(A.db, { agora: AGORA, asaas, log: {}, env: {} });
  let c = await A.db.one("SELECT status, grace_until, overdue_payment_ids FROM accounts WHERE id = ?", [presa]);
  assert.deepEqual([c.status, c.grace_until, JSON.parse(c.overdue_payment_ids)], ["active", null, []]);
  c = await A.db.one("SELECT status, overdue_payment_ids FROM accounts WHERE id = ?", [ainda]);
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["overdue", ["pay_vale"]]);
  c = await A.db.one("SELECT status, overdue_payment_ids FROM accounts WHERE id = ?", [incompleta]);
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["overdue", ["pay_talvez"]]);
});

test("I-4 (revisao M8): a reconciliacao consulta a assinatura no Asaas e cancela a conta se o SUBSCRIPTION_DELETED se perdeu", async () => {
  const apagada = await conta("status = 'active'");
  const sumiu = await conta("status = 'active'");
  const viva = await conta("status = 'active'");
  const agora = new Date().toISOString();
  for (const [acc, sub] of [[apagada, "sub_i4a"], [sumiu, "sub_i4b"], [viva, "sub_i4c"]]) {
    await A.db.run(
      "INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at) VALUES (?, ?, 'essencial', 'active', ?, ?, ?)",
      [`s_${sub}`, acc, sub, agora, agora],
    );
  }
  const asaas = {
    async listPayments() {
      return { data: [], hasMore: false };
    },
    async getSubscription(id) {
      if (id === "sub_i4a") return { id, status: "INACTIVE", deleted: true };
      if (id === "sub_i4b") throw Object.assign(new Error("nao achou"), { status: 404, code: "ASAAS_HTTP_404" });
      return { id, status: "ACTIVE", deleted: false };
    },
  };
  await reconciliar(A.db, { agora: AGORA, asaas, log: {}, env: {} });
  assert.equal(await status(apagada), "cancelled");
  assert.equal(await status(sumiu), "cancelled");
  assert.equal(await status(viva), "active");
  assert.equal((await A.db.one("SELECT status FROM subscriptions WHERE id = 's_sub_i4a'")).status, "cancelled");
});

test("cancelada ha 90 dias: aviso final antes (D-7), depois o purge em ensaio e o real; uma vez; antes disso nada", async () => {
  // M10-T4 (mudou da M7-T7): a exportacao sai no aviso final; no fim do prazo, ensaio + real.
  const velha = await conta("status = 'cancelled', cancelled_at = ?", [em(-91)]);
  const nova = await conta("status = 'cancelled', cancelled_at = ?", [em(-10)]);
  const fila = [];
  const enfileirar = async (nome, dados, opts) => {
    fila.push({ nome, dados, opts: opts || {} });
    return "job";
  };
  // Sem o aviso final registrado, o real espera (so o ensaio entra).
  assert.equal(await agendarPurges(A.db, { agora: AGORA, enfileirar, env: {}, log: {} }), 1);
  assert.deepEqual(
    fila.map((f) => [f.nome, f.dados.accountId, f.dados.dryRun]),
    [["tenant.purge", velha, true]],
  );
  // Revisao M10y (menor 3): sem e-mail o aviso nao conta; so com o e-mail enviado.
  assert.equal(await avisarExclusao(A.db, { agora: AGORA, enfileirar, mailer: null, env: {}, log: {} }), 0);
  assert.equal(await agendarPurges(A.db, { agora: AGORA, enfileirar, env: {}, log: {} }), 0, "sem o aviso o real espera");
  assert.equal(await avisarExclusao(A.db, { agora: AGORA, enfileirar, mailer, env: {}, log: {} }), 1);
  assert.equal(await agendarPurges(A.db, { agora: AGORA, enfileirar, env: {}, log: {} }), 1, "agora o real");
  assert.deepEqual(
    fila.map((f) => [f.nome, f.dados.accountId, f.dados.dryRun ?? null, f.dados.origem ?? null]),
    [
      ["tenant.purge", velha, true, null],
      ["tenant.export", velha, null, "offboarding"],
      ["tenant.purge", velha, false, null],
    ],
  );
  assert.ok(fila[2].opts.startAfter.getTime() >= AGORA.getTime() + 7 * 86_400_000, "real 7 dias depois do aviso");
  assert.equal(await agendarPurges(A.db, { agora: AGORA, enfileirar, env: {}, log: {} }), 0);
  assert.equal(fila.length, 3, "nao enfileira de novo");
  const marcas = (await A.db.all("SELECT event_id FROM billing_events WHERE account_id = ? AND event_id LIKE 'cron:purge:%' ORDER BY event_id", [velha])).map((m) => m.event_id);
  assert.equal(marcas.length, 4, "ensaio, exportacao, aviso e real");
  assert.ok(!fila.some((f) => f.dados.accountId === nova));
  // Prazo configuravel; fila que falha nao registra (tenta no dia seguinte).
  const falhou = await agendarPurges(A.db, {
    agora: AGORA,
    enfileirar: async () => {
      throw new Error("fila fora");
    },
    env: { PULSO_DIAS_ATE_PURGE: "5" },
    log: {},
  });
  assert.equal(falhou, 0);
  assert.equal(await agendarPurges(A.db, { agora: AGORA, enfileirar: null, env: { PULSO_DIAS_ATE_PURGE: "5" }, log: {} }), 1, "sem fila so registra o ensaio");
});

test("rodarCronsCobranca roda todas as etapas; registerBillingCrons agenda as 08:00 de Brasilia e liga o handler", async () => {
  const r = await rodarCronsCobranca(A.db, { agora: AGORA, mailer, asaas: null, enfileirar: null, env: {}, log: {} });
  assert.deepEqual(r.erros, []);
  for (const k of ["avisosTeste", "testesVencidos", "carenciasVencidas", "avisosExclusao", "purgesAgendados"]) assert.equal(typeof r[k], "number", k);

  // Fila do app (Jobs da trilha A): handler e cron; as filas nascem no boot da fila (QUEUES).
  assert.equal(QUEUES.BILLING_DAILY, "billing.daily");
  assert.equal(QUEUES.TENANT_EXPORT, "tenant.export");
  assert.equal(QUEUES.TENANT_PURGE, "tenant.purge");
  const chamadas = [];
  let handler = null;
  const jobs = {
    handle: (nome, fn) => {
      chamadas.push(["handle", nome]);
      handler = fn;
    },
    schedule: async (...a) => chamadas.push(["schedule", ...a]),
    enqueue: async (...a) => chamadas.push(["enqueue", ...a]),
  };
  await registerBillingCrons(/** @type {any} */ (jobs), { db: A.db, mailer, log: {} });
  assert.deepEqual(chamadas.find((c) => c[0] === "handle"), ["handle", "billing.daily"]);
  assert.deepEqual(chamadas.find((c) => c[0] === "schedule"), ["schedule", "billing.daily", "0 8 * * *", {}, { tz: "America/Sao_Paulo" }]);
  const saida = await handler({}, { id: "job1" });
  assert.deepEqual(saida.erros, []);
});
