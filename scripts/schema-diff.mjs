// Compara o schema que o SQLite tem depois do boot do app com o Postgres migrado (spec D4/D17).
// Uso: DATABASE_URL=postgres://... node scripts/schema-diff.mjs  (o banco ja deve estar migrado)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Colunas que a baseline declara BIGINT (o mapa D4 normaliza int4/int8 para INTEGER, entao
// isto garante que nao regridam para int4).
const BIGINT_ESPERADOS = [
  "ai_usage.input_tokens", "ai_usage.output_tokens", "ai_usage.cost_usd_micros",
  "webhook_logs.duration_ms", "anexos.size_bytes", "contracts.total_cents", "contracts.monthly_cap_cents",
];
// Diferencas esperadas enquanto o SQLite existir (M2-T7: remover junto com o SQLite):
// wa_messages.seq (migracao 20261206T0100) desempata a ordem das mensagens no Postgres; o
// SQLite usa o rowid e fica sem a coluna (ADD COLUMN nao cria autoincremento no SQLite).
export const DIFERENCAS_ESPERADAS = [
  "wa_messages.seq: so no Postgres",
  "indice wa_messages.idx_wa_messages_contact: so no SQLite",
  "indice wa_messages.idx_wa_messages_contact_seq: so no Postgres",
  // M6-T1: o SQLite nao aceita ADD COLUMN NOT NULL sem default; o app sempre grava a conta.
  "clinics.account_id: NOT NULL SQLite false x Postgres true",
  // M7-T1: o SQLite nao acrescenta FK a uma coluna que ja existe (accounts.plan_id e da M6).
  "FK accounts: plan_id -> plans.id ON DELETE NO ACTION so no Postgres",
];
const ON_DELETE_PG = { a: "NO ACTION", c: "CASCADE", n: "SET NULL", r: "RESTRICT", d: "SET DEFAULT" };

/** Default normalizado: sem parenteses externos, sem cast ::tipo, sem aspas; NULL vira null. */
function normDefault(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/^\((.*)\)$/, "$1").replace(/::[a-z ]+(\[\])?/g, "");
  if (/^NULL$/i.test(s)) return null;
  if (/^'.*'$/s.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  return /^-?\d+(\.\d+)?$/.test(s) ? String(Number(s)) : s;
}

/** Predicado de indice parcial normalizado (sem parenteses, espacos e caixa). */
function normPredicado(v) {
  return v == null ? null : String(v).replace(/[()\s]+/g, " ").trim().toLowerCase();
}

const IGNORAR = (t) => t.startsWith("sqlite_") || t === "schema_migrations" || t.startsWith("sus_");

/** Tipo do Postgres -> tipo do SQLite pelo mapa D4. */
function tipoPg(t) {
  if (["smallint", "integer", "bigint"].includes(t)) return "INTEGER";
  if (t === "double precision" || t === "real") return "REAL";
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
        colunas[c.name] = { tipo: String(c.type).toUpperCase(), notnull: !!c.notnull || c.pk > 0, def: normDefault(c.dflt_value) };
      }
      const indices = {};
      for (const ix of await db.all(`PRAGMA index_list(${name})`)) {
        if (ix.origin === "pk") continue;
        const cols = (await db.all(`PRAGMA index_info(${ix.name})`)).map((r) => r.name);
        const nome = ix.origin === "u" ? `unique(${cols.join(",")})` : ix.name;
        let pred = null;
        if (ix.partial) {
          const sql = (await db.one("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", [ix.name]))?.sql ?? "";
          pred = normPredicado(sql.replace(/^[\s\S]*?\bWHERE\b/i, ""));
        }
        indices[nome] = { cols: cols.join(","), unico: !!ix.unique, pred };
      }
      const fks = (await db.all(`PRAGMA foreign_key_list(${name})`))
        .map((f) => `${f.from} -> ${f.table}.${f.to} ON DELETE ${f.on_delete}`).sort();
      out[name] = { colunas, indices, fks };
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
    out[t] = { colunas: {}, indices: {}, fks: [] };
  }
  for (const c of await db.all("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public'")) {
    if (!out[c.table_name]) continue;
    out[c.table_name].colunas[c.column_name] = { tipo: tipoPg(c.data_type), notnull: c.is_nullable === "NO", def: normDefault(c.column_default) };
    if (BIGINT_ESPERADOS.includes(`${c.table_name}.${c.column_name}`) && c.data_type !== "bigint") {
      out[c.table_name].colunas[c.column_name].erroBigint = c.data_type;
    }
  }
  const pks = await db.all(
    `SELECT t.relname AS tabela, i.relname AS indice, ix.indisunique AS unico, ix.indisprimary AS pk, pg_get_expr(ix.indpred, ix.indrelid) AS pred,
            EXISTS (SELECT 1 FROM pg_constraint k WHERE k.contype = 'u' AND k.conindid = ix.indexrelid) AS por_constraint,
            array_to_string(ARRAY(SELECT a.attname FROM unnest(ix.indkey) WITH ORDINALITY k(n, o)
                                  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.n ORDER BY k.o), ',') AS cols
       FROM pg_index ix JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public'`);
  for (const r of pks) {
    if (!out[r.tabela] || r.pk) continue;
    // UNIQUE inline (contype 'u'): no SQLite e sqlite_autoindex
    out[r.tabela].indices[r.por_constraint ? `unique(${r.cols})` : r.indice] =
      { cols: r.cols, unico: !!r.unico, pred: normPredicado(r.pred) };
  }
  const fks = await db.all(
    `SELECT cl.relname AS tabela, a.attname AS col, cl2.relname AS rt, a2.attname AS rc, c.confdeltype AS d
       FROM pg_constraint c JOIN pg_class cl ON cl.oid = c.conrelid JOIN pg_class cl2 ON cl2.oid = c.confrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       JOIN pg_attribute a2 ON a2.attrelid = c.confrelid AND a2.attnum = c.confkey[1]
      WHERE c.contype = 'f' AND n.nspname = 'public'`);
  for (const f of fks) {
    if (out[f.tabela]) out[f.tabela].fks.push(`${f.col} -> ${f.rt}.${f.rc} ON DELETE ${ON_DELETE_PG[f.d]}`);
  }
  for (const t of Object.keys(out)) out[t].fks.sort();
  return out;
}

