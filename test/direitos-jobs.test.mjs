// Integração das trilhas: os direitos da conta (M7-T2) também valem no worker. A resposta da IA
// exige `whatsapp` + `ia`; a mensagem de regra, `whatsapp`; em somente leitura nada automático
// sai; erro ao ler os direitos nega (fail-closed).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createAiReplyHandler } from "../server/jobs/handlers/ai-reply.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";

let banco;
before(async () => {
  banco = await criarDbDeTeste();
  await inserirClinica(banco.db, { id: "cli_dj", accountId: "acc_dj" });
});
after(async () => {
  await banco?.drop().catch(() => {});
});

const chamadas = [];
const aiFalsa = { processReplyJob: async (d) => (chamadas.push(d.kind || "reply"), { respondido: true }) };
const conta = (campos) => banco.db.run(`UPDATE accounts SET ${Object.keys(campos).map((k) => `${k} = ?`).join(", ")} WHERE id = 'acc_dj'`, Object.values(campos));

test("ai.reply confere os direitos da conta antes de responder", async () => {
  const h = createAiReplyHandler({ ai: aiFalsa, db: banco.db, log: {} });
  const reply = { clinicId: "cli_dj", contactId: "c1", ticket: 1 };
  const regra = { kind: "rule", clinicId: "cli_dj", contactId: "c1", text: "Olá", rule: "welcome" };

  // Conta ativa sem plano (fora do SaaS): sem restrição.
  chamadas.length = 0;
  assert.deepEqual(await h(reply), { respondido: true });
  assert.deepEqual(await h(regra), { respondido: true });
  assert.deepEqual(chamadas, ["reply", "rule"]);

  // Plano sem IA: a regra sai, a IA não.
  await conta({ plan_id: "essencial" });
  chamadas.length = 0;
  assert.deepEqual(await h(reply), { descartado: true, motivo: "fora_do_plano:ia" });
  assert.deepEqual(await h(regra), { respondido: true });
  assert.deepEqual(chamadas, ["rule"]);

  // Somente leitura: nada automático.
  await conta({ plan_id: "agencia", status: "read_only" });
  chamadas.length = 0;
  assert.equal((await h(reply)).motivo, "somente_leitura:read_only");
  assert.equal((await h(regra)).motivo, "somente_leitura:read_only");
  assert.deepEqual(chamadas, []);

  // Direitos ilegíveis (JSON quebrado): nega.
  await conta({ status: "active", features_override_json: "{quebrado" });
  assert.equal((await h(reply)).motivo, "direitos_indisponiveis");
  assert.deepEqual(chamadas, []);
  await conta({ features_override_json: "{}" });
  assert.deepEqual(await h(reply), { respondido: true });
});

