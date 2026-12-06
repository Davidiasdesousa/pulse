// Revisao M11 (filas, menor 6): worker parado ou travado nao aparecia em lugar nenhum. Agora o
// processo que consome a fila grava um batimento a cada 30 s em `worker_heartbeats`; o /api/ready
// diz `worker: ok|stale` (stale depois de 2 min, sem derrubar a prontidao), o /system mostra e o
// HEALTHCHECK do worker confere o batimento do proprio container.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BATIMENTO_VELHO_MS, estadoDoWorker, iniciarBatimento } from "../server/jobs/batimento.mjs";
import { createHousekeepingHandler } from "../server/jobs/handlers/housekeeping.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let A;
let dono;

before(async () => {
  A = await subirApp("batimento", { jobsOptions: { pollingIntervalSeconds: 0.5 } });
  dono = await A.superadmin("dono-bat@pulso.app", "owner");
});
after(async () => {
  await A?.fechar();
});

const espera = (ms) => new Promise((ok) => setTimeout(ok, ms));
const iso = (ms) => new Date(ms).toISOString();

test("o processo que consome grava o batimento no boot; /api/ready diz worker ok e, com o batimento velho, stale sem derrubar", async () => {
  const linhas = await A.db.all("SELECT * FROM worker_heartbeats WHERE host = ? AND pid = ?", [os.hostname(), process.pid]);
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].role, "all");
  assert.ok(Date.now() - Date.parse(linhas[0].seen_at) < 60_000);
  let r = await A.http("GET", "/api/ready");
  assert.equal(r.status, 200);
  assert.equal(r.json.worker, "ok");

  await A.db.run("UPDATE worker_heartbeats SET seen_at = ?", [iso(Date.now() - BATIMENTO_VELHO_MS - 5000)]);
  r = await A.http("GET", "/api/ready");
  assert.equal(r.status, 200, "worker parado nao derruba a prontidao da API");
  assert.equal(r.json.ok, true);
  assert.equal(r.json.worker, "stale");
  assert.equal(await estadoDoWorker(A.db), "stale");
});

test("o batimento renova no intervalo e para com a fila; a limpeza apaga batimento de mais de 1 dia", async () => {
  const paradas = [];
  const fila = { aoParar: (fn) => paradas.push(fn) };
  await iniciarBatimento(A.db, /** @type {any} */ (fila), { role: "worker", intervaloMs: 40, id: "bat_teste", log: {} });
  const primeiro = (await A.db.one("SELECT seen_at FROM worker_heartbeats WHERE id = 'bat_teste'")).seen_at;
  const limite = Date.now() + 10_000;
  while ((await A.db.one("SELECT seen_at FROM worker_heartbeats WHERE id = 'bat_teste'")).seen_at <= primeiro) {
    assert.ok(Date.now() < limite, "o batimento nao renovou em 10 s");
    await espera(30);
  }
  for (const p of paradas) await p();
  const parado = (await A.db.one("SELECT seen_at FROM worker_heartbeats WHERE id = 'bat_teste'")).seen_at;
  await espera(150);
  assert.equal((await A.db.one("SELECT seen_at FROM worker_heartbeats WHERE id = 'bat_teste'")).seen_at, parado);

  await A.db.run("INSERT INTO worker_heartbeats (id, host, pid, role, started_at, seen_at) VALUES ('bat_velho', 'h', 1, 'worker', ?, ?)", [iso(Date.now() - 3 * 86_400_000), iso(Date.now() - 2 * 86_400_000)]);
  const hk = await createHousekeepingHandler({ db: A.db, log: {} })();
  assert.ok(hk.worker_heartbeats >= 1, JSON.stringify(hk));
  assert.equal(await A.db.one("SELECT id FROM worker_heartbeats WHERE id = 'bat_velho'"), undefined);
  assert.ok(await A.db.one("SELECT id FROM worker_heartbeats WHERE id = 'bat_teste'"));
});

test("/system mostra o estado do worker e o ultimo batimento", async () => {
  await A.db.run("UPDATE worker_heartbeats SET seen_at = ? WHERE id = 'bat_teste'", [iso(Date.now())]);
  const r = await A.http("GET", "/api/platform/system", { cookie: dono.cookie });
  assert.equal(r.status, 200);
  assert.equal(r.json.worker.status, "ok");
  assert.ok(r.json.worker.lastSeenAt);
  assert.ok(r.json.worker.instances.some((i) => i.id === "bat_teste" && i.role === "worker" && i.status === "ok"));
});

/** Roda o HEALTHCHECK no papel worker contra o banco do teste. */
function healthcheck() {
  return new Promise((ok) => {
    execFile(process.execPath, [path.join(RAIZ, "scripts", "healthcheck.mjs")], { env: { ...process.env, PULSO_ROLE: "worker", DATABASE_URL: A.db.url || "" }, timeout: 15_000 }, (err, _out, saida) => {
      ok({ codigo: err ? (typeof err.code === "number" ? err.code : 1) : 0, saida: String(saida) });
    });
  });
}

test("HEALTHCHECK do worker: saudavel so com o batimento do proprio container fresco", async () => {
  assert.ok(A.db.url, "o Db do teste expoe a URL");
  // O app do teste tambem consome (papel all) e bate com este host: para a fila dele antes.
  await A.jobs.stop();
  const host = os.hostname();
  await A.db.run("DELETE FROM worker_heartbeats WHERE host = ?", [host]);
  // Outro container com batimento fresco nao conta.
  await A.db.run("INSERT INTO worker_heartbeats (id, host, pid, role, started_at, seen_at) VALUES ('bat_outro', 'outro-host', 1, 'worker', ?, ?)", [iso(Date.now()), iso(Date.now())]);
  let r = await healthcheck();
  assert.equal(r.codigo, 1, r.saida);
  assert.match(r.saida, /batimento/);
  await A.db.run("INSERT INTO worker_heartbeats (id, host, pid, role, started_at, seen_at) VALUES ('bat_meu', ?, 2, 'worker', ?, ?)", [host, iso(Date.now()), iso(Date.now() - BATIMENTO_VELHO_MS - 5000)]);
  r = await healthcheck();
  assert.equal(r.codigo, 1, r.saida);
  await A.db.run("UPDATE worker_heartbeats SET seen_at = ? WHERE id = 'bat_meu'", [iso(Date.now())]);
  r = await healthcheck();
  assert.equal(r.codigo, 0, r.saida);
});
