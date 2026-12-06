import { direitosDoJob } from "../../billing/direitos-jobs.mjs";
import { makeId } from "../../db.mjs";
import { conferirUrlDeWebhook, deliverWebhook } from "../../webhooks.mjs";

/**
 * `webhook.deliver`: uma entrega de um evento a um webhook (spec §4.3). Cada tentativa grava a
 * sua linha em webhook_logs; resposta não-2xx ou erro de rede lança, e a fila tenta de novo
 * (5 tentativas, backoff exponencial). Webhook apagado ou desligado depois do evento: nada a
 * fazer. Endereço que o porteiro de SSRF recusa (`PULSO_SSRF_BLOCKED`) é erro de cadastro, não de
 * rede: não retenta. Qualquer outro erro (inclusive de DNS) retenta.
 *
 * Direitos da conta (M10y, pendência da integração): webhook de saída é o recurso `api` do plano.
 * Conta em somente leitura ou sem o recurso não entrega; erro ao ler os direitos também não
 * (fail-closed, como o `ai.reply`). O motivo fica numa linha de webhook_logs (sem corpo) e no
 * resultado do job; não retenta (só o erro de leitura dos direitos retenta).
 *
 * @param {{ db: import("../../data/types.mjs").Db, log?: any }} deps
 */
export function createWebhookDeliverHandler({ db, log = console }) {
  return async (data) => {
    const hook = await db.one("SELECT * FROM webhooks WHERE id = ? AND clinic_id = ?", [data.webhookId, data.clinicId]);
    if (!hook || !Number(hook.active)) return { skipped: true };
    const d = await direitosDoJob(db, hook.clinic_id, ["api"]);
    // Erro ao ler os direitos: não entrega agora; a fila tenta de novo (e, esgotada, a fila de falhas).
    if (!d.ok && d.motivo === "direitos_indisponiveis") throw new Error(`webhook ${hook.id}: direitos da conta indisponiveis`);
    if (!d.ok) {
      log.info?.(`[webhooks] ${hook.id} da clinica ${hook.clinic_id} nao entregue: ${d.motivo}`);
      await db
        .run(
          "INSERT INTO webhook_logs (id, webhook_id, clinic_id, event, status_code, ok, duration_ms, request_body, response_body, error_message, created_at) VALUES (?, ?, ?, ?, NULL, 0, 0, '', '', ?, ?)",
          [makeId("wlog"), hook.id, hook.clinic_id, String(data.event || ""), `Não entregue: ${d.motivo}`.slice(0, 500), new Date().toISOString()],
        )
        .catch(() => {});
      return { descartado: true, motivo: d.motivo };
    }
    const r = await deliverWebhook(db, hook, data.event, data.payload, { eventId: data.eventId });
    if (r.ok) return { statusCode: r.statusCode };
    try {
      await conferirUrlDeWebhook(hook.url);
    } catch (err) {
      // Só o porteiro de SSRF é definitivo. DNS fora do ar (EAI_AGAIN, ENOTFOUND, SERVFAIL...) é
      // temporário: cai no throw abaixo e a fila tenta de novo.
      if (/** @type {any} */ (err)?.code === "PULSO_SSRF_BLOCKED") return { blocked: true };
    }
    throw new Error(`webhook ${hook.id}: ${r.errorMessage || `HTTP ${r.statusCode}`}`);
  };
}