// Pendência da integração (M10y): webhook.deliver exige `api`; wa.send exige `whatsapp`. Em
// somente leitura ou fora do plano nada sai e o motivo fica registrado; erro ao ler os direitos
// retenta (fail-closed: não entrega agora).
test("webhook.deliver confere os direitos: fora do plano ou somente leitura não entrega e registra o motivo", async () => {
  const { createWebhookDeliverHandler } = await import("../server/jobs/handlers/webhook-deliver.mjs");
  const http = await import("node:http");
  const recebidos = [];
  const srv = http.createServer((req, res) => {
    recebidos.push(req.url);
    req.resume();
    req.on("end", () => res.end("ok"));
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${/** @type {any} */ (srv.address()).port}/hook`;
  try {
    const now = new Date().toISOString();
    await banco.db.run("INSERT INTO webhooks (id, clinic_id, name, url, secret, events_json, active, created_at) VALUES ('whk_dj', 'cli_dj', 'n8n', ?, 's', '[\"*\"]', 1, ?)", [url, now]);
    const h = createWebhookDeliverHandler({ db: banco.db, log: {} });
    const job = { webhookId: "whk_dj", clinicId: "cli_dj", event: "appointment.created", payload: { x: 1 }, eventId: "evt_dj" };
    await conta({ status: "active", plan_id: "agencia", features_override_json: "{}" });
    assert.equal((await h(job)).statusCode, 200);
    assert.equal(recebidos.length, 1);

    await conta({ plan_id: "essencial" });
    assert.deepEqual(await h(job), { descartado: true, motivo: "fora_do_plano:api" });
    await conta({ plan_id: "agencia", status: "read_only" });
    assert.deepEqual(await h(job), { descartado: true, motivo: "somente_leitura:read_only" });
    assert.equal(recebidos.length, 1, "nada entregue negado");
    const logs = await banco.db.all("SELECT ok, status_code, error_message, request_body FROM webhook_logs WHERE webhook_id = 'whk_dj' AND ok = 0 ORDER BY created_at");
    assert.deepEqual(logs.map((l) => l.error_message), ["Não entregue: fora_do_plano:api", "Não entregue: somente_leitura:read_only"]);
    assert.ok(logs.every((l) => l.request_body === "" && l.status_code == null), "log da negação sem corpo");

    // Direitos ilegíveis: lança (a fila tenta de novo), não entrega.
    await conta({ status: "active", features_override_json: "{quebrado" });
    await assert.rejects(h(job), /direitos da conta indisponiveis/);
    assert.equal(recebidos.length, 1);
  } finally {
    await conta({ status: "active", plan_id: null, features_override_json: "{}" });
    await new Promise((ok) => srv.close(ok));
  }
});

test("wa.send confere os direitos: negado vira 'não enviada' com o motivo, sem chamar a Evolution", async () => {
  const { WA_SEND_TENTATIVAS, createWaSendHandler } = await import("../server/jobs/handlers/wa-send.mjs");
  const now = new Date().toISOString();
  await banco.db.run("INSERT INTO wa_contacts (id, clinic_id, phone, name, created_at) VALUES ('wct_dj', 'cli_dj', '5511999990000', 'Paciente', ?)", [now]);
  const msg = async (id) => {
    await banco.db.run("INSERT INTO wa_messages (id, clinic_id, contact_id, direction, body, status, created_at) VALUES (?, 'cli_dj', 'wct_dj', 'out', 'Olá', 'queued', ?)", [id, now]);
    return { clinicId: "cli_dj", messageId: id };
  };
  const envios = [];
  const wa = { processarEnvio: async (c, m) => (envios.push(m), { enviada: true }) };
  const h = createWaSendHandler({ wa, db: banco.db, log: {} });
  const linha = (id) => banco.db.one("SELECT status, error FROM wa_messages WHERE id = ?", [id]);

  assert.deepEqual(await h(await msg("wam_dj_1"), { retryCount: 0 }), { enviada: true });

  await conta({ status: "read_only" });
  assert.deepEqual(await h(await msg("wam_dj_2"), { retryCount: 0 }), { falhou: true, motivo: "somente_leitura:read_only" });
  assert.deepEqual(await linha("wam_dj_2"), { status: "failed", error: "Não enviada: a conta está em modo somente leitura." });

  await conta({ status: "active", features_override_json: JSON.stringify({ whatsapp: false }) });
  assert.equal((await h(await msg("wam_dj_3"), { retryCount: 0 })).motivo, "fora_do_plano:whatsapp");
  assert.equal((await linha("wam_dj_3")).status, "failed");

  // Ilegível: retenta até a última tentativa, que marca.
  await conta({ features_override_json: "{quebrado" });
  const j4 = await msg("wam_dj_4");
  await assert.rejects(h(j4, { retryCount: 0 }), /indisponiveis/);
  assert.equal((await linha("wam_dj_4")).status, "queued");
  assert.equal((await h(j4, { retryCount: WA_SEND_TENTATIVAS - 1 })).motivo, "direitos_indisponiveis");
  assert.equal((await linha("wam_dj_4")).status, "failed");
  assert.deepEqual(envios, ["wam_dj_1"]);
  await conta({ features_override_json: "{}" });
});
