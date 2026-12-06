// Pontos unicos de integracao do superadmin com o que ainda nao existe nesta trilha.
// Na integracao com a trilha A (fila pg-boss, Evolution), so estes corpos mudam.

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

// MRR e validacao de plano: ligados ao catalogo da M7-T1 (server/billing/planos.mjs).
export { estimarMrr, planoExiste } from "../billing/planos.mjs";

/** Limites que o superadmin pode sobrescrever (os mesmos do `assertLimit`, M7-T3). */
export { LIMITES } from "../billing/catalogo.mjs";
