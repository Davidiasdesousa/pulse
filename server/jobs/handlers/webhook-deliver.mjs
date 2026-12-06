import { conferirUrlDeWebhook, deliverWebhook } from "../../webhooks.mjs";

/**
 * `webhook.deliver`: uma entrega de um evento a um webhook (spec §4.3). Cada tentativa grava a
 * sua linha em webhook_logs; resposta não-2xx ou erro de rede lança, e a fila tenta de novo
 * (5 tentativas, backoff exponencial). Webhook apagado ou desligado depois do evento: nada a
 * fazer. Endereço que o porteiro de SSRF recusa é erro de cadastro, não de rede: não retenta.
 *
 * @param {{ db: import("../../data/db.mjs").Db }} deps
 */
export function createWebhookDeliverHandler({ db }) {
  return async (data) => {
    const hook = await db.one("SELECT * FROM webhooks WHERE id = ? AND clinic_id = ?", [data.webhookId, data.clinicId]);
    if (!hook || !Number(hook.active)) return { skipped: true };
    const r = await deliverWebhook(db, hook, data.event, data.payload, { eventId: data.eventId });
    if (r.ok) return { statusCode: r.statusCode };
    try {
      await conferirUrlDeWebhook(hook.url);
    } catch {
      return { blocked: true };
    }
    throw new Error(`webhook ${hook.id}: ${r.errorMessage || `HTTP ${r.statusCode}`}`);
  };
}
