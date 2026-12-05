import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { openDatabase } from "../server/db.mjs";
import { wrapSqlite } from "../server/data/db.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-ratelimit-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";

const abertos = [];
after(async () => {
  for (const { server, db } of abertos) {
    if (server) await new Promise((r) => server.close(r));
    try { await db.close(); } catch {}
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Com latencia, sem reservar a tentativa antes do primeiro await todas as requisicoes passariam no check().
async function subir(name, { autoSeed = false } = {}) {
  const { app, db } = await createApp({
    db: comLatencia(wrapSqlite(openDatabase(path.join(tmpDir, `${name}.sqlite`)))),
    autoSeed,
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  abertos.push({ server, db });
  return `http://127.0.0.1:${server.address().port}`;
}

const contar = (lista, s) => lista.filter((x) => x === s).length;
const json = { "Content-Type": "application/json" };

test("rate limit: login com senha errada em rajada — só 8 tentativas por conta passam do limite", async () => {
  const base = await subir("login");
  const status = (await Promise.all(Array.from({ length: 12 }, () =>
    fetch(`${base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email: "x@teste.com", password: "errada-errada" }) }),
  ))).map((r) => r.status);
  assert.equal(contar(status, 401), 8, `status: ${status}`);
  assert.equal(contar(status, 429), 4, `status: ${status}`);
});

test("rate limit: chave de API inválida em rajada — só 20 passam do limite", async () => {
  const base = await subir("apikey");
  const status = (await Promise.all(Array.from({ length: 25 }, () =>
    fetch(`${base}/api/v1/clinic`, { headers: { Authorization: "Bearer pls_invalida" } }),
  ))).map((r) => r.status);
  assert.equal(contar(status, 401), 20, `status: ${status}`);
  assert.equal(contar(status, 429), 5, `status: ${status}`);
});

test("rate limit: /setup com código errado em rajada — só 30 passam do limite", async () => {
  const base = await subir("setup");
  const status = (await Promise.all(Array.from({ length: 35 }, () =>
    fetch(`${base}/api/auth/setup`, { method: "POST", headers: json, body: JSON.stringify({ setupToken: "errado", name: "Dono", email: "d@teste.com", password: "senha-bem-forte-123" }) }),
  ))).map((r) => r.status);
  assert.equal(contar(status, 403), 30, `status: ${status}`);
  assert.equal(contar(status, 429), 5, `status: ${status}`);
});

test("rate limit: /demo-login em rajada — só 12 passam do limite", async () => {
  const base = await subir("demo", { autoSeed: true });
  const status = (await Promise.all(Array.from({ length: 16 }, () =>
    fetch(`${base}/api/auth/demo-login`, { method: "POST", headers: json, body: "{}" }),
  ))).map((r) => r.status);
  assert.equal(contar(status, 200), 12, `status: ${status}`);
  assert.equal(contar(status, 429), 4, `status: ${status}`);
});
