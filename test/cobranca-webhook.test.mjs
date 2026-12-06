// M7-T6: webhook do Asaas. Tabela com TODAS as transicoes (cada status x cada evento), evento
// repetido, fora de ordem, conta desconhecida, token e corrida do mesmo evento.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { dataDoEvento, transicao } from "../server/billing/estado.mjs";
import { tokenWebhookConfere } from "../server/billing/webhook.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

const TOKEN = "whk_asaas_teste_0123456789";
let A;
let seq = 0;
const DIA = 86_400_000;

before(async () => {
  process.env.ASAAS_WEBHOOK_TOKEN = TOKEN;
  A = await subirApp("cobranca-webhook");
  const dona = await A.criarUsuario("dona@webhook.com");
  await A.criarClinicaComDono("cli_wh", dona, { accountId: "acc_wh" });
  await A.db.run("UPDATE accounts SET asaas_customer_id = 'cus_wh' WHERE id = 'acc_wh'");
  const agora = new Date().toISOString();
  await A.db.run(
    `INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at)
     VALUES ('sub_wh_velha', 'acc_wh', 'essencial', 'cancelled', 'sub_asaas_velha', '2026-01-01T00:00:00.000Z', ?)`,
    [agora],
  );
  await A.db.run(
    `INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at)
     VALUES ('sub_wh', 'acc_wh', 'profissional', 'pending', 'sub_asaas_wh', ?, ?)`,
    [agora, agora],
  );
});
after(async () => {
  delete process.env.ASAAS_WEBHOOK_TOKEN;
  await A?.fechar();
});

