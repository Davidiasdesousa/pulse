// Banco Postgres descartavel para testes: cria `pulso_test_<rand>` a partir de
// PULSO_TEST_DATABASE_URL (que aponta para um banco de manutencao, ex.: /postgres) e apaga
// no fim (WITH (FORCE): derruba conexoes que tenham ficado presas).
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import pg from "pg";

export const PG_TEST_URL = process.env.PULSO_TEST_DATABASE_URL || "";
/** Mensagem de quando a suite roda sem Postgres (o `npm test` aborta com ela). */
export const MSG_SEM_PG = [
  "PULSO_TEST_DATABASE_URL nao definida: os testes rodam em Postgres.",
  "  Suba o Postgres de dev:  docker compose -f docker-compose.dev.yml up -d",
  "  e rode:                  PULSO_TEST_DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/postgres npm test",
  "  (a URL aponta para um banco de manutencao; cada execucao cria e apaga bancos pulso_test_<rand>)",
].join("\n");
/**
 * Compatibilidade: `{ skip: PG_SKIP }` so pula se alguem rodar `node --test` direto sem a env
 * (o `npm test` ja abortou antes). Casos novos nao precisam dele.
 */
export const PG_SKIP = PG_TEST_URL ? false : "PULSO_TEST_DATABASE_URL nao definida (ver MSG_SEM_PG)";

/** Falha com a mensagem de como subir o Postgres se a env nao existe. */
function exigirPg(base) {
  if (!base) throw new Error(MSG_SEM_PG);
}

/** Troca o banco da URL e acrescenta parametros de conexao (ex.: options, application_name). */
export function urlCom(base, { banco, params = {} } = {}) {
  const u = new URL(base);
  if (banco) u.pathname = `/${banco}`;
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

async function noAdmin(base, sql) {
  // A suite roda os arquivos em paralelo contra o mesmo servidor: um pico de conexoes
  // ("too many clients", 53300) nao pode deixar banco de teste para tras. Tenta de novo.
  for (let tentativa = 1; ; tentativa += 1) {
    const c = new pg.Client({ connectionString: base });
    c.on("error", () => {});
    try {
      await c.connect();
      try {
        await c.query(sql);
        return;
      } finally {
        await c.end().catch(() => {});
      }
    } catch (e) {
      if (/** @type {any} */ (e)?.code !== "53300" || tentativa >= 20) throw e;
      await new Promise((r) => setTimeout(r, 250 * tentativa));
    }
  }
}

/**
 * @param {string} [base]
 * @returns {Promise<{nome: string, url: string, apagar: () => Promise<void>}>}
 */
export async function criarBancoDeTeste(base = PG_TEST_URL) {
  exigirPg(base);
  const nome = `pulso_test_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  await noAdmin(base, `CREATE DATABASE ${nome}`);
  return {
    nome,
    url: urlCom(base, { banco: nome }),
    apagar: () => noAdmin(base, `DROP DATABASE IF EXISTS ${nome} WITH (FORCE)`),
  };
}

/**
 * Banco de teste migrado: cria `pulso_test_<rand>`, roda as migracoes e devolve o Db.
 * `drop()` fecha o Db e apaga o banco (idempotente).
 *
 * @param {{base?: string, max?: number}} [opts]
 * @returns {Promise<{db: import("../../server/data/types.mjs").Db, url: string, nome: string, drop: () => Promise<void>}>}
 */
export async function criarDbDeTeste({ base = PG_TEST_URL, max = 4 } = {}) {
  const { createPgDb } = await import("../../server/data/pg.mjs");
  const { migrate } = await import("../../server/migrate.mjs");
  const banco = await criarBancoDeTeste(base);
  // Pool pequeno e de vida curta: varios arquivos de teste rodam ao mesmo tempo contra o mesmo
  // servidor (max_connections 100 por padrao). 4 conexoes ainda dao concorrencia de verdade
  // nas corridas; o timeout de conexao transforma um travamento por pool cheio em erro.
  const db = createPgDb(banco.url, { max, idleTimeoutMillis: 1000, connectionTimeoutMillis: 15_000 });
  let apagado = null;
  const drop = () => {
    apagado ??= (async () => {
      try { await db.close(); } catch {}
      await banco.apagar();
    })();
    return apagado;
  };
  try {
    await migrate(db);
  } catch (e) {
    await drop();
    throw e;
  }
  return { db, url: banco.url, nome: banco.nome, drop };
}

/** Roda `fn` com um banco de teste migrado e apaga o banco no fim (inclusive em falha). */
export async function withTestDb(fn) {
  const t = await criarDbDeTeste();
  try {
    return await fn(t.db, t);
  } finally {
    await t.drop();
  }
}

const criadosNoArquivo = [];

/**
 * Db para os testes que sobem o app: Postgres migrado num banco proprio. Os bancos criados aqui
 * sao apagados por `apagarDbsDeTeste()` (chame no `after`). Argumentos sao ignorados (chamadas
 * antigas passavam o caminho do arquivo SQLite).
 */
export async function dbDeTeste() {
  const t = await criarDbDeTeste();
  criadosNoArquivo.push(t);
  return process.env.PULSO_TEST_SERIALIZAR_TX === "1" ? serializarTx(t.db) : t.db;
}

/**
 * So para diagnostico (PULSO_TEST_SERIALIZAR_TX=1): uma tx de topo por vez, como a trava
 * global que o SQLite tinha. Um teste de corrida que falha no Postgres e passa assim falha so
 * pela falta de trava por recurso (D20). Um `db.tx` chamado dentro de uma tx passa direto
 * (vira savepoint no adaptador), sem esperar a fila.
 *
 * @param {import("../../server/data/types.mjs").Db} db
 */
export function serializarTx(db) {
  const dentro = new AsyncLocalStorage();
  let fila = Promise.resolve();
  return {
    ...db,
    tx(fn) {
      if (dentro.getStore()) return db.tx(fn);
      const vez = fila.then(() => dentro.run(true, () => db.tx(fn)));
      fila = vez.catch(() => {});
      return vez;
    },
  };
}

/** Apaga os bancos Postgres criados por `dbDeTeste` neste arquivo de teste. */
export async function apagarDbsDeTeste() {
  for (const t of criadosNoArquivo.splice(0)) {
    try { await t.drop(); } catch {}
  }
}
