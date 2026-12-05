import { AsyncLocalStorage } from "node:async_hooks";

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
 * Reentrancia: o callback da tx roda dentro de um AsyncLocalStorage. Chamadas ao
 * `db` EXTERNO feitas nesse contexto (ex.: helpers que recebem `db` e sao chamados
 * dentro da tx) entram na transacao, sem esperar. `db.tx` externo dentro de uma tx
 * rejeita ("tx aninhada"). Terminada a tx, o contexto e marcado como fechado e
 * continuacoes que o herdaram voltam ao caminho normal (com trava). O handle `tx`
 * e criado por transacao e rejeita ("tx ja encerrada") depois que ela termina.
 * Atencao: se o contexto assincrono se perder (ex.: fila/biblioteca de callbacks
 * criada antes da tx), uma chamada ao `db` externo de dentro da tx espera a trava
 * e trava (deadlock); nesse tipo de codigo use o handle `tx`.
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
  const als = new AsyncLocalStorage();
  const dentroDeTx = () => als.getStore()?.aberta === true;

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
    if (dentroDeTx()) return fn();
    const release = await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Handle por tx: qualquer operacao depois do fim da tx rejeita. */
  function criarHandle(ctx) {
    const vivo = () => {
      if (!ctx.aberta) throw new Error("tx ja encerrada");
    };
    return {
      dialect: "sqlite",
      async one(sql, params) { vivo(); return ops.one(sql, params); },
      async all(sql, params) { vivo(); return ops.all(sql, params); },
      async run(sql, params) { vivo(); return ops.run(sql, params); },
      async script(sql) { vivo(); return ops.script(sql); },
      async tx() {
        throw new Error("tx aninhada nao suportada");
      },
      async close() {},
    };
  }

  return {
    dialect: "sqlite",
    raw,
    one: (sql, params) => locked(() => ops.one(sql, params)),
    all: (sql, params) => locked(() => ops.all(sql, params)),
    run: (sql, params) => locked(() => ops.run(sql, params)),
    script: (sql) => locked(() => ops.script(sql)),
    tx: (fn) => {
      if (dentroDeTx()) return Promise.reject(new Error("tx aninhada nao suportada"));
      return locked(async () => {
        raw.exec("BEGIN IMMEDIATE");
        const ctx = { aberta: true };
        try {
          const resultado = await als.run(ctx, () => fn(criarHandle(ctx)));
          raw.exec("COMMIT");
          return resultado;
        } catch (err) {
          try { raw.exec("ROLLBACK"); } catch { /* ja desfeita */ }
          throw err;
        } finally {
          ctx.aberta = false;
        }
      });
    },
    async close() {
      await tail;
      raw.close();
    },
    // Repasse legado sincrono, temporario (removido na M1-T9).
    prepare: (...args) => raw.prepare(...args),
    exec: (...args) => raw.exec(...args),
  };
}
