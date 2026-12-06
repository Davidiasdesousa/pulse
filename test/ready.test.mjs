// M3-T9: /api/ready (Postgres + fila; 503 se não) separado do /api/health (liveness, leve).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { PG_TEST_URL, criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-ready-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
let banco = null;
let app;
let server;
after(async () => {
  await new Promise((r) => (server ? server.close(r) : r()));
  try { await app?.db.close(); } catch {}
  if (banco) await banco.apagar().catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("/api/ready: 200 com banco e fila de pé; 503 com a fila parada; /api/health não muda", async () => {
  banco = PG_TEST_URL ? await criarBancoDeTeste() : null;
  app = await createApp({
    ...(banco ? { databaseUrl: banco.url, role: "api" } : { dbPath: path.join(tmpDir, "r.sqlite") }),
    silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m"),
  });
  server = app.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  const pronto = await fetch(`${base}/api/ready`);
  assert.equal(pronto.status, 200);
  const corpo = await pronto.json();
  assert.deepEqual(corpo.checks, { db: "ok", jobs: "ok" });
  assert.equal(corpo.role, banco ? "api" : "all");
  await app.jobs.stop();
  const parado = await fetch(`${base}/api/ready`);
  assert.equal(parado.status, 503);
  assert.deepEqual((await parado.json()).checks, { db: "ok", jobs: "falhou" }, "sem detalhe do erro no corpo (vai para o log)");
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});
