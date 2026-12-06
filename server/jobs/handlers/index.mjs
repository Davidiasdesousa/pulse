// Registro dos handlers de cada fila (spec §4.3). Cada arquivo desta pasta exporta uma
// fábrica `(deps) => async (data, job) => ...`; lançar erro = falha (retentativa pela política).

/**
 * @param {import("../boss.mjs").Jobs} jobs
 * @param {{ db: import("../../data/db.mjs").Db, wa: any, ai: any, log?: any }} deps
 */
export function registrarHandlers(jobs, deps) {
  void jobs;
  void deps;
}
