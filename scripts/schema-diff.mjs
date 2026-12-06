// Confere que o schema de um Postgres migrado e o esperado (spec D4/D17): compara a estrutura
// (colunas, tipos, NOT NULL, defaults, indices, FKs) com o retrato `schema-esperado.json`.
// Uso:
//   DATABASE_URL=postgres://... node scripts/schema-diff.mjs           (banco ja migrado)
//   DATABASE_URL=postgres://... node scripts/schema-diff.mjs --gravar  (regrava o retrato)
// Migracao nova muda o schema de proposito: rode `npm run migrate`, depois `--gravar`, e
// commite o JSON junto com a migracao (a diferenca aparece no diff do PR).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RETRATO = path.join(path.dirname(fileURLToPath(import.meta.url)), "schema-esperado.json");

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

const IGNORAR = (t) => t === "schema_migrations";

/** Objeto com as chaves em ordem (o JSON gravado fica estavel). */
const ordenado = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));

/**
 * Estrutura {tabela: {colunas: {nome: {tipo, notnull, def}}, indices: {nome: {cols, unico, pred}}, fks: []}}
 * do schema public de um Postgres.
 * @param {import("../server/data/types.mjs").Db} db
 */
export async function estruturaPg(db) {
  const out = {};
  const tabelas = await db.all("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
  for (const { table_name: t } of tabelas) {
    if (IGNORAR(t)) continue;
    out[t] = { colunas: {}, indices: {}, fks: [] };
  }
  for (const c of await db.all("SELECT table_name, column_name, data_type, is_nullable, column_default, is_identity FROM information_schema.columns WHERE table_schema = 'public'")) {
    if (!out[c.table_name]) continue;
    out[c.table_name].colunas[c.column_name] = {
      tipo: c.data_type,
      notnull: c.is_nullable === "NO",
      def: c.is_identity === "YES" ? "identity" : normDefault(c.column_default),
    };
  }
  const indices = await db.all(
    `SELECT t.relname AS tabela, i.relname AS indice, ix.indisunique AS unico, ix.indisprimary AS pk, pg_get_expr(ix.indpred, ix.indrelid) AS pred,
            array_to_string(ARRAY(SELECT a.attname FROM unnest(ix.indkey) WITH ORDINALITY k(n, o)
                                  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.n ORDER BY k.o), ',') AS cols
       FROM pg_index ix JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public'`);
  for (const r of indices) {
    if (!out[r.tabela]) continue;
    out[r.tabela].indices[r.pk ? "(pk)" : r.indice] = { cols: r.cols, unico: !!r.unico, pred: normPredicado(r.pred) };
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
  for (const t of Object.keys(out)) {
    out[t] = { colunas: ordenado(out[t].colunas), indices: ordenado(out[t].indices), fks: out[t].fks.sort() };
  }
  return ordenado(out);
}

/**
 * @param {Record<string, any>} esperado retrato
 * @param {Record<string, any>} atual estrutura do banco
 * @returns {string[]} diferencas (vazia = iguais)
 */
export function comparar(esperado, atual) {
  const dif = [];
  for (const t of Object.keys(esperado)) if (!atual[t]) dif.push(`tabela ${t}: falta no banco`);
  for (const t of Object.keys(atual)) if (!esperado[t]) dif.push(`tabela ${t}: nao esta no retrato`);
  for (const t of Object.keys(esperado)) {
    if (!atual[t]) continue;
    const a = esperado[t], b = atual[t];
    for (const c of Object.keys(a.colunas)) {
      if (!b.colunas[c]) { dif.push(`${t}.${c}: falta no banco`); continue; }
      if (a.colunas[c].tipo !== b.colunas[c].tipo) dif.push(`${t}.${c}: tipo esperado ${a.colunas[c].tipo} x banco ${b.colunas[c].tipo}`);
      if (a.colunas[c].def !== b.colunas[c].def) dif.push(`${t}.${c}: default esperado ${JSON.stringify(a.colunas[c].def)} x banco ${JSON.stringify(b.colunas[c].def)}`);
      if (a.colunas[c].notnull !== b.colunas[c].notnull) dif.push(`${t}.${c}: NOT NULL esperado ${a.colunas[c].notnull} x banco ${b.colunas[c].notnull}`);
    }
    for (const c of Object.keys(b.colunas)) if (!a.colunas[c]) dif.push(`${t}.${c}: nao esta no retrato`);
    for (const i of Object.keys(a.indices)) {
      if (!b.indices[i]) { dif.push(`indice ${t}.${i}: falta no banco`); continue; }
      if (a.indices[i].cols !== b.indices[i].cols) dif.push(`indice ${t}.${i}: colunas esperadas (${a.indices[i].cols}) x banco (${b.indices[i].cols})`);
      if (a.indices[i].pred !== b.indices[i].pred) dif.push(`indice ${t}.${i}: predicado esperado ${JSON.stringify(a.indices[i].pred)} x banco ${JSON.stringify(b.indices[i].pred)}`);
      if (a.indices[i].unico !== b.indices[i].unico) dif.push(`indice ${t}.${i}: unico esperado ${a.indices[i].unico} x banco ${b.indices[i].unico}`);
    }
    for (const i of Object.keys(b.indices)) if (!a.indices[i]) dif.push(`indice ${t}.${i}: nao esta no retrato`);
    for (const f of a.fks) if (!b.fks.includes(f)) dif.push(`FK ${t}: ${f} falta no banco`);
    for (const f of b.fks) if (!a.fks.includes(f)) dif.push(`FK ${t}: ${f} nao esta no retrato`);
  }
  return dif;
}

/** JSON do retrato com uma coluna, indice ou FK por linha (diff de PR legivel). */
export function formatarRetrato(estrutura) {
  const j = JSON.stringify;
  const objeto = (nome, o) => {
    const ks = Object.keys(o);
    return [`    ${j(nome)}: {`, ...ks.map((k, i) => `      ${j(k)}: ${j(o[k])}${i < ks.length - 1 ? "," : ""}`), "    },"];
  };
  const ts = Object.keys(estrutura);
  const linhas = ["{"];
  ts.forEach((t, i) => {
    const { colunas, indices, fks } = estrutura[t];
    linhas.push(`  ${j(t)}: {`, ...objeto("colunas", colunas), ...objeto("indices", indices));
    linhas.push(`    "fks": [`, ...fks.map((f, k) => `      ${j(f)}${k < fks.length - 1 ? "," : ""}`), "    ]");
    linhas.push(`  }${i < ts.length - 1 ? "," : ""}`);
  });
  linhas.push("}");
  return linhas.join("\n") + "\n";
}

/** Retrato gravado em `schema-esperado.json`. */
export function lerRetrato(arquivo = RETRATO) {
  return JSON.parse(fs.readFileSync(arquivo, "utf8"));
}

/**
 * Diferencas entre o banco (ja migrado) e o retrato.
 * @param {import("../server/data/types.mjs").Db} db
 * @returns {Promise<string[]>}
 */
export async function schemaDiff(db, arquivo = RETRATO) {
  return comparar(lerRetrato(arquivo), await estruturaPg(db));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("DATABASE_URL nao definida"); process.exit(1); }
  const { createPgDb } = await import("../server/data/pg.mjs");
  const db = createPgDb(url, { max: 2 });
  try {
    if (process.argv.includes("--gravar")) {
      fs.writeFileSync(RETRATO, formatarRetrato(await estruturaPg(db)));
      console.log(`retrato gravado em ${path.relative(process.cwd(), RETRATO)}`);
    } else {
      const dif = await schemaDiff(db);
      for (const d of dif) console.log(d);
      console.log(`${dif.length} diferenças`);
      process.exitCode = dif.length ? 1 : 0;
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
  process.exit();
}
