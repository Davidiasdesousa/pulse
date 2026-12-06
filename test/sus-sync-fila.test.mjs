// M3-T7: a sincronização DATASUS vira job `sus.sync` (um por vez) no worker; a API responde 202
// com o id, informa o andamento e só lê sus.sqlite. Com PULSO_TEST_DATABASE_URL a fila é o
// pg-boss; sem, a fila em memória. A importação de um pacote de verdade só roda onde há base
// DATASUS local (data/datasus/, git-ignored), como na M0-T1.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";
import { CRON_TZ } from "../server/jobs/handlers/index.mjs";
import { closeSusDatabase, getSusStatus, listLocalPackages, openSusDatabase, susDbCacheKeys } from "../server/datasus.mjs";
import { PG_TEST_URL, criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-sus-fila-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
const susDbPath = path.join(tmpDir, "sus", "sus.sqlite");
const datasusDir = path.join(tmpDir, "datasus-vazio");
fs.mkdirSync(datasusDir, { recursive: true });

let banco = null;
let app;
let apiSo = null;
let server;
let base;
let cookie;
const fechar = [];

before(async () => {
  banco = PG_TEST_URL ? await criarBancoDeTeste() : null;
  app = await createApp({
    ...(banco ? { databaseUrl: banco.url } : { dbPath: path.join(tmpDir, "s.sqlite") }),
    susDbPath, datasusDir,
    silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m"),
    jobsOptions: { pollingIntervalSeconds: 0.5 },
  });
  fechar.push(() => app.db.close());
  server = app.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  const login = await fetch(`${base}/api/auth/demo-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(login.status, 200);
  cookie = /** @type {string} */ (login.headers.get("set-cookie")).split(";")[0];
});

after(async () => {
  await new Promise((r) => server?.close(r));
  for (const f of fechar.splice(0)) await f().catch(() => {});
  closeSusDatabase(susDbPath);
  if (banco) await banco.apagar().catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const H = () => ({ "Content-Type": "application/json", Cookie: cookie });
const pedir = (b, body) => fetch(`${b}/api/admin/sus/sync`, { method: "POST", headers: H(), body: JSON.stringify(body) });

async function esperarFim(b, jobId, timeoutMs = 20_000) {
  const limite = Date.now() + timeoutMs;
  for (;;) {
    const r = await fetch(`${b}/api/admin/sus/sync/${jobId}`, { headers: H() });
    assert.equal(r.status, 200);
    const j = await r.json();
    if (j.status === "done" || j.status === "failed") return j;
    if (Date.now() > limite) throw new Error(`sync ${jobId} não terminou: ${JSON.stringify(j)}`);
    await new Promise((ok) => setTimeout(ok, 200));
  }
}

test("POST /sus/sync responde 202 com o job; GET acompanha até o fim (sem pacote: falha com o motivo)", async () => {
  const r = await pedir(base, { source: "local" });
  assert.equal(r.status, 202);
  const { jobId, status } = await r.json();
  assert.ok(jobId);
  assert.equal(status, "queued");
  const fim = await esperarFim(base, jobId);
  assert.equal(fim.status, "failed");
  assert.match(fim.error, /Nenhum pacote BDSIA local/);
  assert.equal(fim.sync, null);
  assert.ok(fim.finishedAt);
  assert.equal((await fetch(`${base}/api/admin/sus/sync/nao-existe`, { headers: H() })).status, 404);
});

test("a API lê sus.sqlite em somente leitura (o worker é quem escreve)", async () => {
  const st = await fetch(`${base}/api/admin/sus/status`, { headers: H() });
  assert.equal(st.status, 200);
  assert.equal((await st.json()).indexed, false);
  // O cache de conexões da API tem só a de leitura (a importação roda na thread do worker).
  const resolved = path.resolve(susDbPath);
  assert.deepEqual(susDbCacheKeys().filter((k) => k.startsWith(resolved)), [`${resolved}|ro`]);
  const ro = openSusDatabase(susDbPath, { readOnly: true });
  assert.throws(() => ro.exec("DELETE FROM sus_packages"), /readonly/i);
});

test("cron mensal do sus.sync: dia 5 às 04:00 no horário de Brasília", async () => {
  if (app.jobs.driver === "memory") {
    const c = /** @type {any} */ (app.jobs).crons.find((x) => x.name === QUEUES.SUS_SYNC);
    assert.equal(c.cron, "0 4 5 * *");
    assert.equal(c.opts.tz, CRON_TZ);
    return;
  }
  const boss = /** @type {any} */ (app.jobs).boss;
  const r = await boss.getDb().executeSql("SELECT name, cron, timezone FROM pgboss.schedule WHERE name = $1", [QUEUES.SUS_SYNC]);
  assert.deepEqual(r.rows.map((x) => [x.cron, x.timezone]), [["0 4 5 * *", "America/Sao_Paulo"]]);
});

const pacotes = listLocalPackages();
test("com base DATASUS local: o worker importa o pacote e a API lê o resultado", { skip: pacotes.length ? false : "base DATASUS ausente" }, async () => {
  // Pacote de verdade copiado para a pasta do teste (importa num sus.sqlite temporário).
  const outro = path.join(tmpDir, "datasus-real");
  fs.mkdirSync(outro, { recursive: true });
  fs.copyFileSync(pacotes[0].path, path.join(outro, path.basename(pacotes[0].path)));
  const susReal = path.join(tmpDir, "sus-real", "sus.sqlite");
  const a2 = await createApp({
    ...(banco ? { databaseUrl: banco.url } : { dbPath: path.join(tmpDir, "s2.sqlite") }),
    autoSeed: false, susDbPath: susReal, datasusDir: outro,
    silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m"),
    jobsOptions: { pollingIntervalSeconds: 0.5 },
  });
  fechar.unshift(() => a2.db.close());
  const s3 = a2.app.listen(0, "127.0.0.1");
  await new Promise((r) => s3.once("listening", r));
  fechar.unshift(() => new Promise((r) => s3.close(r)));
  const b3 = `http://127.0.0.1:${/** @type {any} */ (s3.address()).port}`;
  const { jobId } = await (await pedir(b3, { source: "local" })).json();
  const fim = await esperarFim(b3, jobId, 15 * 60_000);
  assert.equal(fim.status, "done", fim.error);
  assert.equal(getSusStatus(openSusDatabase(susReal, { readOnly: true }), outro).indexed, true);
  closeSusDatabase(susReal);
});

test("um sync por vez: o segundo pedido recebe o id do que está na fila", { skip: PG_TEST_URL ? false : "a fila em memória é testada em jobs.test.mjs" }, async () => {
  // API sem worker (papel api): o job fica na fila, então os dois pedidos se encontram.
  apiSo = await createApp({
    databaseUrl: banco.url, role: "api", autoSeed: false, susDbPath, datasusDir,
    silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m"),
  });
  fechar.unshift(() => apiSo.db.close());
  const s2 = apiSo.app.listen(0, "127.0.0.1");
  await new Promise((r) => s2.once("listening", r));
  fechar.unshift(() => new Promise((r) => s2.close(r)));
  const b2 = `http://127.0.0.1:${/** @type {any} */ (s2.address()).port}`;
  // O worker do app principal está consumindo: pare-o antes, para o job ficar na fila.
  await app.jobs.stop();
  const a = await (await pedir(b2, { source: "local" })).json();
  const b = await (await pedir(b2, { source: "local", force: true })).json();
  assert.equal(a.jobId, b.jobId);
  const j = await (await fetch(`${b2}/api/admin/sus/sync/${a.jobId}`, { headers: H() })).json();
  assert.equal(j.status, "queued");
});
