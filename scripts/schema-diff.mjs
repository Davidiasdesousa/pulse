// Compara o schema que o SQLite tem depois do boot do app com o Postgres migrado (spec D4/D17).
// Uso: DATABASE_URL=postgres://... node scripts/schema-diff.mjs  (o banco ja deve estar migrado)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const IGNORAR = (t) => t.startsWith("sqlite_") || t === "schema_migrations" || t.startsWith("sus_");

/** Tipo do Postgres -> tipo do SQLite pelo mapa D4. */
function tipoPg(t) {
  if (["smallint", "integer", "bigint"].includes(t)) return "INTEGER";
  if (t === "double precision" || t === "real" || t === "numeric") return "REAL";
  if (t === "text" || t === "character varying") return "TEXT";
  return t.toUpperCase();
}

/** Estrutura {tabela: {colunas: {nome: {tipo, notnull}}, indices: {nome: {cols, unico}}}} do SQLite do app. */
async function estruturaSqlite() {
  const { createApp } = await import("../server/index.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-schema-diff-"));
  const antes = process.env.PULSO_SECRET_KEY_FILE;
  process.env.PULSO_SECRET_KEY_FILE = path.join(dir, ".secret.key");
  const { db } = await createApp({
    dbPath: path.join(dir, "app.sqlite"), autoSeed: false, silent: true,
    whatsappDir: dir, examesDir: path.join(dir, "exames"), midiaDir: path.join(dir, "midia"),
  });
  try {
    const out = {};
    const tabelas = await db.all("SELECT name FROM sqlite_master WHERE type = 'table'");
    for (const { name } of tabelas) {
      if (IGNORAR(name)) continue;
      const colunas = {};
      for (const c of await db.all(`PRAGMA table_info(${name})`)) {
        colunas[c.name] = { tipo: String(c.type).toUpperCase(), notnull: !!c.notnull || c.pk > 0 };
      }
      const indices = {};
      for (const ix of await db.all(`PRAGMA index_list(${name})`)) {
        if (ix.origin === "pk") continue;
        const cols = (await db.all(`PRAGMA index_info(${ix.name})`)).map((r) => r.name);
        const nome = ix.origin === "u" ? `unique(${cols.join(",")})` : ix.name;
        indices[nome] = { cols: cols.join(","), unico: !!ix.unique };
      }
      out[name] = { colunas, indices };
    }
    return out;
  } finally {
    await db.close();
    if (antes === undefined) delete process.env.PULSO_SECRET_KEY_FILE; else process.env.PULSO_SECRET_KEY_FILE = antes;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Mesma estrutura, lida do Postgres (schema public). */
async function estruturaPg(db) {
  const out = {};
  const tabelas = await db.all("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
  for (const { table_name: t } of tabelas) {
    if (IGNORAR(t)) continue;
    out[t] = { colunas: {}, indices: {} };
  }
  for (const c of await db.all("SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public'")) {
    if (!out[c.table_name]) continue;
    out[c.table_name].colunas[c.column_name] = { tipo: tipoPg(c.data_type), notnull: c.is_nullable === "NO" };
  }
  const pks = await db.all(
    `SELECT t.relname AS tabela, i.relname AS indice, ix.indisunique AS unico, ix.indisprimary AS pk,
            array_to_string(ARRAY(SELECT a.attname FROM unnest(ix.indkey) WITH ORDINALITY k(n, o)
                                  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.n ORDER BY k.o), ',') AS cols
       FROM pg_index ix JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public'`);
  for (const r of pks) {
    if (!out[r.tabela] || r.pk) continue;
    const auto = /_key$/.test(r.indice) && r.unico; // UNIQUE inline: no SQLite e sqlite_autoindex
    out[r.tabela].indices[auto ? `unique(${r.cols})` : r.indice] = { cols: r.cols, unico: !!r.unico };
  }
  return out;
}

/** @returns {string[]} lista de diferencas (vazia = iguais) */
export function comparar(sqlite, pg) {
  const dif = [];
  for (const t of Object.keys(sqlite)) if (!pg[t]) dif.push(`tabela ${t}: so no SQLite`);
  for (const t of Object.keys(pg)) if (!sqlite[t]) dif.push(`tabela ${t}: so no Postgres`);
  for (const t of Object.keys(sqlite)) {
    if (!pg[t]) continue;
    const a = sqlite[t], b = pg[t];
    for (const c of Object.keys(a.colunas)) {
      if (!b.colunas[c]) { dif.push(`${t}.${c}: so no SQLite`); continue; }
      if (a.colunas[c].tipo !== b.colunas[c].tipo) dif.push(`${t}.${c}: tipo SQLite ${a.colunas[c].tipo} x Postgres ${b.colunas[c].tipo}`);
      if (a.colunas[c].notnull !== b.colunas[c].notnull) dif.push(`${t}.${c}: NOT NULL SQLite ${a.colunas[c].notnull} x Postgres ${b.colunas[c].notnull}`);
    }
    for (const c of Object.keys(b.colunas)) if (!a.colunas[c]) dif.push(`${t}.${c}: so no Postgres`);
    for (const i of Object.keys(a.indices)) {
      if (!b.indices[i]) { dif.push(`indice ${t}.${i}: so no SQLite`); continue; }
      if (a.indices[i].cols !== b.indices[i].cols) dif.push(`indice ${t}.${i}: colunas SQLite (${a.indices[i].cols}) x Postgres (${b.indices[i].cols})`);
      if (a.indices[i].unico !== b.indices[i].unico) dif.push(`indice ${t}.${i}: unico SQLite ${a.indices[i].unico} x Postgres ${b.indices[i].unico}`);
    }
    for (const i of Object.keys(b.indices)) if (!a.indices[i]) dif.push(`indice ${t}.${i}: so no Postgres`);
  }
  return dif;
}

/**
 * @param {import("../server/data/db.mjs").Db} pgDb Postgres ja migrado
 * @returns {Promise<string[]>}
 */
export async function schemaDiff(pgDb) {
  return comparar(await estruturaSqlite(), await estruturaPg(pgDb));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("DATABASE_URL nao definida"); process.exit(1); }
  const { createPgDb } = await import("../server/data/pg.mjs");
  const db = createPgDb(url, { max: 2 });
  try {
    const dif = await schemaDiff(db);
    for (const d of dif) console.log(d);
    console.log(`${dif.length} diferenças`);
    process.exitCode = dif.length ? 1 : 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
  process.exit();
}
