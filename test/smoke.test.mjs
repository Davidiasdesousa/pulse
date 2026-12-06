import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { PG_TEST_URL, criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-unit-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let server;
let db;
let banco = null;

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db?.close?.(); } catch {}
  if (banco) await banco.apagar();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("createApp sobe e /api/health responde ok", async () => {
  // Com Postgres: banco vazio, o boot roda as migracoes (caminho do `npm start` com DATABASE_URL).
  if (PG_TEST_URL) banco = await criarBancoDeTeste();
  const created = await createApp({
    ...(banco ? { databaseUrl: banco.url } : { dbPath: path.join(tmpDir, "unit.sqlite") }),
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  db = created.db;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
});
