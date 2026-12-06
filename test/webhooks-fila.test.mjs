import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { dispatchWebhookEvent } from "../server/webhooks.mjs";
import { DEAD_LETTER, QUEUES } from "../server/jobs/boss.mjs";
import { createWebhookDeliverHandler } from "../server/jobs/handlers/webhook-deliver.mjs";
import { __netGuardTest } from "../server/net-guard.mjs";
import { PG_TEST_URL, apagarDbsDeTeste, criarBancoDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wh-fila-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
const bancos = [];
const fechar = [];

after(async () => {
  for (const f of fechar.splice(0)) await f().catch(() => {});
  for (const b of bancos.splice(0)) await b.apagar().catch(() => {});
  await apagarDbsDeTeste();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const base = (nome) => ({ silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, nome, "e"), midiaDir: path.join(tmpDir, nome, "m") });

/** Receptor que responde com os status da lista, um por requisição (depois, 200). */
async function receptor(statuses) {
  const recebidos = [];
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      recebidos.push(JSON.parse(b || "{}"));
      res.writeHead(statuses[recebidos.length - 1] ?? 200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  srv.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  return { recebidos, url: `http://127.0.0.1:${/** @type {any} */ (srv.address()).port}/hook`, close: () => new Promise((r) => srv.close(r)) };
}

async function criarWebhook(db, url) {
  const clinicId = (await db.one("SELECT id FROM clinics ORDER BY created_at LIMIT 1")).id;
  const id = `wh_${Math.random().toString(36).slice(2)}`;
  await db.run("INSERT INTO webhooks (id, clinic_id, name, url, events_json, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)", [
    id, clinicId, "teste", url, JSON.stringify(["appointment.created"]), new Date().toISOString(),
  ]);
  return { id, clinicId };
}

test("falha temporária é retentada", async () => {
  // Com Postgres, o app abre o banco pela URL e a fila é o pg-boss (durável); sem, fila no processo.
  const banco = PG_TEST_URL ? await criarBancoDeTeste() : null;
  if (banco) bancos.push(banco);
  const { db, jobs } = await createApp({
    ...base("a"),
    ...(banco ? { databaseUrl: banco.url } : { dbPath: path.join(tmpDir, "a.sqlite") }),
    jobsOptions: { pollingIntervalSeconds: 0.5, overrides: { [QUEUES.WEBHOOK_DELIVER]: { retryDelay: banco ? 1 : 0.05 } } },
  });
  fechar.push(() => db.close());
  assert.equal(jobs.driver, banco ? "pgboss" : "memory");
  const r = await receptor([503]);
  fechar.push(r.close);
  const { id, clinicId } = await criarWebhook(db, r.url);

  const ids = await dispatchWebhookEvent(db, clinicId, "appointment.created", { appointmentId: "apt_1" });
  assert.equal(ids.length, 1, "um job por webhook inscrito");
  assert.equal(r.recebidos.length, 0, "o disparo só enfileira");
  await dispatchWebhookEvent(db, clinicId, "patient.created", { x: 1 }); // não inscrito: nada
  await jobs.drain({ queues: [QUEUES.WEBHOOK_DELIVER], timeoutMs: 20_000 });

  assert.equal(r.recebidos.length, 2, "a 1a falhou (503), a 2a entregou");
  assert.equal(r.recebidos[0].id, r.recebidos[1].id, "mesmo id de evento nas tentativas");
  assert.deepEqual(r.recebidos[1].data, { appointmentId: "apt_1" });
  const logs = await db.all("SELECT status_code, ok FROM webhook_logs WHERE webhook_id = ? ORDER BY created_at", [id]);
  assert.deepEqual(logs.map((l) => [Number(l.status_code), Number(l.ok)]), [[503, 0], [200, 1]]);
});

test("webhook sempre fora do ar: 5 tentativas e desiste; webhook desligado não recebe", async () => {
  const dbBase = await dbDeTeste(path.join(tmpDir, "b.sqlite"));
  const { db, jobs } = await createApp({
    ...base("b"),
    db: dbBase,
    jobsOptions: { overrides: { [QUEUES.WEBHOOK_DELIVER]: { retryDelay: 0.02 } } },
  });
  fechar.push(async () => { await jobs.stop(); await db.close(); });
  assert.equal(jobs.driver, "memory");
  const r = await receptor([500, 500, 500, 500, 500, 500, 500]);
  fechar.push(r.close);
  const { id, clinicId } = await criarWebhook(db, r.url);
  await dispatchWebhookEvent(db, clinicId, "appointment.created", { n: 1 });
  await jobs.drain({ timeoutMs: 10_000 });
  assert.equal(r.recebidos.length, 5);
  assert.equal((await db.one("SELECT COUNT(*) AS n FROM webhook_logs WHERE webhook_id = ?", [id])).n, 5);

  // Desligado entre o evento e a entrega: o job não entrega.
  await db.run("UPDATE webhooks SET active = 0 WHERE id = ?", [id]);
  await jobs.enqueue(QUEUES.WEBHOOK_DELIVER, { webhookId: id, clinicId, event: "appointment.created", payload: { n: 2 } });
  await jobs.drain({ timeoutMs: 10_000 });
  assert.equal(r.recebidos.length, 5);
});

test("pg-boss: 5 tentativas, desiste e o job vai para a fila de falhas", { skip: PG_TEST_URL ? false : "sem PULSO_TEST_DATABASE_URL" }, async () => {
  const banco = await criarBancoDeTeste();
  bancos.push(banco);
  const { db, jobs } = await createApp({
    ...base("c"),
    databaseUrl: banco.url,
    jobsOptions: { pollingIntervalSeconds: 0.5, overrides: { [QUEUES.WEBHOOK_DELIVER]: { retryDelay: 1, retryBackoff: false } } },
  });
  fechar.push(() => db.close());
  assert.equal(jobs.driver, "pgboss");
  const r = await receptor([500, 500, 500, 500, 500, 500, 500]);
  fechar.push(r.close);
  const { clinicId } = await criarWebhook(db, r.url);
  await dispatchWebhookEvent(db, clinicId, "appointment.created", { n: 1 });
  await jobs.drain({ queues: [QUEUES.WEBHOOK_DELIVER], timeoutMs: 40_000 });
  assert.equal(r.recebidos.length, 5);
  const boss = /** @type {any} */ (jobs).boss;
  const estados = await boss.getDb().executeSql("SELECT name, state FROM pgboss.job WHERE name = ANY($1)", [[QUEUES.WEBHOOK_DELIVER, DEAD_LETTER[QUEUES.WEBHOOK_DELIVER]]]);
  assert.deepEqual(estados.rows.map((x) => `${x.name}:${x.state}`).sort(), [`${DEAD_LETTER[QUEUES.WEBHOOK_DELIVER]}:created`, `${QUEUES.WEBHOOK_DELIVER}:failed`]);
});

test("DNS temporário retenta; só o porteiro de SSRF desiste na hora", async () => {
  const antes = process.env.PULSO_ALLOW_PRIVATE_GATEWAYS;
  process.env.PULSO_ALLOW_PRIVATE_GATEWAYS = "0";
  const hook = { id: "wh_dns", clinic_id: "cl_x", url: "https://hooks.exemplo.com.br/x", secret: "", active: 1 };
  const db = /** @type {any} */ ({ one: async () => hook, run: async () => ({ changes: 1 }) });
  const handler = createWebhookDeliverHandler({ db });
  const data = { webhookId: hook.id, clinicId: hook.clinic_id, event: "appointment.created", payload: {}, eventId: "evt_1" };
  try {
    for (const code of ["EAI_AGAIN", "ENOTFOUND"]) {
      __netGuardTest.lookup = (_h, _o, cb) => cb(Object.assign(new Error(`getaddrinfo ${code}`), { code }));
      await assert.rejects(handler(data), /webhook wh_dns/, `${code} deve retentar`);
    }
    __netGuardTest.lookup = (_h, _o, cb) => cb(null, [{ address: "10.0.0.7", family: 4 }]);
    assert.deepEqual(await handler(data), { blocked: true });
  } finally {
    __netGuardTest.lookup = null;
    if (antes === undefined) delete process.env.PULSO_ALLOW_PRIVATE_GATEWAYS;
    else process.env.PULSO_ALLOW_PRIVATE_GATEWAYS = antes;
  }
});
