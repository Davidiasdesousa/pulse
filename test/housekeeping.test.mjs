// M3-T8: limpeza (job `housekeeping`, de hora em hora no minuto 30 desde a revisão do M3b) apaga só o que venceu.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";
import { CRON_TZ } from "../server/jobs/handlers/index.mjs";
import { createHousekeepingHandler } from "../server/jobs/handlers/housekeeping.mjs";
import { hashPassword } from "../server/db.mjs";
import { criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-housekeeping-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let banco = null;
let app;
let clinicId;
let userId;
let contactId;
let webhookId;

before(async () => {
  banco = await criarBancoDeTeste();
  app = await createApp({
    databaseUrl: banco.url,
    silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m"),
    jobsOptions: { pollingIntervalSeconds: 0.5 },
  });
  const db = app.db;
  clinicId = (await db.one("SELECT id FROM clinics ORDER BY created_at LIMIT 1")).id;
  userId = "usr_housekeeping";
  await db.run("INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES (?, 'Hk', 'hk@teste.com', ?, 'owner', ?, 1, ?)", [
    userId, hashPassword("senha-housekeeping"), clinicId, new Date().toISOString(),
  ]);
  contactId = (await app.wa.handleInbound(clinicId, { phone: "5511933330001", name: "P", text: "oi", waId: "hk-1" }, { esperarGanchos: true })).contactId;
  webhookId = "wh_housekeeping";
  await db.run("INSERT INTO webhooks (id, clinic_id, name, url, events_json, active, created_at) VALUES (?, ?, 'hk', 'http://127.0.0.1:1/x', '[\"*\"]', 1, ?)", [webhookId, clinicId, new Date().toISOString()]);
});

after(async () => {
  try { await app?.db.close(); } catch {}
  await banco?.apagar().catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const DIA = 86_400_000;

/** Uma linha vencida e uma vigente em cada tabela, relativas a `agora`. */
async function semear(db, agora, sufixo) {
  const iso = (ms) => new Date(ms).toISOString();
  for (const [id, exp] of [[`ses_venc_${sufixo}`, agora - 1000], [`ses_vig_${sufixo}`, agora + DIA]]) {
    await db.run("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)", [id, userId, `hash_${id}`, iso(exp), iso(agora - DIA)]);
  }
  for (const [key, exp] of [[`venc_${sufixo}`, agora - 1], [`vig_${sufixo}`, agora + 60_000]]) {
    await db.run("INSERT INTO rate_limits (key, window_id, window_start, count, expires_at) VALUES (?, 'w', ?, 3, ?)", [key, exp - 900_000, exp]);
  }
  await db.run("DELETE FROM conversation_viewers WHERE contact_id = ?", [contactId]);
  await db.run("INSERT INTO conversation_viewers (clinic_id, contact_id, user_id, seen_at) VALUES (?, ?, ?, ?)", [clinicId, contactId, userId, agora - 61_000]);
  for (const [id, quando] of [[`wlog_venc_${sufixo}`, agora - 91 * DIA], [`wlog_vig_${sufixo}`, agora - 89 * DIA]]) {
    await db.run("INSERT INTO webhook_logs (id, webhook_id, clinic_id, event, created_at) VALUES (?, ?, ?, 'x', ?)", [id, webhookId, clinicId, iso(quando)]);
  }
}

async function restantes(db, sufixo) {
  const ids = async (sql) => (await db.all(sql, [`%_${sufixo}`])).map((r) => Object.values(r)[0]).sort();
  return {
    sessions: await ids("SELECT id FROM sessions WHERE id LIKE ?"),
    rate_limits: await ids("SELECT key FROM rate_limits WHERE key LIKE ?"),
    webhook_logs: await ids("SELECT id FROM webhook_logs WHERE id LIKE ?"),
    viewers: (await db.all("SELECT user_id FROM conversation_viewers WHERE contact_id = ?", [contactId])).length,
  };
}

test("housekeeping apaga sessões, rate_limits, presença e webhook_logs vencidos; mantém os vigentes", async () => {
  const agora = Date.now();
  await semear(app.db, agora, "h1");
  const r = await createHousekeepingHandler({ db: app.db, log: {} }, { agora: () => agora })();
  assert.ok(r.sessions >= 1 && r.rate_limits >= 1 && r.conversation_viewers === 1 && r.webhook_logs === 1, JSON.stringify(r));
  assert.deepEqual(await restantes(app.db, "h1"), {
    sessions: ["ses_vig_h1"],
    rate_limits: ["vig_h1"],
    webhook_logs: ["wlog_vig_h1"],
    viewers: 0,
  });
});

test("housekeeping pela fila e cron de hora em hora (minuto 30) no horário de Brasília", async () => {
  await semear(app.db, Date.now(), "h2");
  const id = await app.jobs.enqueue(QUEUES.HOUSEKEEPING, {}, { singletonKey: "housekeeping" });
  await app.jobs.drain({ queues: [QUEUES.HOUSEKEEPING], timeoutMs: 15_000 });
  const job = await app.jobs.getJob(QUEUES.HOUSEKEEPING, id);
  assert.equal(job.state, "completed");
  assert.equal(job.output.webhook_logs, 1);
  assert.deepEqual((await restantes(app.db, "h2")).webhook_logs, ["wlog_vig_h2"]);
  const r = await /** @type {any} */ (app.jobs).boss.getDb().executeSql("SELECT cron, timezone FROM pgboss.schedule WHERE name = $1", [QUEUES.HOUSEKEEPING]);
  assert.deepEqual(r.rows.map((x) => [x.cron, x.timezone]), [["30 * * * *", CRON_TZ]]);
});

test("revisão do M5a, menor 1: mensagem queued há mais de 10 min sem job wa.send vivo vira não enviada", async () => {
  const agora = Date.now();
  const ins = (id, quando) =>
    app.db.run("INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, created_at) VALUES (?, ?, ?, 'out', 'Equipe', 'x', '{}', 'queued', ?)", [
      id, clinicId, contactId, new Date(quando).toISOString(),
    ]);
  await ins("wam_hk_presa", agora - 11 * 60_000);
  await ins("wam_hk_nova", agora - 60_000);
  await ins("wam_hk_com_job", agora - 11 * 60_000);
  // Job ainda vivo (vez reservada lá na frente): não mexe.
  await app.jobs.enqueue(QUEUES.WA_SEND, { clinicId, messageId: "wam_hk_com_job" }, { singletonKey: "wa-send:wam_hk_com_job", startAfter: 3600 });
  const r = await createHousekeepingHandler({ db: app.db, log: {} }, { agora: () => agora })();
  assert.equal(r.envios_presos, 1);
  const st = Object.fromEntries((await app.db.all("SELECT id, status FROM wa_messages WHERE id LIKE 'wam_hk_%'")).map((x) => [x.id, x.status]));
  assert.deepEqual(st, { wam_hk_presa: "failed", wam_hk_nova: "queued", wam_hk_com_job: "queued" });
});

test("revisão da M5b, I-1: a limpeza arruma os connects do WhatsApp gerenciado interrompidos", async () => {
  let chamou = 0;
  const wa = { limparConnectsInterrompidos: async () => ((chamou += 1), 2) };
  const r = await createHousekeepingHandler({ db: app.db, wa, log: {} })();
  assert.equal(chamou, 1);
  assert.equal(r.connects_interrompidos, 2);
  // Pela fila: o handler registrado recebe o serviço do app.
  assert.equal(typeof app.wa.limparConnectsInterrompidos, "function");
});
