import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** @typedef {import("./data/db.mjs").Db} Db */

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
const LOCK_KEY = 727001;

/**
 * Aplica as migracoes `*.sql` pendentes (ordem lexicografica) num Postgres.
 *
 * Tudo numa unica tx com `pg_advisory_xact_lock`: execucoes concorrentes se enfileiram no
 * lock e a segunda ve o registro da primeira (nada e aplicado duas vezes). O lock some no
 * COMMIT/ROLLBACK, entao nao ha unlock para esquecer. Um arquivo que falha desfaz a tx
 * inteira (nenhuma migracao desta chamada fica, nem o registro).
 *
 * @param {Db} db
 * @param {string} [dir]
 * @returns {Promise<{applied: string[]}>}
 */
export async function migrate(db, dir = MIGRATIONS_DIR) {
  if (db.dialect !== "postgres") {
    throw new Error("migrate: so funciona com Postgres (dialect 'postgres'); o SQLite cria o schema no boot");
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  return db.tx(async (tx) => {
    await tx.run("SELECT pg_advisory_xact_lock(?)", [LOCK_KEY]);
    await tx.script("CREATE TABLE IF NOT EXISTS schema_migrations(id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    const done = new Set((await tx.all("SELECT id FROM schema_migrations")).map((r) => r.id));
    /** @type {string[]} */
    const applied = [];
    for (const f of files) {
      const id = f.replace(/\.sql$/, "");
      if (done.has(id)) continue;
      try {
        await tx.script(fs.readFileSync(path.join(dir, f), "utf8"));
      } catch (e) {
        throw new Error(`migracao ${id} falhou: ${e instanceof Error ? e.message : e}`, { cause: e });
      }
      await tx.run("INSERT INTO schema_migrations(id, applied_at) VALUES (?, ?)", [id, new Date().toISOString()]);
      applied.push(id);
    }
    return { applied };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL nao definida");
    process.exit(1);
  }
  const { createPgDb } = await import("./data/pg.mjs");
  const db = createPgDb(url, { max: 2 });
  try {
    const { applied } = await migrate(db);
    console.log(applied.length ? `aplicadas: ${applied.join(", ")}` : "nada a aplicar");
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
