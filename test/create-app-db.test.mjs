import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { createApp, pgPoolOptions } from "../server/index.mjs";
import { createPgDb } from "../server/data/pg.mjs";
import { migrate } from "../server/migrate.mjs";
import { PG_TEST_URL, criarBancoDeTeste, criarDbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-unit-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

const dbs = [];

after(async () => {
  for (const db of dbs) {
    try { await db.close(); } catch {}
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function opts(extra = {}) {
  return {
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
    storageDir: path.join(tmpDir, "storage"),
    ...extra,
  };
}

test("createApp usa o Db recebido como esta", async () => {
  const t = await criarDbDeTeste({ max: 2 });
  try {
    const { db } = await createApp(opts({ db: t.db, autoSeed: false }));
    assert.equal(db, t.db, "Db recebido nao e embrulhado de novo");
    assert.equal((await db.one("SELECT 1 AS n")).n, 1);
  } finally {
    await t.drop();
  }
});

test("createApp recusa db que nao e Db", async () => {
  await assert.rejects(createApp(opts({ db: { prepare() {} }, autoSeed: false })), /precisa ser um Db/);
});

test("createApp com databaseUrl: Postgres migrado no boot", async () => {
  const banco = await criarBancoDeTeste();
  try {
    const { db } = await createApp(opts({ databaseUrl: banco.url }));
    dbs.push(db);
    assert.equal(db.dialect, "postgres");
    assert.equal(db.raw, undefined);
    const mig = await db.all("SELECT id FROM schema_migrations ORDER BY id");
    assert.ok(mig.length >= 2, "baseline e migracoes seguintes aplicadas");
    // Seed rodou e marcou a clinica de exemplo (exemplo e primeiro acesso feito).
    const helena = await db.one("SELECT exemplo, onboarding_done_at FROM clinics WHERE id = 'cli_helena'");
    assert.equal(helena.exemplo, 1);
    assert.ok(helena.onboarding_done_at);
    // Segundo boot no mesmo banco: nada a migrar, nada a semear.
    const again = await createApp(opts({ databaseUrl: banco.url }));
    dbs.push(again.db);
    assert.equal((await again.db.one("SELECT COUNT(*) AS n FROM clinics WHERE id = 'cli_helena'")).n, 1);
    await db.close();
    await again.db.close();
  } finally {
    await banco.apagar();
  }
});

/** Roda `fn` com DATABASE_URL/NODE_ENV trocados e restaura depois. */
async function comEnv(vars, fn) {
  const antes = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(antes)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

test("createApp sem DATABASE_URL falha com mensagem de como subir o Postgres", async () => {
  await comEnv({ DATABASE_URL: undefined }, () =>
    assert.rejects(createApp(opts({ autoSeed: false })), /DATABASE_URL nao definida.*docker compose -f docker-compose\.dev\.yml up -d/s));
});

test("createApp recusa dbPath (SQLite removido) mesmo com DATABASE_URL no ambiente", async () => {
  await comEnv({ DATABASE_URL: "postgres://ninguem:nada@127.0.0.1:1/nao_existe" }, () =>
    assert.rejects(createApp(opts({ dbPath: path.join(tmpDir, "x.sqlite"), autoSeed: false })), /dbPath nao existe mais/));
});

test("createApp usa DATABASE_URL do ambiente quando databaseUrl nao vem", async () => {
  const banco = await criarBancoDeTeste();
  try {
    const { db } = await comEnv({ DATABASE_URL: banco.url }, () => createApp(opts({ autoSeed: false })));
    try {
      assert.ok((await db.all("SELECT id FROM schema_migrations")).length >= 2, "migrou no boot (fora de producao)");
    } finally {
      await db.close();
    }
  } finally {
    await banco.apagar();
  }
});

test("em producao o boot nao migra: banco vazio falha (o schema vem de npm run migrate)", async () => {
  const banco = await criarBancoDeTeste();
  try {
    await comEnv({ NODE_ENV: "production", PULSO_SECRET_KEY: "a".repeat(64) }, () =>
      assert.rejects(createApp(opts({ databaseUrl: banco.url, autoSeed: false })), /relation .* does not exist/));
    const prep = createPgDb(banco.url, { max: 1 });
    try {
      assert.equal((await prep.one("SELECT to_regclass('public.schema_migrations') AS t")).t, null, "nenhuma migracao rodou");
      await migrate(prep);
    } finally {
      await prep.close();
    }
    // Migrado por fora (npm run migrate), o boot de producao sobe.
    const { db } = await comEnv({ NODE_ENV: "production", PULSO_SECRET_KEY: "a".repeat(64) }, () =>
      createApp(opts({ databaseUrl: banco.url, autoSeed: false })));
    await db.close();
  } finally {
    await banco.apagar();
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

test("createApp fecha o pool se o boot falha depois do migrate", async () => {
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
    await assert.rejects(createApp(opts({ databaseUrl: banco.url })), /boot quebrado de proposito/);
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

test("revisão do M4, M4: em produção sem PULSO_STORAGE explícito o boot falha (com PULSO_STORAGE=local sobe)", async () => {
  const { createStorage } = await import("../server/storage/index.mjs");
  assert.throws(() => createStorage({ NODE_ENV: "production" }), /PULSO_STORAGE nao definido em producao/);
  assert.equal(createStorage({ NODE_ENV: "production", PULSO_STORAGE: "local", PULSO_STORAGE_DIR: tmpDir }).driver, "local");
  await comEnv({ NODE_ENV: "production", PULSO_STORAGE: undefined, PULSO_SECRET_KEY: "a".repeat(64) }, () =>
    assert.rejects(createApp({ databaseUrl: "postgres://ninguem:nada@127.0.0.1:1/nao_existe", silent: true, autoSeed: false }), /PULSO_STORAGE nao definido em producao/));
});
