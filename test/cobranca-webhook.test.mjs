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

function evento(tipo, { sub = "sub_asaas_wh", minutos = 0, id, paymentId, extra = {} } = {}) {
  seq += 1;
  paymentId = paymentId || `pay_${seq}`;
  const base = { id: id || `evt_${seq}_${Date.now()}`, event: tipo, dateCreated: dataAsaas(minutos) };
  if (tipo.startsWith("SUBSCRIPTION_")) return { ...base, subscription: { id: sub, customer: "cus_wh", ...extra } };
  return { ...base, payment: { id: paymentId, subscription: sub, customer: "cus_wh", value: 99.9, dueDate: "2026-12-10", ...extra } };
}

const enviar = (corpo, token = TOKEN) =>
  A.http("POST", "/api/public/billing/asaas", { body: corpo, headers: token === null ? {} : { "asaas-access-token": token } });

const estado = (status, extra = "") =>
  A.db.run(`UPDATE accounts SET status = ?, grace_until = NULL, billing_state_at = NULL, cancelled_at = NULL, plan_id = NULL, overdue_payment_ids = '[]'${extra} WHERE id = 'acc_wh'`, [status]);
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
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 1, paymentId: "pay_atrasada", extra: { invoiceUrl: "https://sandbox.asaas.com/i/atraso" } }));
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

  // Pagou a cobranca em atraso na carencia: volta para active, carencia zerada.
  await enviar(evento("PAYMENT_RECEIVED", { minutos: 2, paymentId: "pay_atrasada" }));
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

test("token: ausente, errado ou sem ASAAS_WEBHOOK_TOKEN configurado: o mesmo 401; corpo autenticado sem id ou tipo: 200 registrado", async () => {
  await estado("active");
  assert.equal((await enviar(evento("PAYMENT_OVERDUE"), null)).status, 401);
  assert.equal((await enviar(evento("PAYMENT_OVERDUE"), "errado")).status, 401);
  assert.equal((await enviar(evento("PAYMENT_OVERDUE"), `${TOKEN}x`)).status, 401);
  assert.equal((await conta()).status, "active", "nada aplicado sem token");
  delete process.env.ASAAS_WEBHOOK_TOKEN;
  try {
    const r = await enviar(evento("PAYMENT_OVERDUE"), "");
    const errado = await enviar(evento("PAYMENT_OVERDUE"), "errado");
    // Sem token configurado responde igual ao token errado (o detalhe fica so no log).
    assert.deepEqual([r.status, r.json], [401, errado.json]);
    assert.equal((await enviar(evento("PAYMENT_OVERDUE"), "qualquer")).status, 401);
  } finally {
    process.env.ASAAS_WEBHOOK_TOKEN = TOKEN;
  }
  // Corpo autenticado sem id ou tipo: 200 (a fila do Asaas nao pausa) e fica registrado com o erro.
  const semId = await enviar({ event: "PAYMENT_CONFIRMED" });
  assert.deepEqual([semId.status, semId.json.ignored], [200, true]);
  assert.equal((await enviar({ id: "evt_sem_tipo" })).status, 200);
  const linhas = await A.db.all("SELECT event_id, error FROM billing_events WHERE event_id LIKE 'invalid:%'");
  assert.equal(linhas.length, 2);
  assert.ok(linhas.every((l) => /evento invalido/.test(l.error)));
  assert.equal((await conta()).status, "active");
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

// Revisao M7b, I1: a ordem e pela cobranca, nao so pelo horario do evento.
test("I1 cartao D+30: RECEIVED de fevereiro (CONFIRMED ja processado) chegando depois do OVERDUE de marco nao reativa", async () => {
  await estado("active");
  assert.equal((await enviar(evento("PAYMENT_CONFIRMED", { minutos: -100, paymentId: "pay_fev" }))).json.applied, true);
  await enviar(evento("PAYMENT_OVERDUE", { minutos: -10, paymentId: "pay_mar" }));
  let c = await conta();
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["overdue", ["pay_mar"]]);
  const rec = evento("PAYMENT_RECEIVED", { minutos: 0, paymentId: "pay_fev" });
  assert.equal((await enviar(rec)).json.applied, false);
  assert.equal((await conta()).status, "overdue", "fevereiro pago de novo nao paga marco");
  assert.match((await A.db.one("SELECT error FROM billing_events WHERE event_id = ?", [rec.id])).error, /ja processado/);
  // Pagamento de outra cobranca (que nao esta em atraso) tambem nao reativa.
  assert.equal((await enviar(evento("PAYMENT_CONFIRMED", { minutos: 1, paymentId: "pay_abr" }))).json.applied, false);
  assert.equal((await conta()).status, "overdue");
  // Pagar marco reativa, mesmo com a data do pagamento mais antiga que o ultimo evento aplicado.
  assert.equal((await enviar(evento("PAYMENT_CONFIRMED", { minutos: -50, paymentId: "pay_mar" }))).json.applied, true);
  c = await conta();
  assert.deepEqual([c.status, c.grace_until, JSON.parse(c.overdue_payment_ids)], ["active", null, []]);
  // OVERDUE de uma cobranca ja paga (chegou atrasado) nao rebaixa.
  assert.equal((await enviar(evento("PAYMENT_OVERDUE", { minutos: 5, paymentId: "pay_mar" }))).json.applied, false);
  assert.equal((await conta()).status, "active");
});

test("I1 duas faturas atrasadas: pagar uma nao reativa; pagar as duas reativa (tambem em somente leitura)", async () => {
  await estado("active");
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 1, paymentId: "pay_x1" }));
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 2, paymentId: "pay_x2" }));
  assert.deepEqual(JSON.parse((await conta()).overdue_payment_ids), ["pay_x1", "pay_x2"]);
  await A.db.run("UPDATE accounts SET status = 'read_only' WHERE id = 'acc_wh'");
  const r1 = await enviar(evento("PAYMENT_CONFIRMED", { minutos: 3, paymentId: "pay_x1" }));
  assert.equal(r1.json.applied, false);
  let c = await conta();
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["read_only", ["pay_x2"]]);
  assert.equal((await enviar(evento("PAYMENT_RECEIVED", { minutos: 4, paymentId: "pay_x2" }))).json.applied, true);
  c = await conta();
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["active", []]);
});