/** Data do evento no formato do Asaas (Brasilia, sem fuso), em minutos a partir de agora. */
function dataAsaas(minutos = 0) {
  const d = new Date(Date.now() + minutos * 60_000 - 3 * 3_600_000);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function evento(tipo, { sub = "sub_asaas_wh", minutos = 0, id, paymentId = "pay_1", extra = {} } = {}) {
  seq += 1;
  const base = { id: id || `evt_${seq}_${Date.now()}`, event: tipo, dateCreated: dataAsaas(minutos) };
  if (tipo.startsWith("SUBSCRIPTION_")) return { ...base, subscription: { id: sub, customer: "cus_wh", ...extra } };
  return { ...base, payment: { id: paymentId, subscription: sub, customer: "cus_wh", value: 99.9, dueDate: "2026-12-10", ...extra } };
}

const enviar = (corpo, token = TOKEN) =>
  A.http("POST", "/api/public/billing/asaas", { body: corpo, headers: token === null ? {} : { "asaas-access-token": token } });

const estado = (status, extra = "") =>
  A.db.run(`UPDATE accounts SET status = ?, grace_until = NULL, billing_state_at = NULL, cancelled_at = NULL, plan_id = NULL${extra} WHERE id = 'acc_wh'`, [status]);
const conta = () => A.db.one("SELECT * FROM accounts WHERE id = 'acc_wh'");

const STATUS = ["trial", "active", "overdue", "read_only", "suspended", "cancelled"];
// [evento, opcoes, status esperado para cada status de origem (mesma ordem de STATUS)]
const TABELA = [
  ["PAYMENT_CONFIRMED", {}, ["active", "active", "active", "active", "suspended", "cancelled"]],
  ["PAYMENT_RECEIVED", {}, ["active", "active", "active", "active", "suspended", "cancelled"]],
  ["PAYMENT_OVERDUE", {}, ["trial", "overdue", "overdue", "read_only", "suspended", "cancelled"]],
  ["PAYMENT_REFUNDED", {}, ["suspended", "suspended", "suspended", "suspended", "suspended", "cancelled"]],
  ["PAYMENT_CHARGEBACK_REQUESTED", {}, ["suspended", "suspended", "suspended", "suspended", "suspended", "cancelled"]],
  ["PAYMENT_CHARGEBACK_DISPUTE", {}, ["suspended", "suspended", "suspended", "suspended", "suspended", "cancelled"]],
  ["SUBSCRIPTION_DELETED", {}, ["cancelled", "cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]],
  // Cancelar uma assinatura antiga (trocada) nao cancela a conta.
  ["SUBSCRIPTION_DELETED", { sub: "sub_asaas_velha" }, ["trial", "active", "overdue", "read_only", "suspended", "cancelled"]],
  // Eventos sem efeito no status.
  ["PAYMENT_CREATED", { extra: { invoiceUrl: "https://sandbox.asaas.com/i/abc" } }, STATUS],
  ["SUBSCRIPTION_UPDATED", {}, STATUS],
];

test("tabela: todas as transicoes de status (cada status x cada evento) pelo webhook", async () => {
  const falhas = [];
  for (const [tipo, opts, esperados] of TABELA) {
    for (let i = 0; i < STATUS.length; i++) {
      await estado(STATUS[i]);
      await A.db.run("UPDATE subscriptions SET status = 'pending', cancelled_at = NULL WHERE id = 'sub_wh'");
      const r = await enviar(evento(tipo, opts));
      const c = await conta();
      if (r.status !== 200 || c.status !== esperados[i]) {
        falhas.push(`${STATUS[i]} + ${tipo}${opts.sub ? ` (${opts.sub})` : ""}: esperado ${esperados[i]}, veio ${c.status} (HTTP ${r.status})`);
      }
    }
  }
  assert.deepEqual(falhas, []);
});

test("efeitos: pagamento aplica o plano da assinatura e zera a carencia; atraso da 7 dias de carencia e manda e-mail", async () => {
  await estado("trial");
  await enviar(evento("PAYMENT_CONFIRMED"));
  let c = await conta();
  assert.deepEqual([c.status, c.plan_id, c.grace_until], ["active", "profissional", null]);
  assert.equal((await A.db.one("SELECT status FROM subscriptions WHERE id = 'sub_wh'")).status, "active");

  const antes = Date.now();
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 1, extra: { invoiceUrl: "https://sandbox.asaas.com/i/atraso" } }));
  c = await conta();
  assert.equal(c.status, "overdue");
  const carencia = new Date(c.grace_until).getTime() - antes;
  assert.ok(carencia >= 7 * DIA - 5000 && carencia <= 7 * DIA + 60_000, `carencia de 7 dias (${carencia})`);
  await new Promise((r) => setTimeout(r, 50));
  const email = await A.db.one("SELECT * FROM email_outbox WHERE template = 'pagamento-atrasado' ORDER BY created_at DESC LIMIT 1");
  assert.equal(email?.to_email, "dona@webhook.com");
  assert.match(email.payload_json, /sandbox\.asaas\.com\/i\/atraso/, "o link do e-mail e a fatura");
  const sub = await A.db.one("SELECT status, invoice_url FROM subscriptions WHERE id = 'sub_wh'");
  assert.deepEqual([sub.status, sub.invoice_url], ["overdue", "https://sandbox.asaas.com/i/atraso"]);

  // Pagou na carencia: volta para active, carencia zerada.
  await enviar(evento("PAYMENT_RECEIVED", { minutos: 2 }));
  c = await conta();
  assert.deepEqual([c.status, c.grace_until], ["active", null]);
  // read_only (cron) + pagamento: volta para active.
  await A.db.run("UPDATE accounts SET status = 'read_only' WHERE id = 'acc_wh'");
  await enviar(evento("PAYMENT_CONFIRMED", { minutos: 3 }));
  assert.equal((await conta()).status, "active");
  // Cancelamento grava cancelled_at.
  await enviar(evento("SUBSCRIPTION_DELETED", { minutos: 4 }));
  c = await conta();
  assert.equal(c.status, "cancelled");
  assert.ok(c.cancelled_at);
  assert.equal((await A.db.one("SELECT status FROM subscriptions WHERE id = 'sub_wh'")).status, "cancelled");
});

test("evento repetido: 200 sem efeito", async () => {
  await estado("active");
  const ev = evento("PAYMENT_OVERDUE");
  const r1 = await enviar(ev);
  assert.equal(r1.status, 200);
  assert.equal((await conta()).status, "overdue");
  await estado("active");
  const r2 = await enviar(ev);
  assert.deepEqual([r2.status, r2.json.duplicate], [200, true]);
  assert.equal((await conta()).status, "active", "o mesmo evento nao aplica de novo");
  assert.equal(Number((await A.db.one("SELECT COUNT(*) AS n FROM billing_events WHERE event_id = ?", [ev.id])).n), 1);
});

test("fora de ordem: OVERDUE antigo depois de CONFIRMED mais novo nao rebaixa", async () => {
  await estado("overdue");
  await A.db.run("UPDATE accounts SET grace_until = '2099-01-01T00:00:00.000Z' WHERE id = 'acc_wh'");
  const r1 = await enviar(evento("PAYMENT_CONFIRMED", { minutos: -1 }));
  assert.equal(r1.json.applied, true);
  assert.equal((await conta()).status, "active");
  const atrasado = evento("PAYMENT_OVERDUE", { minutos: -10 });
  const r2 = await enviar(atrasado);
  assert.deepEqual([r2.status, r2.json.applied], [200, false]);
  assert.equal((await conta()).status, "active");
  const linha = await A.db.one("SELECT processed_at, error FROM billing_events WHERE event_id = ?", [atrasado.id]);
  assert.ok(linha.processed_at);
  assert.match(linha.error, /mais antigo/);
  // Um OVERDUE mais novo ainda vale.
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 5 }));
  assert.equal((await conta()).status, "overdue");
});

