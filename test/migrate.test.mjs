import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPgDb } from "../server/data/pg.mjs";
import { wrapSqlite } from "../server/data/db.mjs";
import { MIGRATIONS_DIR, migrate } from "../server/migrate.mjs";
import { DIFERENCAS_ESPERADAS, schemaDiff } from "../scripts/schema-diff.mjs";
import { criarBancoDeTeste, PG_SKIP } from "./helpers/pg.mjs";

const opts = PG_SKIP ? { skip: PG_SKIP } : {};
/** Todas as migracoes do app, em ordem (baseline e as seguintes). */
const TODAS = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort().map((f) => f.replace(/\.sql$/, ""));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-migrate-"));
const bancos = [];
const dbs = [];
async function novoBanco() {
  const b = await criarBancoDeTeste();
  bancos.push(b);
  const db = createPgDb(b.url, { max: 4 });
  dbs.push(db);
  return db;
}
after(async () => {
  for (const d of dbs) await d.close().catch(() => {});
  for (const b of bancos) await b.apagar().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("migrate recusa SQLite", async () => {
  const { default: Database } = await import("node:sqlite").then((m) => ({ default: m.DatabaseSync }));
  const db = wrapSqlite(new Database(":memory:"));
  await assert.rejects(() => migrate(db), /so funciona com Postgres/);
  await db.close();
});

test("baseline aplica uma vez e a segunda execucao nao faz nada", opts, async () => {
  const db = await novoBanco();
  const r1 = await migrate(db);
  assert.equal(r1.applied[0], "20261206T0000_baseline");
  assert.deepEqual(r1.applied, TODAS);
  const r2 = await migrate(db);
  assert.deepEqual(r2.applied, []);
  const reg = await db.all("SELECT id FROM schema_migrations");
  assert.equal(reg.length, TODAS.length);
  assert.ok((await db.one("SELECT COUNT(*) AS n FROM clinics")).n === 0);
});

test("duas migrate concorrentes aplicam a baseline uma so vez", opts, async () => {
  const db = await novoBanco();
  const rs = await Promise.all([migrate(db), migrate(db), migrate(db)]);
  const total = rs.flatMap((r) => r.applied);
  assert.deepEqual(total, TODAS);
  assert.equal((await db.all("SELECT id FROM schema_migrations")).length, TODAS.length);
});

test("SQL invalido nao deixa registro nem tabela parcial", opts, async () => {
  const db = await novoBanco();
  const dir = fs.mkdtempSync(path.join(tmp, "m-"));
  fs.writeFileSync(path.join(dir, "20260101T0000_ok.sql"), "CREATE TABLE a (id TEXT PRIMARY KEY);");
  fs.writeFileSync(path.join(dir, "20260101T0001_ruim.sql"), "CREATE TABLE b (id TEXT PRIMARY KEY); CREATE TABLE c (x NAOEXISTE);");
  await assert.rejects(() => migrate(db, dir), /20260101T0001_ruim falhou/);
  const t = await db.all("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
  assert.deepEqual(t.map((r) => r.table_name), [], "nem a anterior nem a parcial ficam (tx unica)");
  fs.rmSync(path.join(dir, "20260101T0001_ruim.sql"));
  assert.deepEqual((await migrate(db, dir)).applied, ["20260101T0000_ok"]);
});

test("schema-diff: Postgres migrado igual ao SQLite do app (0 diferencas)", opts, async () => {
  const db = await novoBanco();
  await migrate(db);
  assert.deepEqual(await schemaDiff(db), []);
  // As diferencas esperadas (wa_messages.seq so no Postgres) existem de fato: a lista nao
  // esconde nada alem delas.
  assert.deepEqual((await schemaDiff(db, { todas: true })).sort(), [...DIFERENCAS_ESPERADAS].sort());
});

test("schema-diff detecta divergencia", opts, async () => {
  const db = await novoBanco();
  await migrate(db);
  await db.script("ALTER TABLE clinics DROP COLUMN logo_url; DROP INDEX idx_wa_messages_waid; ALTER TABLE patients ADD COLUMN extra TEXT");
  const d = await schemaDiff(db);
  assert.ok(d.some((x) => x.includes("clinics.logo_url")));
  assert.ok(d.some((x) => x.includes("idx_wa_messages_waid")));
  assert.ok(d.some((x) => x.includes("patients.extra")));
});

test("migrate rejeita nome de arquivo fora do padrao", opts, async () => {
  const db = await novoBanco();
  const dir = fs.mkdtempSync(path.join(tmp, "n-"));
  fs.writeFileSync(path.join(dir, "001_ok.sql"), "SELECT 1;");
  await assert.rejects(() => migrate(db, dir), /nome invalido/);
});

async function comDivergencia(sql, trecho) {
  const db = await novoBanco();
  await migrate(db);
  await db.script(sql);
  const d = await schemaDiff(db);
  assert.ok(d.some((x) => x.includes(trecho)), `esperava diferenca com "${trecho}", veio: ${JSON.stringify(d)}`);
}

test("schema-diff acusa default removido", opts, () =>
  comDivergencia("ALTER TABLE clinics ALTER COLUMN palette DROP DEFAULT", "clinics.palette: default"));
test("schema-diff acusa FK removida", opts, () =>
  comDivergencia("ALTER TABLE professionals DROP CONSTRAINT professionals_clinic_id_fkey", "FK professionals"));
test("schema-diff acusa ON DELETE diferente", opts, () =>
  comDivergencia("ALTER TABLE professionals DROP CONSTRAINT professionals_clinic_id_fkey; ALTER TABLE professionals ADD FOREIGN KEY (clinic_id) REFERENCES clinics(id)", "FK professionals"));
test("schema-diff acusa indice parcial sem WHERE", opts, () =>
  comDivergencia("DROP INDEX idx_wa_messages_waid; CREATE UNIQUE INDEX idx_wa_messages_waid ON wa_messages(clinic_id, wa_id)", "predicado"));
test("schema-diff acusa coluna bigint que virou integer", opts, () =>
  comDivergencia("ALTER TABLE ai_usage ALTER COLUMN input_tokens TYPE INTEGER", "esperado bigint"));