/** @returns {string[]} lista de diferencas, sem as esperadas (vazia = iguais) */
export function comparar(sqlite, pg) {
  return compararTudo(sqlite, pg).filter((d) => !DIFERENCAS_ESPERADAS.includes(d));
}

/** @returns {string[]} todas as diferencas, inclusive as esperadas */
function compararTudo(sqlite, pg) {
  const dif = [];
  for (const t of Object.keys(sqlite)) if (!pg[t]) dif.push(`tabela ${t}: so no SQLite`);
  for (const t of Object.keys(pg)) if (!sqlite[t]) dif.push(`tabela ${t}: so no Postgres`);
  for (const t of Object.keys(sqlite)) {
    if (!pg[t]) continue;
    const a = sqlite[t], b = pg[t];
    for (const c of Object.keys(a.colunas)) {
      if (!b.colunas[c]) { dif.push(`${t}.${c}: so no SQLite`); continue; }
      if (a.colunas[c].tipo !== b.colunas[c].tipo) dif.push(`${t}.${c}: tipo SQLite ${a.colunas[c].tipo} x Postgres ${b.colunas[c].tipo}`);
      if (a.colunas[c].def !== b.colunas[c].def) dif.push(`${t}.${c}: default SQLite ${JSON.stringify(a.colunas[c].def)} x Postgres ${JSON.stringify(b.colunas[c].def)}`);
      if (b.colunas[c].erroBigint) dif.push(`${t}.${c}: esperado bigint no Postgres, achou ${b.colunas[c].erroBigint}`);
      if (a.colunas[c].notnull !== b.colunas[c].notnull) dif.push(`${t}.${c}: NOT NULL SQLite ${a.colunas[c].notnull} x Postgres ${b.colunas[c].notnull}`);
    }
    for (const c of Object.keys(b.colunas)) if (!a.colunas[c]) dif.push(`${t}.${c}: so no Postgres`);
    for (const i of Object.keys(a.indices)) {
      if (!b.indices[i]) { dif.push(`indice ${t}.${i}: so no SQLite`); continue; }
      if (a.indices[i].cols !== b.indices[i].cols) dif.push(`indice ${t}.${i}: colunas SQLite (${a.indices[i].cols}) x Postgres (${b.indices[i].cols})`);
      if (a.indices[i].pred !== b.indices[i].pred) dif.push(`indice ${t}.${i}: predicado SQLite ${JSON.stringify(a.indices[i].pred)} x Postgres ${JSON.stringify(b.indices[i].pred)}`);
      if (a.indices[i].unico !== b.indices[i].unico) dif.push(`indice ${t}.${i}: unico SQLite ${a.indices[i].unico} x Postgres ${b.indices[i].unico}`);
    }
    for (const f of a.fks) if (!b.fks.includes(f)) dif.push(`FK ${t}: ${f} so no SQLite`);
    for (const f of b.fks) if (!a.fks.includes(f)) dif.push(`FK ${t}: ${f} so no Postgres`);
    for (const i of Object.keys(b.indices)) if (!a.indices[i]) dif.push(`indice ${t}.${i}: so no Postgres`);
  }
  return dif;
}

/**
 * @param {import("../server/data/db.mjs").Db} pgDb Postgres ja migrado
 * @param {{todas?: boolean}} [opts] `todas`: inclui as DIFERENCAS_ESPERADAS
 * @returns {Promise<string[]>}
 */
export async function schemaDiff(pgDb, { todas = false } = {}) {
  const [a, b] = [await estruturaSqlite(), await estruturaPg(pgDb)];
  return todas ? compararTudo(a, b) : comparar(a, b);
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
    console.log(`(esperadas, ignoradas: ${DIFERENCAS_ESPERADAS.join("; ")})`);
    process.exitCode = dif.length ? 1 : 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
  process.exit();
}
