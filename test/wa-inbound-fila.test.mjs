import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";
import { parseWebhookMessages } from "../server/whatsapp.mjs";
import { criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wa-fila-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let banco = null;
/** API (`role: api`, só enfileira) e worker (`role: worker`) separados. O worker só sobe dentro do
 * teste, depois dos POSTs: assim "a rota não processa" se confere pelo banco, sem cronômetro. */
let api;
let worker;
let server;
let base;
let clinicId;
let token;

const dirs = (n) => ({ silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, n, "e"), midiaDir: path.join(tmpDir, n, "m") });

before(async () => {
  banco = await criarBancoDeTeste();
  api = await createApp({ databaseUrl: banco.url, role: "api", ...dirs("api") });
  clinicId = (await api.db.one("SELECT id FROM clinics ORDER BY created_at LIMIT 1")).id;
  token = (await api.wa.getConnection(clinicId)).webhook_token;
  server = api.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  for (const a of [api, worker]) {
    try { await a?.db.close(); } catch {}
  }
  await banco?.apagar().catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const postar = (body, q = `?token=${token}`) =>
  fetch(`${base}/api/public/whatsapp/${clinicId}/webhook${q}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("webhook do WhatsApp responde na hora e o worker grava pela fila wa.inbound", async () => {
  const evo = (id, texto) => ({ data: { key: { remoteJid: "5511944440001@s.whatsapp.net", id }, message: { conversation: texto } }, pushName: "Dora" });
  const r = await postar(evo("FILA-1", "Oi, tem horário amanhã?"));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, queued: 1 });
  // Reentrega e grupo: a rota não lê o banco; o grupo nem entra na fila.
  assert.deepEqual(await (await postar(evo("FILA-1", "Oi, tem horário amanhã?"))).json(), { ok: true, queued: 1 });
  assert.deepEqual(await (await postar({ data: { key: { remoteJid: "1203@g.us", id: "G" }, message: { conversation: "grupo" } } })).json(), { ok: true, queued: 0 });
  assert.equal((await postar(evo("FILA-2", "x"), "?token=errado")).status, 401, "sem token válido nada entra");

  // "Responde na hora": sem worker de pé, a rota respondeu e só enfileirou; nada foi gravado no
  // pedido (antes era um limite de 2 s, que falhava com o Postgres compartilhado carregado).
  const contato = "SELECT COUNT(*) AS n FROM wa_messages m JOIN wa_contacts c ON c.id = m.contact_id WHERE c.clinic_id = ? AND c.phone = '5511944440001'";
  assert.equal(Number((await api.db.one(contato, [clinicId])).n), 0, "a rota não grava a mensagem");
  assert.ok(Number((await api.db.one("SELECT COUNT(*) AS n FROM pgboss.job WHERE name = ? AND state = 'created'", [QUEUES.WA_INBOUND])).n) >= 1, "o job ficou na fila");
  worker = await createApp({ databaseUrl: banco.url, role: "worker", autoSeed: false, ...dirs("w"), jobsOptions: { pollingIntervalSeconds: 0.5 } });
  await worker.jobs.drain({ queues: [QUEUES.WA_INBOUND, QUEUES.AI_REPLY], timeoutMs: 20_000 });
  const msgs = await api.db.all("SELECT m.body, m.wa_id FROM wa_messages m JOIN wa_contacts c ON c.id = m.contact_id WHERE c.clinic_id = ? AND c.phone = '5511944440001'", [clinicId]);
  assert.deepEqual(msgs.map((m) => m.wa_id), ["FILA-1"], "uma mensagem, sem duplicar a reentrega");
  assert.equal(msgs[0].body, "Oi, tem horário amanhã?");
});

test("parseWebhookMessages: Meta, WAHA e Evolution; ignora grupo, próprio número e evento sem texto", () => {
  assert.deepEqual(
    parseWebhookMessages({ entry: [{ changes: [{ value: { contacts: [{ wa_id: "5511900000001", profile: { name: "Ana" } }], messages: [{ from: "5511900000001", id: "w1", text: { body: "oi" } }, { from: "5511900000001", id: "w2" }] } }] }] }),
    [{ phone: "5511900000001", name: "Ana", text: "oi", waId: "w1" }],
  );
  assert.deepEqual(parseWebhookMessages({ event: "message", payload: { from: "5511900000002@c.us", body: "olá", id: "h1" } }), [{ phone: "5511900000002", name: "", text: "olá", waId: "h1" }]);
  assert.deepEqual(parseWebhookMessages({ event: "message", payload: { from: "5511900000002@c.us", body: "eu", fromMe: true } }), []);
  assert.deepEqual(parseWebhookMessages({ data: { key: { remoteJid: "5511900000003@s.whatsapp.net", id: "e1", fromMe: true }, message: { conversation: "eu" } } }), []);
  assert.deepEqual(parseWebhookMessages({ event: "presence.update", data: {} }), []);
  assert.deepEqual(parseWebhookMessages(null), []);
});