test("I-3 (revisao M8): cobranca em atraso apagada ou estornada sai da lista; a conta nao fica presa em overdue", async () => {
  // Sonda do revisor: a fatura atrasada e apagada no Asaas; a conta ficava em overdue para sempre
  // (o id seguia na lista) e o pagamento da fatura seguinte nao reativava.
  await estado("active");
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 1, paymentId: "pay_apagada" }));
  assert.equal((await conta()).status, "overdue");
  const del = await enviar(evento("PAYMENT_DELETED", { minutos: 2, paymentId: "pay_apagada" }));
  assert.equal(del.status, 200);
  let c = await conta();
  assert.deepEqual([c.status, c.grace_until, JSON.parse(c.overdue_payment_ids)], ["active", null, []]);
  // Em somente leitura pela carencia: apagar a unica atrasada tambem libera.
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 3, paymentId: "pay_apagada2" }));
  await A.db.run("UPDATE accounts SET status = 'read_only' WHERE id = 'acc_wh'");
  await enviar(evento("PAYMENT_DELETED", { minutos: 4, paymentId: "pay_apagada2" }));
  assert.equal((await conta()).status, "active");
  // Duas atrasadas: apagar uma nao libera; pagar a outra libera (antes ficava presa pela apagada).
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 5, paymentId: "pay_d1" }));
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 6, paymentId: "pay_d2" }));
  await enviar(evento("PAYMENT_DELETED", { minutos: 7, paymentId: "pay_d1" }));
  c = await conta();
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["overdue", ["pay_d2"]]);
  assert.equal((await enviar(evento("PAYMENT_CONFIRMED", { minutos: 8, paymentId: "pay_d2" }))).json.applied, true);
  assert.equal((await conta()).status, "active");
  // Estorno: suspende (como antes) e o id sai da lista.
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 9, paymentId: "pay_est" }));
  await enviar(evento("PAYMENT_REFUNDED", { minutos: 10, paymentId: "pay_est" }));
  c = await conta();
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["suspended", []]);
});

