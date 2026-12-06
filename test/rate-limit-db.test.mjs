// M3-T5: o limitador de tentativas conta na tabela rate_limits (spec D8), entao vale entre
// instancias da API: dois apps (pools e filas proprios) no mesmo Postgres.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { createRateLimiter } from "../server/auth.mjs";
import { criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-rl-db-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let banco = null;
const apps = [];
const servers = [];
const bases = [];

async function subir(seed) {
  const a = await createApp({
    databaseUrl: banco.url, role: "api",
    autoSeed: seed, silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m"),
  });
  apps.push(a);
  const server = a.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  servers.push(server);
  bases.push(`http://127.0.0.1:${/** @type {any} */ (server.address()).port}`);
}

before(async () => {
  banco = await criarBancoDeTeste();
  await subir(true);
  await subir(false);
});

after(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  for (const a of apps) {
    try { await a.db.close(); } catch {}
  }
  await banco?.apagar().catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const json = { "Content-Type": "application/json" };
const login = (base, email) =>
  fetch(`${base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email, password: "senha-errada-123" }) }).then((r) => r.status);

test("dois apps no mesmo banco somam as tentativas", async () => {
  // Limite por conta: 8 falhas. 5 em cada instancia, alternando: a 9a e a 10a ja sao 429.
  const status = [];
  for (let i = 0; i < 10; i += 1) status.push(await login(bases[i % 2], "alvo@teste.com"));
  assert.deepEqual(status, [401, 401, 401, 401, 401, 401, 401, 401, 429, 429], `status: ${status}`);
  // Em rajada nas duas instancias ao mesmo tempo, outra conta: so 8 passam.
  const rajada = await Promise.all(Array.from({ length: 12 }, (_, i) => login(bases[i % 2], "rajada@teste.com")));
  assert.equal(rajada.filter((s) => s === 401).length, 8, `status: ${rajada}`);
  assert.equal(rajada.filter((s) => s === 429).length, 4, `status: ${rajada}`);
  const row = await apps[0].db.one("SELECT count, expires_at FROM rate_limits WHERE key = ?", ["conta|login-acct:rajada@teste.com"]);
  assert.equal(Number(row.count), 8);
  assert.ok(Number(row.expires_at) > Date.now());
});

test("rate_limits: janela vence, release só devolve a própria reserva, reset apaga", async () => {
  const db = apps[0].db;
  let agora = 1_000_000;
  const rl = createRateLimiter({ db, scope: "teste", windowMs: 60_000, maxAttempts: 3, now: () => agora });
  const a = await rl.take("k");
  assert.equal(a.allowed, true);
  assert.equal(a.remaining, 3);
  await rl.take("k");
  await rl.take("k");
  const negado = await rl.take("k");
  assert.equal(negado.allowed, false);
  assert.equal(negado.retryAfterSec, 60);
  assert.equal((await rl.check("k")).allowed, false);
  // Janela nova: a reserva antiga nao desconta a contagem nova.
  agora += 60_000;
  const b = await rl.take("k");
  assert.equal(b.allowed, true);
  await rl.release("k", a.token);
  assert.equal((await rl.check("k")).remaining, 2);
  await rl.release("k", b.token);
  assert.equal((await rl.check("k")).remaining, 3);
  // reset, depois take na mesma ms: o token antigo nao vale.
  const c = await rl.take("k");
  await rl.reset("k");
  await rl.take("k");
  await rl.release("k", c.token);
  assert.equal((await rl.check("k")).remaining, 2);
  // hit conta sem reservar.
  await rl.hit("k");
  assert.equal((await rl.check("k")).remaining, 1);
  // Escopos diferentes nao se misturam.
  const outro = createRateLimiter({ db, scope: "outro", windowMs: 60_000, maxAttempts: 3, now: () => agora });
  assert.equal((await outro.check("k")).remaining, 3);
});

test("rate_limits: sem now, a janela usa o relógio do banco (instâncias com relógio torto não mudam nada)", async () => {
  const db = apps[0].db;
  // Janela longa (60 s): com o Postgres carregado, os tres pedidos nunca passam da janela. O fim
  // da janela e simulado no proprio banco (sem esperar o relogio de parede).
  const rl = createRateLimiter({ db, scope: "relogio", windowMs: 60_000, maxAttempts: 2 });
  assert.equal((await rl.take("k")).allowed, true);
  assert.equal((await rl.take("k")).allowed, true);
  const negado = await rl.take("k");
  assert.equal(negado.allowed, false);
  assert.ok(negado.retryAfterSec >= 1 && negado.retryAfterSec <= 60, `retryAfterSec ${negado.retryAfterSec}`);
  const agoraDoBanco = "CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)";
  const row = await db.one(`SELECT window_start, expires_at, ${agoraDoBanco} AS agora FROM rate_limits WHERE key = ?`, ["relogio|k"]);
  assert.equal(Number(row.expires_at) - Number(row.window_start), 60_000);
  // Retry-After e o que falta da janela no relogio do banco (lido depois, entao nunca maior).
  const restante = Math.ceil((Number(row.expires_at) - Number(row.agora)) / 1000);
  assert.ok(negado.retryAfterSec >= restante, `retryAfterSec ${negado.retryAfterSec} >= ${restante}`);
  assert.ok(Math.abs(Number(row.window_start) - Date.now()) < 60_000, "instante em ms desde a época");
  // Passou a janela no relógio do banco (expires_at 1 ms antes do clock_timestamp()): abre de novo.
  await db.run(`UPDATE rate_limits SET window_start = ${agoraDoBanco} - 60001, expires_at = ${agoraDoBanco} - 1 WHERE key = ?`, ["relogio|k"]);
  assert.equal((await rl.check("k")).allowed, true);
  assert.equal((await rl.take("k")).allowed, true);
});

// Integração das trilhas: os limitadores da conta (trilha B: cadastro, forgot, tokens e TOTP)
// passaram para o mesmo banco; o do forgot por IP (10 a cada 15 min) soma entre as instâncias.
test("limitador do forgot (trilha B) também soma entre as instâncias", async () => {
  const forgot = (base, i) =>
    fetch(`${base}/api/auth/forgot`, { method: "POST", headers: json, body: JSON.stringify({ email: `ninguem${i}@teste.com` }) }).then((r) => r.status);
  const status = [];
  for (let i = 0; i < 12; i += 1) status.push(await forgot(bases[i % 2], i));
  assert.deepEqual(status, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429, 429], `status: ${status}`);
  const row = await apps[0].db.one("SELECT count FROM rate_limits WHERE key LIKE 'forgot-ip|%'");
  assert.equal(Number(row.count), 10);
});
