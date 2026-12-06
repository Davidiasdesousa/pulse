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
 * @property {<T>(fn: (tx: Db) => Promise<T>) => Promise<T>} tx  // tx aninhada = SAVEPOINT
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
 * dentro da tx) entram na transacao, sem esperar. Terminada a tx, o contexto e marcado como
 * fechado e
 * continuacoes que o herdaram voltam ao caminho normal (com trava). O handle `tx`
 * e criado por transacao e rejeita ("tx ja encerrada") depois que ela termina.
 *
 * Tx aninhada = SAVEPOINT: `tx.tx(fn)` (handle) ou `db.tx(fn)` (externo, dentro de uma
 * tx aberta) abrem `SAVEPOINT sp_n`. fn resolve -> RELEASE; fn lanca -> ROLLBACK TO +
 * RELEASE e relanca (a tx pai segue utilizavel). fn recebe um handle proprio, valido
 * so enquanto o savepoint esta aberto (depois: "tx ja encerrada"). Regras:
 * - Viva: um contexto so esta vivo se ele E TODOS os ancestrais estao abertos. Quando a
 *   tx de topo termina, descendentes ainda em andamento (filhos nao aguardados) sao
 *   cancelados: suas operacoes posteriores rejeitam "tx ja encerrada" e nenhum SQL e
 *   emitido por eles. A tx de topo NAO espera esses filhos.
 * - Store do ALS: `db` externo e savepoints usam o store resolvido para o ancestral
 *   vivo mais proximo (um store encerrado cai no pai vivo; sem nenhum vivo, caminho
 *   normal com trava global). Num `handle.tx(...)`, o store so vale se estiver vivo e
 *   descender do handle chamado; senao o savepoint aninha sob o ctx do handle.
 * - Pilha: savepoints sao uma pilha, entao irmaos concorrentes no mesmo pai sao
 *   serializados (FIFO por pai). O savepoint segura a fila do pai ate terminar; assim,
 *   operacoes diretas do pai (handle ou `db` externo cujo contexto resolve para o pai)
 *   esperam o filho acabar (senao o ROLLBACK TO do filho desfaria escritas do pai).
 *   Operacoes feitas de dentro do filho ou de seus descendentes (inclusive pelo handle
 *   de um ancestral) resolvem para o contexto mais interno e rodam direto. So ha fila
 *   quando ha um filho ativo ou operacao ja na fila; sem isso a operacao comeca na hora
 *   (uma operacao sem await no fim do callback ainda entra antes do COMMIT).
 * - Cancelamento: se o pai termina (COMMIT/RELEASE) com um filho ainda ativo (nunca
 *   aguardado), o filho e desfeito (ROLLBACK TO + RELEASE do savepoint dele, junto com
 *   os descendentes) e suas operacoes posteriores rejeitam "tx ja encerrada". Uma chamada
 *   ao `db` externo de continuacao de filho cancelado, sem tx viva, segue o caminho normal
 *   (autocommit com trava), embora a promessa do filho rejeite "tx ja encerrada"; se
 *   ainda houver um ancestral vivo (ex.: neto cancelado com o topo vivo), ela grava nele.
 * - Falha em SQL de savepoint (ROLLBACK TO/RELEASE, inclusive ao cancelar um filho) marca a
 *   tx de topo como falha: o COMMIT vira ROLLBACK e a tx rejeita (com `cause`).
 * - Deadlock conhecido (consequencia da fila do pai): dentro de um savepoint, nao aguarde
 *   uma promessa cuja operacao no banco e emitida no contexto do pai (ou de um irmao ja
 *   terminado) DEPOIS que o savepoint abriu; ela espera o filho acabar e o filho espera
 *   por ela. Emita antes de abrir o filho ou de dentro dele. Exemplo que trava:
 *     const p = espera(5).then(() => tx.one(sql));
 *     await tx.tx(async () => { await p; });   // trava
 *   Correto: `const r = await tx.one(sql); await tx.tx(...)`.
 * Vale igual no adaptador Postgres (`createPgDb`, um client por tx; la, alem disso, qualquer
 * erro de SQL aborta a tx, ver o JSDoc dele).
 *
 * Atencao: se o contexto assincrono se perder (ex.: fila/biblioteca de callbacks
 * criada antes da tx), uma chamada ao `db` externo de dentro da tx espera a trava
 * e trava (deadlock); nesse tipo de codigo use o handle `tx`.
 *
 * Sem repasse sincrono: o objeto devolvido NAO expoe `prepare`/`exec`. O `raw` (DatabaseSync)
 * fica exposto so para o DDL de boot (`ensure*`, ate o M2 trocar por migracoes); ele nao pega
 * a trava, entao nunca deve ser usado por requisicao nem enquanto uma tx estiver aberta.
 *
 * @param {import("node:sqlite").DatabaseSync} raw
 * @returns {Db & { raw: import("node:sqlite").DatabaseSync }}
 */