test("I-3: PAYMENT_RESTORED reavalia: restaurada vencida volta a lista (e rebaixa a ativa); restaurada em dia so sai da lista", async () => {
  await estado("active");
  await enviar(evento("PAYMENT_OVERDUE", { minutos: 1, paymentId: "pay_rest" }));
  await enviar(evento("PAYMENT_DELETED", { minutos: 2, paymentId: "pay_rest" }));
  assert.equal((await conta()).status, "active");
  await enviar(evento("PAYMENT_RESTORED", { minutos: 3, paymentId: "pay_rest", extra: { status: "OVERDUE" } }));
  let c = await conta();
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["overdue", ["pay_rest"]]);
  assert.ok(c.grace_until);
  await enviar(evento("PAYMENT_RESTORED", { minutos: 4, paymentId: "pay_rest", extra: { status: "PENDING" } }));
  c = await conta();
  assert.deepEqual([c.status, JSON.parse(c.overdue_payment_ids)], ["active", []]);
});

/** Falha simulada no banco: gatilho nas tabelas que levanta o SQLSTATE gravado em teste_falha. */
async function prepararFalhas() {
  await A.db.script(`
    CREATE TABLE IF NOT EXISTS teste_falha (alvo TEXT PRIMARY KEY, codigo TEXT NOT NULL);
    CREATE OR REPLACE FUNCTION falha_simulada() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c TEXT;
    BEGIN
      SELECT codigo INTO c FROM teste_falha WHERE alvo = TG_TABLE_NAME;
      IF c IS NOT NULL THEN RAISE EXCEPTION 'falha simulada %', c USING ERRCODE = c; END IF;
      RETURN NEW;
    END $$;
    -- Em billing_events so a gravacao do processamento (sem error), nao a linha de erro.
    CREATE OR REPLACE FUNCTION falha_simulada_eventos() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c TEXT;
    BEGIN
      SELECT codigo INTO c FROM teste_falha WHERE alvo = 'billing_events';
      IF c IS NOT NULL AND NEW.error IS NULL THEN RAISE EXCEPTION 'falha simulada %', c USING ERRCODE = c; END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS falha_simulada ON accounts;
    CREATE TRIGGER falha_simulada BEFORE UPDATE ON accounts FOR EACH ROW EXECUTE FUNCTION falha_simulada();
    DROP TRIGGER IF EXISTS falha_simulada ON billing_events;
    CREATE TRIGGER falha_simulada BEFORE INSERT ON billing_events FOR EACH ROW EXECUTE FUNCTION falha_simulada_eventos();
  `);
}
const falhar = (alvo, codigo) => A.db.run("INSERT INTO teste_falha (alvo, codigo) VALUES (?, ?) ON CONFLICT (alvo) DO UPDATE SET codigo = excluded.codigo", [alvo, codigo]);
const curar = () => A.db.run("DELETE FROM teste_falha");
const linha = (id) => A.db.one("SELECT processed_at, error, attempts FROM billing_events WHERE event_id = ?", [id]);

test("I-4 (revisao M8): falha transitoria responde 503 e o reenvio retoma a linha (o event_id nao fica ocupado)", async () => {
  await prepararFalhas();
  await estado("active");
  const ev = evento("PAYMENT_OVERDUE", { minutos: 1 });
  for (const codigo of ["40001", "40P01", "53300", "57014"]) {
    await falhar("accounts", codigo);
    const r = await enviar(ev);
    assert.deepEqual([r.status, r.json.code], [503, "TEMPORARILY_UNAVAILABLE"], codigo);
  }
  let l = await linha(ev.id);
  assert.equal(l.processed_at, null);
  assert.equal(l.attempts, 4);
  assert.match(l.error, /transitoria/);
  assert.equal((await conta()).status, "active");
  await curar();
  // O Asaas reenvia: a linha pendente e retomada e o evento aplica.
  const ok = await enviar(ev);
  assert.deepEqual([ok.status, ok.json.applied, ok.json.duplicate], [200, true, undefined]);
  assert.equal((await conta()).status, "overdue");
  l = await linha(ev.id);
  assert.ok(l.processed_at);
  assert.equal(l.error, null);
  // Agora sim e duplicado.
  assert.equal((await enviar(ev)).json.duplicate, true);
});

