/**
 * Interface assincrona unica de acesso ao banco principal.
 *
 * @typedef {Record<string, any>} Row
 * @typedef {Object} Db
 * @property {'sqlite'|'postgres'} dialect
 * @property {(sql: string, params?: any[]) => Promise<Row|undefined>} one
 * @property {(sql: string, params?: any[]) => Promise<Row[]>} all
 * @property {(sql: string, params?: any[]) => Promise<{changes: number}>} run
 * @property {(sql: string) => Promise<void>} script      // varios comandos, sem parametros
 * @property {<T>(fn: (tx: Db) => Promise<T>) => Promise<T>} tx  // tx aninhada lanca
 * @property {() => Promise<void>} close
 */

/**
 * Implementacao SQLite (node:sqlite, sincrono) da interface Db.
 *
 * Trava: como o node:sqlite tem uma unica conexao, uma tx aberta (BEGIN emitido,
 * aguardando o callback) faria consultas de outras requisicoes entrarem na
 * transacao e sofrerem o ROLLBACK. Por isso ha um mutex (fila de Promises):
 * one/all/run/script/tx chamados pelo `db` externo esperam a vez; o handle `tx`
 * entregue ao callback NAO espera (senao haveria deadlock) e executa direto.
 *
 * LIMITACAO TRANSITORIA: o repasse legado sincrono `prepare`/`exec` nao tem como
 * esperar a trava; um comando legado executado enquanto uma tx aguarda roda
 * DENTRO dessa transacao. Some quando a M1-T9 remover o repasse.
 *
 * @param {import("node:sqlite").DatabaseSync} raw
 * @returns {Db & { raw: import("node:sqlite").DatabaseSync, prepare: Function, exec: Function }}
 */
export function wrapSqlite(raw) {
  let tail = Promise.resolve();

  /** Entra na fila; devolve a funcao que libera a vez. */
  async function acquire() {
    const anterior = tail;
    let release;
    tail = new Promise((resolve) => { release = resolve; });
    await anterior;
    return release;
  }

  const ops = {
    dialect: /** @type {'sqlite'} */ ("sqlite"),
    async one(sql, params = []) {
      return raw.prepare(sql).get(...params);
    },
    async all(sql, params = []) {
      return raw.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      const result = raw.prepare(sql).run(...params);
      return { changes: Number(result.changes) };
    },
    async script(sql) {
      raw.exec(sql);
    },
  };

  /** Executa `fn` segurando a trava. */
  async function locked(fn) {
    const release = await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  const txHandle = {
    ...ops,
    async tx() {
      throw new Error("tx aninhada nao suportada");
    },
    async close() {},
  };

  return {
    dialect: "sqlite",
    raw,
    one: (sql, params) => locked(() => ops.one(sql, params)),
    all: (sql, params) => locked(() => ops.all(sql, params)),
    run: (sql, params) => locked(() => ops.run(sql, params)),
    script: (sql) => locked(() => ops.script(sql)),
    tx: (fn) =>
      locked(async () => {
        raw.exec("BEGIN IMMEDIATE");
        let resultado;
        try {
          resultado = await fn(txHandle);
        } catch (err) {
          try { raw.exec("ROLLBACK"); } catch { /* ja desfeita */ }
          throw err;
        }
        raw.exec("COMMIT");
        return resultado;
      }),
    async close() {
      await tail;
      raw.close();
    },
    // Repasse legado sincrono, temporario (removido na M1-T9).
    prepare: (...args) => raw.prepare(...args),
    exec: (...args) => raw.exec(...args),
  };
}
