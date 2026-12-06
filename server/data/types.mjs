/**
 * Interface assincrona unica de acesso ao banco principal (Postgres, `createPgDb` em `pg.mjs`).
 * So tipos: este modulo nao exporta nada em tempo de execucao.
 *
 * @typedef {Record<string, any>} Row
 * @typedef {Object} Db
 * @property {'postgres'} dialect
 * @property {string} [url]  connection string do banco (a fila pg-boss do app abre por ela)
 * @property {(sql: string, params?: any[]) => Promise<Row|undefined>} one
 * @property {(sql: string, params?: any[]) => Promise<Row[]>} all
 * @property {(sql: string, params?: any[]) => Promise<{changes: number}>} run
 * @property {(sql: string) => Promise<void>} script      // varios comandos, sem parametros
 * @property {<T>(fn: (tx: Db) => Promise<T>) => Promise<T>} tx  // tx aninhada = SAVEPOINT
 * @property {() => Promise<void>} close
 */

/*
 * Semantica de `tx` (vale para o adaptador e para quem escreve codigo sobre ele):
 *
 * Reentrancia: o callback da tx roda dentro de um AsyncLocalStorage. Chamadas ao `db` EXTERNO
 * feitas nesse contexto (ex.: helpers que recebem `db` e sao chamados dentro da tx) entram na
 * transacao. Terminada a tx, o contexto e marcado como fechado e continuacoes que o herdaram
 * voltam ao caminho normal (pool). O handle `tx` e criado por transacao e rejeita
 * ("tx ja encerrada") depois que ela termina.
 *
 * Tx aninhada = SAVEPOINT: `tx.tx(fn)` (handle) ou `db.tx(fn)` (externo, dentro de uma tx
 * aberta) abrem `SAVEPOINT sp_n`. fn resolve -> RELEASE; fn lanca -> ROLLBACK TO + RELEASE e
 * relanca (a tx pai segue utilizavel). fn recebe um handle proprio, valido so enquanto o
 * savepoint esta aberto (depois: "tx ja encerrada"). Regras:
 * - Viva: um contexto so esta vivo se ele E TODOS os ancestrais estao abertos. Quando a tx de
 *   topo termina, descendentes ainda em andamento (filhos nao aguardados) sao cancelados: suas
 *   operacoes posteriores rejeitam "tx ja encerrada" e nenhum SQL e emitido por eles. A tx de
 *   topo NAO espera esses filhos.
 * - Store do ALS: `db` externo e savepoints usam o store resolvido para o ancestral vivo mais
 *   proximo (um store encerrado cai no pai vivo; sem nenhum vivo, caminho normal). Num
 *   `handle.tx(...)`, o store so vale se estiver vivo e descender do handle chamado; senao o
 *   savepoint aninha sob o ctx do handle.
 * - Pilha: savepoints sao uma pilha, entao irmaos concorrentes no mesmo pai sao serializados
 *   (FIFO por pai). O savepoint segura a fila do pai ate terminar; assim, operacoes diretas do
 *   pai (handle ou `db` externo cujo contexto resolve para o pai) esperam o filho acabar (senao
 *   o ROLLBACK TO do filho desfaria escritas do pai). Operacoes feitas de dentro do filho ou de
 *   seus descendentes (inclusive pelo handle de um ancestral) resolvem para o contexto mais
 *   interno e rodam direto. So ha fila quando ha um filho ativo ou operacao ja na fila.
 * - Cancelamento: se o pai termina (COMMIT/RELEASE) com um filho ainda ativo (nunca
 *   aguardado), o filho e desfeito (ROLLBACK TO + RELEASE do savepoint dele, junto com os
 *   descendentes) e suas operacoes posteriores rejeitam "tx ja encerrada".
 * - Falha em SQL de savepoint (ROLLBACK TO/RELEASE, inclusive ao cancelar um filho) marca a tx
 *   de topo como falha: o COMMIT vira ROLLBACK e a tx rejeita (com `cause`).
 * - Deadlock conhecido (consequencia da fila do pai): dentro de um savepoint, nao aguarde uma
 *   promessa cuja operacao no banco e emitida no contexto do pai (ou de um irmao ja terminado)
 *   DEPOIS que o savepoint abriu; ela espera o filho acabar e o filho espera por ela. Emita
 *   antes de abrir o filho ou de dentro dele. Exemplo que trava:
 *     const p = espera(5).then(() => tx.one(sql));
 *     await tx.tx(async () => { await p; });   // trava
 *   Correto: `const r = await tx.one(sql); await tx.tx(...)`.
 *
 * Contexto perdido: se o contexto assincrono se perder (ex.: fila/biblioteca de callbacks
 * criada antes da tx), uma chamada ao `db` externo de dentro da tx vai para OUTRA conexao do
 * pool e nao enxerga a tx (ver o JSDoc de `createPgDb`); nesse tipo de codigo use o handle `tx`.
 */

export {};