test("conta desconhecida: 200 e o evento fica registrado sem conta", async () => {
  const ev = { id: `evt_desconhecida_${Date.now()}`, event: "PAYMENT_CONFIRMED", dateCreated: dataAsaas(), payment: { id: "pay_x", subscription: "sub_nao_existe", customer: "cus_nao_existe" } };
  const r = await enviar(ev);
  assert.deepEqual([r.status, r.json.unknownAccount], [200, true]);
  const linha = await A.db.one("SELECT account_id, error, processed_at FROM billing_events WHERE event_id = ?", [ev.id]);
  assert.deepEqual([linha.account_id, linha.error], [null, "conta desconhecida"]);
  assert.ok(linha.processed_at);
  // Pela referencia externa (id da conta), sem assinatura conhecida, acha a conta.
  await estado("trial");
  const porRef = { id: `evt_ref_${Date.now()}`, event: "PAYMENT_CONFIRMED", dateCreated: dataAsaas(), payment: { id: "pay_y", externalReference: "acc_wh" } };
  assert.equal((await enviar(porRef)).json.applied, true);
  assert.equal((await conta()).status, "active");
});

test("token: ausente ou errado 401; sem ASAAS_WEBHOOK_TOKEN configurado 503; corpo sem id ou tipo 400", async () => {
  await estado("active");
  assert.equal((await enviar(evento("PAYMENT_OVERDUE"), null)).status, 401);
  assert.equal((await enviar(evento("PAYMENT_OVERDUE"), "errado")).status, 401);
  assert.equal((await enviar(evento("PAYMENT_OVERDUE"), `${TOKEN}x`)).status, 401);
  assert.equal((await conta()).status, "active", "nada aplicado sem token");
  delete process.env.ASAAS_WEBHOOK_TOKEN;
  try {
    const r = await enviar(evento("PAYMENT_OVERDUE"), "");
    assert.deepEqual([r.status, r.json.code], [503, "WEBHOOK_NOT_CONFIGURED"]);
    assert.equal((await enviar(evento("PAYMENT_OVERDUE"), "qualquer")).status, 503);
  } finally {
    process.env.ASAAS_WEBHOOK_TOKEN = TOKEN;
  }
  assert.equal((await enviar({ event: "PAYMENT_CONFIRMED" })).status, 400);
  assert.equal((await enviar({ id: "evt_sem_tipo" })).status, 400);
  assert.equal(tokenWebhookConfere("a", ""), false);
  assert.equal(tokenWebhookConfere("", "a"), false);
  assert.equal(tokenWebhookConfere("abc", "abc"), true);
});

test("corrida: o mesmo evento 8 vezes ao mesmo tempo aplica uma vez so", async () => {
  await estado("active");
  const ev = evento("PAYMENT_OVERDUE");
  const rs = await Promise.all(Array.from({ length: 8 }, () => enviar(ev)));
  assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join(","));
  assert.equal(rs.filter((r) => r.json.duplicate).length, 7);
  assert.equal(Number((await A.db.one("SELECT COUNT(*) AS n FROM billing_events WHERE event_id = ?", [ev.id])).n), 1);
});

test("pura: dataDoEvento (Brasilia) e transicao com carencia configuravel", () => {
  assert.equal(dataDoEvento("2026-12-06 10:00:00"), "2026-12-06T13:00:00.000Z");
  assert.equal(dataDoEvento("2026-12-06T10:00:00Z"), "2026-12-06T10:00:00.000Z");
  assert.equal(dataDoEvento("lixo"), null);
  const agora = new Date("2026-12-06T12:00:00.000Z");
  const t = transicao({ status: "active" }, { tipo: "PAYMENT_OVERDUE", eventAt: agora.toISOString() }, { agora, carencia: 3 });
  assert.equal(t.set.grace_until, "2026-12-09T12:00:00.000Z");
  const velho = transicao({ status: "active", billing_state_at: "2026-12-06T12:00:00.000Z" }, { tipo: "PAYMENT_OVERDUE", eventAt: "2026-12-06T11:59:59.000Z" });
  assert.equal(velho.aplicar, false);
});
