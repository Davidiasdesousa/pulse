import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { createApp, pgPoolOptions } from "../server/index.mjs";
import { createPgDb } from "../server/data/pg.mjs";
import { migrate } from "../server/migrate.mjs";
import { PG_SKIP, PG_TEST_URL, criarBancoDeTeste } from "./helpers/pg.mjs";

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

test("pgPoolOptions: PULSO_PG_IDLE_IN_TX_TIMEOUT_MS=0 desliga em vez de cair no padrao", () => {
  const antes = process.env.PULSO_PG_IDLE_IN_TX_TIMEOUT_MS;
  try {
    process.env.PULSO_PG_IDLE_IN_TX_TIMEOUT_MS = "0";
    assert.equal(pgPoolOptions({}).idle_in_transaction_session_timeout, 0);
    process.env.PULSO_PG_IDLE_IN_TX_TIMEOUT_MS = "-5";
    assert.equal(pgPoolOptions({}).idle_in_transaction_session_timeout, 60_000);
    process.env.PULSO_PG_IDLE_IN_TX_TIMEOUT_MS = "";
    assert.equal(pgPoolOptions({}).idle_in_transaction_session_timeout, 60_000);
    // Nas outras envs 0 continua invalido (pool de 0 conexoes nao existe).
    process.env.PULSO_PG_POOL_MAX = "0";
    assert.equal(pgPoolOptions({}).max, 10);
  } finally {
    delete process.env.PULSO_PG_POOL_MAX;
    if (antes === undefined) delete process.env.PULSO_PG_IDLE_IN_TX_TIMEOUT_MS; else process.env.PULSO_PG_IDLE_IN_TX_TIMEOUT_MS = antes;
  }
});

test("createApp fecha o pool se o boot falha depois do migrate", { skip: PG_SKIP }, async () => {
  const banco = await criarBancoDeTeste();
  try {
    // Banco migrado com um gatilho que recusa INSERT em clinics: o migrate do boot passa e o seed falha.
    const prep = createPgDb(banco.url, { max: 1 });
    try {
      await migrate(prep);
      await prep.script(`
        CREATE FUNCTION recusa_clinica() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boot quebrado de proposito'; END $$;
        CREATE TRIGGER recusa_clinica BEFORE INSERT ON clinics FOR EACH ROW EXECUTE FUNCTION recusa_clinica();
      `);
    } finally {
      await prep.close();
    }
    await assert.rejects(createApp(opts("pg-falha", { dbPath: undefined, databaseUrl: banco.url })), /boot quebrado de proposito/);
    // Nenhuma conexao do app ficou aberta no banco (sem o close, o pool seguraria as ociosas por 30 s).
    const admin = new pg.Client({ connectionString: PG_TEST_URL });
    await admin.connect();
    try {
      let n = -1;
      for (let i = 0; i < 20; i += 1) {
        n = Number((await admin.query("SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = $1", [banco.nome])).rows[0].n);
        if (n === 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(n, 0, "conexoes do app ainda abertas depois da falha do boot");
    } finally {
      await admin.end();
    }
  } finally {
    await banco.apagar();
  }
});