export function wrapSqlite(raw) {
  let tail = Promise.resolve();
  const als = new AsyncLocalStorage();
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

  /** Vivo = o contexto e todos os ancestrais abertos. */
  const viva = (c) => {
    for (let x = c; x; x = x.pai) if (!x.aberta) return false;
    return true;
  };
  /** Ancestral vivo mais proximo (inclusive o proprio), ou null. */
  const efetivo = (c) => {
    for (let x = c; x; x = x.pai) if (viva(x)) return x;
    return null;
  };
  const descendeDe = (ctx, ancestral) => {
    for (let c = ctx; c; c = c.pai) if (c === ancestral) return true;
    return false;
  };

  let spSeq = 0;

  /** Fila FIFO por contexto (irmaos concorrentes e operacoes do pai). */
  async function acquireCtx(ctx) {
    const anterior = ctx.tail;
    let liberar;
    ctx.tail = new Promise((resolve) => { liberar = resolve; });
    ctx.n += 1; // titulares + esperando
    await anterior;
    return () => { ctx.n -= 1; liberar(); };
  }

  /** Executa `fn` no contexto `ctx`, esperando seus filhos ativos (so se houver). */
  async function noCtx(ctx, fn) {
    if (!viva(ctx)) throw new Error("tx ja encerrada");
    if (ctx.n === 0) return fn(); // sem filho ativo nem fila: comeca na hora
    const release = await acquireCtx(ctx);
    try {
      if (!viva(ctx)) throw new Error("tx ja encerrada");
      return await fn();
    } finally {
      release();
    }
  }

  /** Executa `fn` pelo `db` externo: dentro de tx viva (store) ou segurando a trava. */
  async function locked(fn) {
    const ctx = efetivo(als.getStore());
    if (ctx) return noCtx(ctx, fn);
    const release = await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Comando de controle de savepoint; falha marca a tx de topo (o COMMIT vira ROLLBACK). */
  function spSql(ctx, sql) {
    try {
      raw.exec(sql);
    } catch (err) {
      if (!ctx.topo.falha) ctx.topo.falha = err;
      throw err;
    }
  }

  /** Pai terminando com filho ainda ativo (nunca aguardado): desfaz o filho e descendentes. */
  function cancelarFilho(ctx) {
    const f = ctx.filho;
    if (!f) return;
    ctx.filho = null;
    f.aberta = false;
    spSql(f, `ROLLBACK TO SAVEPOINT ${f.nome}`);
    spSql(f, `RELEASE SAVEPOINT ${f.nome}`);
  }

  /** Abre um SAVEPOINT sob o contexto vivo mais interno (ver comentario do wrapper). */
  async function savepoint(base, fn) {
    if (!viva(base)) throw new Error("tx ja encerrada");
    const store = efetivo(als.getStore());
    const pai = store && descendeDe(store, base) ? store : base;
    const release = await acquireCtx(pai);
    try {
      if (!viva(pai)) throw new Error("tx ja encerrada");
      const nome = `sp_${++spSeq}`;
      raw.exec(`SAVEPOINT ${nome}`);
      const ctx = { aberta: true, pai, topo: pai.topo, tail: Promise.resolve(), n: 0, filho: null, nome };
      pai.filho = ctx;
      try {
        let resultado;
        try {
          resultado = await als.run(ctx, () => fn(criarHandle(ctx)));
        } catch (err) {
          // Pai encerrado: a tx de topo ja desfez/confirmou tudo, nao ha SQL a emitir.
          if (!ctx.aberta) {
            // cancelado pelo pai (ja desfeito)
          } else if (viva(pai)) {
            try {
              spSql(ctx, `ROLLBACK TO SAVEPOINT ${nome}`);
              spSql(ctx, `RELEASE SAVEPOINT ${nome}`);
            } catch (rbErr) {
              throw new Error("falha ao desfazer o savepoint", { cause: rbErr });
            }
          }
          if (!viva(pai)) throw new Error("tx ja encerrada", { cause: err });
          throw err;
        }
        if (!ctx.aberta || !viva(pai)) throw new Error("tx ja encerrada");
        cancelarFilho(ctx);
        spSql(ctx, `RELEASE SAVEPOINT ${nome}`);
        return resultado;
      } finally {
        ctx.aberta = false;
        if (pai.filho === ctx) pai.filho = null;
      }
    } finally {
      release();
    }
  }

  /** Handle por tx: qualquer operacao depois do fim da tx (ou de um ancestral) rejeita. */
  function criarHandle(ctx) {
    const exec = (fn) => {
      if (!viva(ctx)) return Promise.reject(new Error("tx ja encerrada"));
      const store = efetivo(als.getStore());
      return noCtx(store && descendeDe(store, ctx) ? store : ctx, fn);
    };
    return {
      dialect: "sqlite",
      one: (sql, params) => exec(() => ops.one(sql, params)),
      all: (sql, params) => exec(() => ops.all(sql, params)),
      run: (sql, params) => exec(() => ops.run(sql, params)),
      script: (sql) => exec(() => ops.script(sql)),
      tx: (fn) => savepoint(ctx, fn),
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
      const ctxAtual = efetivo(als.getStore());
      if (ctxAtual) return savepoint(ctxAtual, fn);
      return locked(async () => {
        raw.exec("BEGIN IMMEDIATE");
        const ctx = { aberta: true, pai: null, topo: null, tail: Promise.resolve(), n: 0, filho: null, falha: null };
        ctx.topo = ctx;
        try {
          const resultado = await als.run(ctx, () => fn(criarHandle(ctx)));
          if (ctx.falha) throw new Error("tx desfeita: falha em SQL de savepoint", { cause: ctx.falha });
          cancelarFilho(ctx);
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
  };
}
