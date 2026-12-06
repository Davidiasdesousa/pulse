import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { PG_SKIP, criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-unit-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

const dbs = [];

after(async () => {
  for (const db of dbs) {
    try { await db.close(); } catch {}
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function opts(name, extra = {}) {
  return {
    dbPath: path.join(tmpDir, `${name}.sqlite`),
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
    ...extra,
  };
}

test("createApp entrega Db embrulhado", async () => {
  const { db } = await createApp(opts("a"));
  dbs.push(db);
  assert.equal(typeof db.one, "function");
  assert.equal(db.dialect, "sqlite");
  const row = await db.one("SELECT 1 AS n");
  assert.equal(row.n, 1);

  const again = await createApp(opts("b", { db, dbPath: undefined, autoSeed: false }));
  assert.equal(again.db, db, "Db ja embrulhado nao e embrulhado de novo");
});

test("createApp embrulha db cru recebido", async () => {
  const { openDatabase } = await import("../server/db.mjs");
  const raw = openDatabase(path.join(tmpDir, "raw.sqlite"));
  const { db } = await createApp(opts("c", { db: raw, dbPath: undefined, autoSeed: false }));
  dbs.push(db);
  assert.equal(typeof db.one, "function");
  assert.equal(db.raw, raw);
});

test("createApp com databaseUrl: Postgres migrado no boot, sem DDL de SQLite", { skip: PG_SKIP }, async () => {
  const banco = await criarBancoDeTeste();
  try {
    const { db } = await createApp(opts("pg", { dbPath: undefined, databaseUrl: banco.url }));
    dbs.push(db);
    assert.equal(db.dialect, "postgres");
    assert.equal(db.raw, undefined);
    const mig = await db.all("SELECT id FROM schema_migrations ORDER BY id");
    assert.ok(mig.length >= 2, "baseline e migracoes seguintes aplicadas");
    // Seed rodou e marcou a clinica de exemplo como no SQLite (ensurePrimeiroAcessoSchema).
    const helena = await db.one("SELECT exemplo, onboarding_done_at FROM clinics WHERE id = 'cli_helena'");
    assert.equal(helena.exemplo, 1);
    assert.ok(helena.onboarding_done_at);
    // Segundo boot no mesmo banco: nada a migrar, nada a semear.
    const again = await createApp(opts("pg2", { dbPath: undefined, databaseUrl: banco.url }));
    dbs.push(again.db);
    assert.equal((await again.db.one("SELECT COUNT(*) AS n FROM clinics WHERE id = 'cli_helena'")).n, 1);
    await db.close();
    await again.db.close();
  } finally {
    await banco.apagar();
  }
});

test("dbPath explicito vence o DATABASE_URL do ambiente", async () => {
  const antes = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgres://ninguem:nada@127.0.0.1:1/nao_existe";
  try {
    const { db } = await createApp(opts("env", { autoSeed: false }));
    dbs.push(db);
    assert.equal(db.dialect, "sqlite");
  } finally {
    if (antes === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = antes;
  }
});
