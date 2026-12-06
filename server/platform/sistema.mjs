// Pontos unicos de integracao do superadmin com o que ainda nao existe nesta trilha.
// Na integracao com a trilha A (fila pg-boss, Evolution) e com o M7 (planos), so estes corpos mudam.

/**
 * Filas do pg-boss (pendentes e falhas por fila). A fila e da trilha A (server/jobs/boss.mjs):
 * na integracao, troque o corpo por uma leitura de `boss.getQueues()`/`getQueueSize()`.
 * @returns {Promise<{queues: Array<{name: string, pending: number, failed: number}>|null, reason?: string}>}
 */
export async function lerFilas() {
  return { queues: null, reason: "fila indisponível" };
}

/**
 * Instancias do Evolution (status por clinica). O cliente e da trilha A (M5): na integracao,
 * troque o corpo pela listagem das instancias `pulso_<clinicId>`.
 * @returns {Promise<{instances: Array<{clinicId: string, status: string}>|null, reason?: string}>}
 */
export async function lerEvolution() {
  return { instances: null, reason: "Evolution indisponível" };
}

/**
 * MRR estimado (soma do preco mensal do plano das contas ativas). Sem a tabela `plans` (M7-T1)
 * nao ha preco: devolve null com o motivo. A M7 troca o corpo.
 * @param {import("../data/db.mjs").Db} _db
 * @returns {Promise<{cents: number|null, reason?: string}>}
 */
export async function estimarMrr(_db) {
  return { cents: null, reason: "planos chegam na M7" };
}

/**
 * O plano existe? Sem a tabela `plans` (M7-T1) aceita qualquer id bem formado. A M7 troca o corpo.
 * @param {import("../data/db.mjs").Db} _db
 * @param {string} _planId
 */
export async function planoExiste(_db, _planId) {
  return true;
}

/** Limites que o superadmin pode sobrescrever (os mesmos do `assertLimit`, M7-T3). */
export const LIMITES = ["clinics", "professionals", "members", "whatsapp_numbers", "storage_mb"];
