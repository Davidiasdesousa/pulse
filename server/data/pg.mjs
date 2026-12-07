import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";

/** @typedef {import("./types.mjs").Db} Db */

/**
 * Traduz os placeholders posicionais `?` da interface Db para `$1..$n` do Postgres.
 * Ignora `?` dentro de aspas simples (inclusive `''` escapado), aspas duplas
 * (identificadores), comentarios `--` (ate o fim da linha) e `/* *\/` (aninhados, como no
 * Postgres). Nao trata dollar-quoting (`$$...$$`), strings `E'...'` com `\'` nem os
 * operadores jsonb `?`/`?|`/`?&`: o codigo do app nao usa nenhum deles.
 *
 * @param {string} sql
 * @returns {string}
 */
export function translatePlaceholders(sql) {
  let out = "";
  let n = 0;
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const c = sql[i];
    if (c === "'" || c === '"') {
      // Literal/identificador: vai ate a aspa de fechamento; aspa dobrada e escape.
      let j = i + 1;
      while (j < len) {
        if (sql[j] === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === "-" && sql[i + 1] === "-") {
      const fim = sql.indexOf("\n", i);
      const j = fim === -1 ? len : fim;
      out += sql.slice(i, j);
      i = j;
    } else if (c === "/" && sql[i + 1] === "*") {
      let j = i + 2;
      let nivel = 1;
      while (j < len && nivel > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") { nivel += 1; j += 2; }
        else if (sql[j] === "*" && sql[j + 1] === "/") { nivel -= 1; j += 2; }
        else j += 1;
      }
      out += sql.slice(i, j);
      i = j;
    } else if (c === "?") {
      n += 1;
      out += `$${n}`;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

// O app usa um conjunto pequeno de SQL repetido: guarda as traducoes (limite simples).
const cacheTraducao = new Map();
function traduzir(sql) {
  let t = cacheTraducao.get(sql);
  if (t === undefined) {
    t = translatePlaceholders(sql);
    if (cacheTraducao.size >= 2000) cacheTraducao.clear();
    cacheTraducao.set(sql, t);
  }
  return t;
}

const INT8 = 20;
const NUMERIC = 1700;
const paraNumero = (v) => Number(v);

/**
 * Parsers de tipo POR POOL (nao mexe no `pg.types` global, que outras bibliotecas do
 * processo, como o pg-boss, podem usar): `int8` (COUNT, SUM de inteiros) e `numeric`
 * viram Number (D4).
 */
const tiposDoPool = {
  getTypeParser(oid, format) {
    if ((oid === INT8 || oid === NUMERIC) && format !== "binary") return paraNumero;
    return pg.types.getTypeParser(oid, format);
  },
};

/**
 * Implementacao Postgres (node-postgres, pool) da interface Db (spec §4.1).
 *
 * Fora de tx: cada consulta vai para o pool (sem trava global: conexoes diferentes rodam em
 * paralelo). `tx`: um client dedicado do pool, com BEGIN/COMMIT/ROLLBACK, e a semantica
 * descrita em `types.mjs`: AsyncLocalStorage (o `db`
 * externo chamado no contexto da tx usa o client da tx), tx aninhada = SAVEPOINT com as
 * regras 1-5 (vivo por ancestrais, store encerrado resolve para o ancestral vivo, fila FIFO
 * por contexto so com filho ativo/fila, filho nunca aguardado desfeito antes do
 * COMMIT/RELEASE do pai, "tx ja encerrada" com `cause`) e o mesmo deadlock conhecido.
 *
 * Ordem no client: cada tx tem uma fila propria (cadeia de Promises) na frente do client; as
 * consultas saem uma por vez, na ordem em que foram chamadas (nao usa a fila interna do
 * `pg`, deprecada para o pg@9). Por isso os comandos de controle (cancelar filho +
 * RELEASE/COMMIT) sao enfileirados de forma sincrona, num mesmo tick, e o contexto e marcado
 * como encerrado no mesmo tick: nada chamado depois entra no meio, e o que ja estava na fila
 * roda antes. Depois que o client volta ao pool, a
 * fila recusa qualquer consulta ("client da tx ja devolvido ao pool").
 *
 * Savepoint assincrono: o SAVEPOINT vai ao banco e volta de forma assincrona. Se o pai (ou a
 * tx de topo) termina antes de o SAVEPOINT voltar, o filho e desfeito e o callback dele nem
 * roda (a promessa rejeita "tx ja encerrada"). Para o filho rodar, aguarde-o (ou um sinal
 * emitido de dentro dele) antes de o pai terminar.
 *
 * Falha em SQL de savepoint (`ROLLBACK TO`/`RELEASE`, inclusive ao cancelar um filho) marca
 * a tx de topo como falha: o COMMIT vira ROLLBACK e a tx rejeita (com `cause`).
 *
 * Erro de SQL: o Postgres aborta a transacao em QUALQUER erro de SQL. Um erro dentro
 * de um savepoint e recuperado pelo `ROLLBACK TO` quando o filho lanca (caminho normal). Mas
 * um erro de SQL direto no topo (ou dentro de um savepoint que o proprio filho captura e
 * ignora) deixa a tx abortada: as operacoes seguintes rejeitam (codigo 25P02) e o COMMIT
 * vira ROLLBACK, e a tx rejeita. Para tolerar um erro de SQL esperado, rode a consulta num
 * savepoint (`tx.tx(...)`) e capture fora dele.
 *
 * Conexao: um client quebrado durante a tx nao derruba o processo (ha listener de erro
 * enquanto ele esta emprestado); se o ROLLBACK falhar, o client e descartado
 * (`release(err)`). Erros de clients ociosos do pool vao para `opts.onIdleError` (o app liga
 * ao logger); sem ele sao ignorados (o pool ja descarta o client).
 *
 * Pool e contexto perdido: uma operacao do `db` externo sem tx viva no contexto (contexto
 * assincrono perdido, ou vinda de outra requisicao) vai para OUTRA conexao do pool. Uma tx
 * que aguarda uma operacao dessas pode travar: com o pool cheio (todas as conexoes presas em
 * tx que esperam conexao), ou num lock de linha que a propria tx segura (a outra conexao
 * espera o COMMIT, que espera ela). Sem timeout isso fica preso para sempre; por isso
 * `connectionTimeoutMillis` (espera por conexao do pool) e `idleTimeoutMillis` sao repassados
 * ao Pool. Dentro de tx, use o handle `tx` (ou mantenha o contexto do ALS).
 *
 * Protocolo: `one`/`all`/`run` usam sempre o protocolo estendido (um comando so, mesmo sem
 * parametros); `script` usa o simples (varios comandos, sem parametros).
 *
 * @param {string} url  connection string (ex.: postgres://pulso:pulso@127.0.0.1:5434/pulso); com
 *   PULSO_DATABASE_NAME o nome do banco da URL e trocado (ver `urlDoBanco`).
 * `idle_in_transaction_session_timeout` (ms) vai para a sessao de cada conexao: o Postgres
 * derruba uma conexao que fica parada no meio de uma tx por mais que isso (rede de seguranca
 * contra tx esquecida aberta segurando locks).
 *
 * @param {{max?: number, connectionTimeoutMillis?: number, idleTimeoutMillis?: number,
 *   idle_in_transaction_session_timeout?: number, onIdleError?: (err: Error) => void}} [opts]
 * @returns {Db}
 */
/**
 * Deploy no InstaCloud (projeto BioLeitura): o Pulso usa o banco `pulso` dentro do mesmo Postgres
 * da credencial ligada (DATABASE_URL aponta para o banco antigo). PULSO_DATABASE_NAME troca so o
 * nome do banco da URL; usuario, senha, host e parametros continuam os da credencial, entao uma
 * rotacao da credencial segue valendo. Sem a variavel, a URL fica como veio.
 * @param {string} url
 * @param {Record<string, string|undefined>} [env]
 */
export function urlDoBanco(url, env = process.env) {
  const nome = String(env.PULSO_DATABASE_NAME || "").trim();
  if (!nome || !url) return url;
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(nome)) throw new Error(`PULSO_DATABASE_NAME invalido: ${JSON.stringify(nome.slice(0, 70))}`);
  const u = new URL(url);
  u.pathname = `/${nome}`;
  return u.toString();
}

export function createPgDb(url, opts = {}) {
  /** @type {import("pg").PoolConfig} */
  const config = { connectionString: urlDoBanco(url), max: opts.max ?? 10, types: tiposDoPool };
  if (opts.connectionTimeoutMillis !== undefined) config.connectionTimeoutMillis = opts.connectionTimeoutMillis;
  if (opts.idleTimeoutMillis !== undefined) config.idleTimeoutMillis = opts.idleTimeoutMillis;
  if (opts.idle_in_transaction_session_timeout !== undefined) {
    config.idle_in_transaction_session_timeout = opts.idle_in_transaction_session_timeout;
  }
  const pool = new pg.Pool(config);
  // Client ocioso que cai (ex.: Postgres reiniciou) emite "error" no pool; sem listener o
  // processo cairia. O pool ja remove o client; a proxima consulta abre outro.
  const onIdleError = typeof opts.onIdleError === "function" ? opts.onIdleError : () => {};
  pool.on("error", (err) => {
    try { onIdleError(err); } catch { /* o log nunca derruba o processo */ }
  });
  const als = new AsyncLocalStorage();

  /** Protocolo estendido sempre: um comando so por chamada, mesmo sem parametros. */
  const consulta = (sql, params = []) => ({ text: traduzir(sql), values: params, queryMode: "extended" });
  /** @param {{query: Function}} q pool ou fila do client da tx */
  const ops = {
    async one(q, sql, params) {
      const r = await q.query(consulta(sql, params));
      return r.rows[0];
    },
    async all(q, sql, params) {
      const r = await q.query(consulta(sql, params));
      return r.rows;
    },
    async run(q, sql, params) {
      const r = await q.query(consulta(sql, params));
      return { changes: r.rowCount ?? 0 };
    },
    async script(q, sql) {
      await q.query(sql); // sem parametros: protocolo simples, aceita varios comandos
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

  /** `db` externo: dentro de tx viva (store do ALS) usa o client dela; senao, o pool. */
  function externo(op) {
    const ctx = efetivo(als.getStore());
    if (ctx) return noCtx(ctx, () => op(ctx.client));
    return op(pool);
  }

  /** Comando de controle de savepoint; falha marca a tx de topo (o COMMIT vira ROLLBACK). */
  function spSql(ctx, sql) {
    const p = ctx.client.query(sql);
    p.catch((err) => { if (!ctx.topo.falha) ctx.topo.falha = err; });
    return p;
  }

  /**
   * Pai terminando com filho ainda ativo (nunca aguardado): marca o filho (e descendentes)
   * como encerrado e emite ROLLBACK TO + RELEASE dele. Sincrono: devolve as promessas.
   */
  function cancelarFilho(ctx) {
    const f = ctx.filho;
    if (!f) return [];
    ctx.filho = null;
    f.aberta = false;
    return [spSql(f, `ROLLBACK TO SAVEPOINT ${f.nome}`), spSql(f, `RELEASE SAVEPOINT ${f.nome}`)];
  }

  /** Abre um SAVEPOINT sob o contexto vivo mais interno (ver `types.mjs`). */
  async function savepoint(base, fn) {
    if (!viva(base)) throw new Error("tx ja encerrada");
    const store = efetivo(als.getStore());
    const pai = store && descendeDe(store, base) ? store : base;
    const release = await acquireCtx(pai);
    try {
      if (!viva(pai)) throw new Error("tx ja encerrada");
      const nome = `sp_${++spSeq}`;
      const ctx = {
        aberta: true, pai, topo: pai.topo, client: pai.client,
        tail: Promise.resolve(), n: 0, filho: null, nome,
      };
      const aberto = ctx.client.query(`SAVEPOINT ${nome}`);
      pai.filho = ctx; // no mesmo tick: se o pai terminar agora, ele desfaz este savepoint
      try {
        try {
          await aberto;
        } catch (err) {
          ctx.aberta = false;
          throw err;
        }
        // O pai (ou a tx de topo) pode ter terminado enquanto o SAVEPOINT ia ao banco.
        if (!viva(ctx)) throw new Error("tx ja encerrada");
        let resultado;
        try {
          resultado = await als.run(ctx, () => fn(criarHandle(ctx)));
        } catch (err) {
          // Pai encerrado: a tx de topo ja desfez/confirmou tudo, nao ha SQL a emitir.
          if (ctx.aberta && viva(pai)) {
            ctx.aberta = false;
            if (pai.filho === ctx) pai.filho = null;
            try {
              await Promise.all([
                spSql(ctx, `ROLLBACK TO SAVEPOINT ${nome}`),
                spSql(ctx, `RELEASE SAVEPOINT ${nome}`),
              ]);
            } catch (rbErr) {
              throw new Error("falha ao desfazer o savepoint", { cause: rbErr });
            }
          }
          if (!viva(pai)) throw new Error("tx ja encerrada", { cause: err });
          throw err;
        }
        if (!ctx.aberta || !viva(pai)) throw new Error("tx ja encerrada");
        // Mesmo tick: desfaz o neto ativo, emite o RELEASE e encerra o contexto.
        const ps = cancelarFilho(ctx);
        ps.push(spSql(ctx, `RELEASE SAVEPOINT ${nome}`));
        ctx.aberta = false;
        if (pai.filho === ctx) pai.filho = null;
        await Promise.all(ps);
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
    const exec = (op) => {
      if (!viva(ctx)) return Promise.reject(new Error("tx ja encerrada"));
      const store = efetivo(als.getStore());
      const alvo = store && descendeDe(store, ctx) ? store : ctx;
      return noCtx(alvo, () => op(alvo.client));
    };
    return {
      dialect: /** @type {'postgres'} */ ("postgres"),
      one: (sql, params) => exec((q) => ops.one(q, sql, params)),
      all: (sql, params) => exec((q) => ops.all(q, sql, params)),
      run: (sql, params) => exec((q) => ops.run(q, sql, params)),
      script: (sql) => exec((q) => ops.script(q, sql)),
      tx: (fn) => savepoint(ctx, fn),
      async close() {},
    };
  }

  /** Tx de topo num client dedicado do pool. */
  async function txTopo(fn) {
    const client = await pool.connect();
    let erroConexao = null;
    const aoErro = (err) => { erroConexao = err; };
    client.on("error", aoErro);
    /** @type {Error|undefined} */
    let descartar;
    // Fila propria na frente do client: uma consulta por vez, na ordem de chamada.
    let fila = Promise.resolve();
    let devolvido = false;
    const q = {
      query(...args) {
        const r = fila.then(() => {
          if (devolvido) throw new Error("client da tx ja devolvido ao pool");
          return client.query(...args);
        });
        fila = r.catch(() => {});
        return r;
      },
    };
    const ctx = {
      aberta: true, pai: null, topo: null, client: q,
      tail: Promise.resolve(), n: 0, filho: null, falha: null,
    };
    ctx.topo = ctx;
    try {
      try {
        await q.query("BEGIN");
      } catch (err) {
        descartar = err;
        throw err;
      }
      try {
        const resultado = await als.run(ctx, () => fn(criarHandle(ctx)));
        if (ctx.falha) throw new Error("tx desfeita: falha em SQL de savepoint", { cause: ctx.falha });
        // Mesmo tick: desfaz o filho ativo, emite o COMMIT e encerra o contexto.
        const ps = cancelarFilho(ctx);
        const commit = q.query("COMMIT");
        ctx.aberta = false;
        const [r] = await Promise.all([commit, ...ps]);
        if (ctx.falha) throw new Error("tx desfeita: falha em SQL de savepoint", { cause: ctx.falha });
        // Em tx abortada (erro de SQL ignorado), o Postgres responde ao COMMIT com ROLLBACK.
        if (r.command !== "COMMIT") throw new Error("tx abortada no Postgres (erro de SQL dentro da tx): COMMIT virou ROLLBACK");
        return resultado;
      } catch (err) {
        ctx.aberta = false;
        try {
          await q.query("ROLLBACK");
        } catch (rbErr) {
          descartar = /** @type {Error} */ (rbErr);
        }
        throw err;
      }
    } finally {
      ctx.aberta = false;
      client.off("error", aoErro);
      devolvido = true;
      client.release(descartar ?? erroConexao ?? undefined);
    }
  }

  let fechando = null;
  return {
    dialect: "postgres",
    // A fila (pg-boss) do app abre a propria conexao no mesmo banco (createApp com `db` pronto).
    url,
    one: (sql, params) => externo((q) => ops.one(q, sql, params)),
    all: (sql, params) => externo((q) => ops.all(q, sql, params)),
    run: (sql, params) => externo((q) => ops.run(q, sql, params)),
    script: (sql) => externo((q) => ops.script(q, sql)),
    tx: (fn) => {
      const ctxAtual = efetivo(als.getStore());
      if (ctxAtual) return savepoint(ctxAtual, fn);
      return txTopo(fn);
    },
    close() {
      fechando ??= pool.end();
      return fechando;
    },
  };
}
