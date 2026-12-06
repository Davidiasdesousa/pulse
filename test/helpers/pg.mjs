// Banco Postgres descartavel para testes: cria `pulso_test_<rand>` a partir de
// PULSO_TEST_DATABASE_URL (que aponta para um banco de manutencao, ex.: /postgres) e apaga
// no fim (WITH (FORCE): derruba conexoes que tenham ficado presas).
import { randomBytes } from "node:crypto";
import pg from "pg";

export const PG_TEST_URL = process.env.PULSO_TEST_DATABASE_URL || "";
export const PG_SKIP = PG_TEST_URL ? false : "PULSO_TEST_DATABASE_URL nao definida: casos Postgres pulados";

/** Troca o banco da URL e acrescenta parametros de conexao (ex.: options, application_name). */
export function urlCom(base, { banco, params = {} } = {}) {
  const u = new URL(base);
  if (banco) u.pathname = `/${banco}`;
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

async function noAdmin(base, sql) {
  const c = new pg.Client({ connectionString: base });
  c.on("error", () => {});
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

/**
 * @param {string} [base]
 * @returns {Promise<{nome: string, url: string, apagar: () => Promise<void>}>}
 */
export async function criarBancoDeTeste(base = PG_TEST_URL) {
  const nome = `pulso_test_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  await noAdmin(base, `CREATE DATABASE ${nome}`);
  return {
    nome,
    url: urlCom(base, { banco: nome }),
    apagar: () => noAdmin(base, `DROP DATABASE IF EXISTS ${nome} WITH (FORCE)`),
  };
}