test("I-4: erro de dados responde 200 registrado e o cron reprocessa ate 5 tentativas", async () => {
  const { reprocessarWebhooks, MAX_TENTATIVAS_WEBHOOK } = await import("../server/billing/crons.mjs");
  assert.equal(MAX_TENTATIVAS_WEBHOOK, 5);
  await prepararFalhas();
  await estado("active");
  await falhar("accounts", "P0001");
  const ev = evento("PAYMENT_OVERDUE", { minutos: 2 });
  const r = await enviar(ev);
  assert.deepEqual([r.status, r.json.failed], [200, true]);
  assert.equal((await linha(ev.id)).attempts, 1);
  // O cron tenta de novo enquanto a falha continua: conta as tentativas e para no limite.
  for (let i = 0; i < 6; i++) await reprocessarWebhooks(A.db, { log: {} });
  let l = await linha(ev.id);
  assert.deepEqual([l.processed_at, l.attempts], [null, 5]);
  // Com a falha resolvida e tentativas sobrando, o cron aplica.
  await curar();
  await A.db.run("UPDATE billing_events SET attempts = 3 WHERE event_id = ?", [ev.id]);
  const out = await reprocessarWebhooks(A.db, { log: {} });
  assert.equal(out.reprocessados >= 1, true);
  assert.equal((await conta()).status, "overdue");
  l = await linha(ev.id);
  assert.ok(l.processed_at);
});

test("I-4 / Minor 10: falha ao gravar o reenvio de um evento ja processado nao sobrescreve o error dele", async () => {
  await prepararFalhas();
  await estado("active");
  const ev = evento("PAYMENT_CREATED", { minutos: 3 });
  assert.equal((await enviar(ev)).status, 200);
  const antes = await linha(ev.id);
  assert.ok(antes.processed_at);
  await falhar("billing_events", "P0001");
  try {
    assert.equal((await enviar(ev)).status, 200);
  } finally {
    await curar();
  }
  const depois = await linha(ev.id);
  assert.deepEqual([depois.processed_at, depois.error, depois.attempts], [antes.processed_at, antes.error, antes.attempts]);
});

test("menor 7 (revisao M8): o pagamento nao reverte o plano sob medida do superadmin; sem plano na conta, vale o da assinatura", async () => {
  const agora = new Date().toISOString();
  await A.db.run(
    "INSERT INTO plans (id, code, name, price_cents, billing_interval, features_json, limits_json, active, public, sort_order, created_at, updated_at) VALUES ('sob_medida_wh', 'sob_medida_wh', 'Sob medida', 50000, 'month', '[\"site\"]', '{}', 1, 0, 9, ?, ?) ON CONFLICT (id) DO NOTHING",
    [agora, agora],
  );
  await estado("active");
  await A.db.run("UPDATE accounts SET plan_id = 'sob_medida_wh' WHERE id = 'acc_wh'");
  assert.equal((await enviar(evento("PAYMENT_CONFIRMED", { minutos: 1 }))).json.applied, true);
  assert.equal((await conta()).plan_id, "sob_medida_wh");
  // Conta sem plano (teste): o pagamento poe o plano da assinatura.
  await estado("trial");
  await enviar(evento("PAYMENT_CONFIRMED", { minutos: 2 }));
  assert.equal((await conta()).plan_id, "profissional");
});

test("payload grande demais vira JSON valido com truncated e os campos principais (Minor 6)", async () => {
  await estado("active");
  const ev = evento("PAYMENT_CREATED", { extra: { description: "x".repeat(30_000) } });
  assert.equal((await enviar(ev)).status, 200);
  const linha = await A.db.one("SELECT payload_json FROM billing_events WHERE event_id = ?", [ev.id]);
  const p = JSON.parse(linha.payload_json);
  assert.equal(p.truncated, true);
  assert.equal(p.id, ev.id);
  assert.equal(p.event, "PAYMENT_CREATED");
  assert.equal(p.payment.id, ev.payment.id);
  assert.equal(p.payment.value, 99.9);
});
