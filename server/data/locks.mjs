// Travas por recurso (spec D20). No SQLite a trava global do wrapSqlite já
// serializa toda tx, então tudo aqui vira no-op. No Postgres (READ COMMITTED,
// conexões paralelas) "reler dentro da tx e gravar" precisa de uma trava.
//
// Regras:
// - Só dentro de db.tx(): a trava de transação é liberada no COMMIT/ROLLBACK.
// - Mais de um recurso na mesma tx: adquira sempre na mesma ordem
//   (lockResources ordena para você) para não haver deadlock.

/**
 * Trava exclusiva de transação para (namespace, id).
 * @param {import('./db.mjs').Db} tx
 * @param {string} namespace ex.: 'agenda', 'paciente-tel', 'setup'
 * @param {string|number} id
 */
export async function lockResource(tx, namespace, id) {
  if (tx.dialect !== "postgres") return;
  await tx.one("SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?)) AS ok", [
    String(namespace),
    String(id),
  ]);
}

/**
 * Várias travas na ordem canônica (namespace, id), sem repetir.
 * @param {import('./db.mjs').Db} tx
 * @param {Array<[string, string|number]>} pares
 */
export async function lockResources(tx, pares) {
  const vistos = new Set();
  const ordenados = pares
    .map(([ns, id]) => [String(ns), String(id)])
    .filter(([ns, id]) => {
      const k = ns + "\u0000" + id;
      if (vistos.has(k)) return false;
      vistos.add(k);
      return true;
    })
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  for (const [ns, id] of ordenados) await lockResource(tx, ns, id);
}

/**
 * Sufixo para "SELECT ... FOR UPDATE" portátil: ' FOR UPDATE' no Postgres,
 * '' no SQLite (que não tem a cláusula e já serializa a tx).
 * Com `alias` vira ' FOR UPDATE OF <alias>': trava só a tabela principal de um SELECT com
 * LEFT JOIN (o Postgres recusa FOR UPDATE no lado anulável de um outer join).
 * Só faz efeito dentro de db.tx() (fora dela a trava some no fim do comando).
 * @param {import('./db.mjs').Db} db
 * @param {string} [alias]
 */
export function forUpdate(db, alias) {
  if (db.dialect !== "postgres") return "";
  return alias ? ` FOR UPDATE OF ${alias}` : " FOR UPDATE";
}

/**
 * Como forUpdate, mas ' FOR NO KEY UPDATE': serializa quem relê e grava a linha sem barrar
 * INSERT de linhas filhas (a FK pega FOR KEY SHARE no pai). Use em linhas "pai" muito
 * referenciadas (ex.: clinics), quando a tx não apaga a linha nem muda a chave.
 * @param {import('./db.mjs').Db} db
 * @param {string} [alias]
 */
export function forNoKeyUpdate(db, alias) {
  if (db.dialect !== "postgres") return "";
  return alias ? ` FOR NO KEY UPDATE OF ${alias}` : " FOR NO KEY UPDATE";
}

/**
 * Tenta a trava de transação sem esperar: true se conseguiu (ou no SQLite, onde a trava global
 * já serializa), false se outra tx a segura agora. Para quem pode pular a vez quando a decisão
 * de quem está com a trava já cobre a sua (não segura conexão esperando).
 * @param {import('./db.mjs').Db} tx
 * @param {string} namespace
 * @param {string|number} id
 * @returns {Promise<boolean>}
 */
export async function tryLockResource(tx, namespace, id) {
  if (tx.dialect !== "postgres") return true;
  const r = await tx.one("SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?)) AS ok", [String(namespace), String(id)]);
  return Boolean(r?.ok);
}
