// Registro dos handlers de cada fila (spec §4.3). Cada arquivo desta pasta exporta uma
// fábrica `(deps) => async (data, job) => ...`; lançar erro = falha (retentativa pela política).
import { QUEUES } from "../boss.mjs";
import { createAiReplyHandler } from "./ai-reply.mjs";
import { createWaInboundHandler } from "./wa-inbound.mjs";
import { createWebhookDeliverHandler } from "./webhook-deliver.mjs";

/**
 * @param {import("../boss.mjs").Jobs} jobs
 * @param {{ db: import("../../data/db.mjs").Db, wa: any, ai: any, log?: any }} deps
 */
export function registrarHandlers(jobs, deps) {
  jobs.handle(QUEUES.WEBHOOK_DELIVER, createWebhookDeliverHandler(deps));
  jobs.handle(QUEUES.AI_REPLY, createAiReplyHandler(deps));
  jobs.handle(QUEUES.WA_INBOUND, createWaInboundHandler(deps));
}
