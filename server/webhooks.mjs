import crypto from "node:crypto";
import { makeId, safeJsonParse } from "./db.mjs";
import { assertPublicUrl, safeFetch } from "./net-guard.mjs";
import { isProduction } from "./security.mjs";
import { QUEUES, jobsDoDb } from "./jobs/boss.mjs";

/**
 * Webhook é URL que a clínica digita. Em produção (várias clínicas no mesmo servidor) só vai para
 * endereço público: senão daria para ler a rede interna ou as credenciais da nuvem (169.254.169.254)
 * pela resposta gravada no log. No computador da clínica, n8n local continua funcionando.
 */
export function webhookPodeSerLocal() {
  if (process.env.PULSO_ALLOW_PRIVATE_GATEWAYS === "1") return true;
  if (process.env.PULSO_ALLOW_PRIVATE_GATEWAYS === "0") return false;
  return !isProduction();
}

export async function conferirUrlDeWebhook(url) {
  if (webhookPodeSerLocal()) return;
  await assertPublicUrl(url);
}

/**
 * Assina o payload JSON com HMAC-SHA256 usando o secret do webhook.
 */
export function signWebhookPayload(secret, bodyString, timestamp) {
  if (!secret) return "";
  return crypto
    .createHmac("sha256", String(secret))
    .update(`${timestamp}.${bodyString}`, "utf8")
    .digest("hex");
}

/**
 * Dispara um unico webhook, registra o log em webhook_logs e retorna o resultado.
 */
export async function deliverWebhook(db, webhook, event, payload, { timeoutMs = 5000, eventId = null } = {}) {
  const startedAt = Date.now();
  const timestamp = new Date().toISOString();
  const envelope = {
    // Mesmo id em todas as tentativas do evento: o receptor deduplica a reentrega.
    id: eventId || makeId("evt"),
    event,
    clinic_id: webhook.clinic_id,
    created_at: timestamp,
    data: payload,
  };
  const bodyString = JSON.stringify(envelope);
  const signature = signWebhookPayload(webhook.secret, bodyString, timestamp);

  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": "Pulso-Webhooks/1.0",
    "X-Pulso-Event": event,
    "X-Pulso-Timestamp": timestamp,
  };
  if (signature) {
    headers["X-Pulso-Signature"] = `sha256=${signature}`;
  }

  let statusCode = null;
  let ok = 0;
  let responseBody = "";
  let errorMessage = "";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const init = { method: "POST", headers, body: bodyString, signal: controller.signal };
    // Sem seguir redirecionamento: a assinatura vale para o endereço cadastrado.
    const res = webhookPodeSerLocal()
      ? await fetch(webhook.url, { ...init, redirect: "manual" })
      : (await safeFetch(webhook.url, { ...init, maxRedirects: 0, maxBytes: 256 * 1024, timeoutMs })).res;
    statusCode = res.status;
    ok = res.ok ? 1 : 0;
    const text = await res.text();
    responseBody = text.slice(0, 2000);
    if (!res.ok) {
      errorMessage = `HTTP ${res.status}`;
    }
  } catch (err) {
    errorMessage = err?.name === "AbortError" ? "Timeout apos 5s" : String(err?.message || err);
  } finally {
    clearTimeout(timer);
  }

  const durationMs = Math.max(1, Date.now() - startedAt);
  const logId = makeId("wlog");

  try {
    await db.run(`
      INSERT INTO webhook_logs (
        id, webhook_id, clinic_id, event, status_code, ok, duration_ms,
        request_body, response_body, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      logId,
      webhook.id,
      webhook.clinic_id,
      event,
      statusCode,
      ok,
      durationMs,
      bodyString.slice(0, 4000),
      responseBody,
      errorMessage.slice(0, 500),
      timestamp,
    ]);
  } catch {
    // Nunca quebra fluxo principal por erro de log de webhook
  }

  return {
    logId,
    webhookId: webhook.id,
    event,
    statusCode,
    ok: Boolean(ok),
    durationMs,
    errorMessage,
  };
}

/**
 * Dispara todos os webhooks ativos da clinica inscritos no evento (assincrono, sem bloquear resposta).
 * Com a fila do app vinculada ao `db` (M3-T2), enfileira um `webhook.deliver` por webhook e devolve
 * os ids dos jobs; sem fila (scripts), entrega inline como antes.
 */
export async function dispatchWebhookEvent(db, clinicId, event, payload) {
  // Nunca rejeita: varios chamadores disparam sem esperar (fire-and-forget) e nao ha onde tratar o erro.
  try {
    return await dispatchWebhookEventInterno(db, clinicId, event, payload);
  } catch {
    return [];
  }
}

async function dispatchWebhookEventInterno(db, clinicId, event, payload) {
  if (!db || !clinicId || !event) return [];
  let hooks = [];
  try {
    hooks = await db.all("SELECT * FROM webhooks WHERE clinic_id = ? AND active = 1", [clinicId]);
  } catch {
    return [];
  }

  const matching = hooks.filter((hook) => {
    const events = safeJsonParse(hook.events_json, ["*"]);
    return Array.isArray(events) && (events.includes("*") || events.includes(event));
  });

  if (matching.length === 0) return [];

  const jobs = jobsDoDb(db);
  if (jobs) {
    const eventId = makeId("evt");
    return await Promise.all(
      matching.map((hook) =>
        jobs
          .enqueue(QUEUES.WEBHOOK_DELIVER, { webhookId: hook.id, clinicId: hook.clinic_id, event, payload, eventId })
          .catch((err) => {
            console.error(`[webhooks] evento ${event} (${eventId}) não entrou na fila do webhook ${hook.id}: ${err?.message || err}`);
            return null;
          }),
      ),
    );
  }

  return await Promise.all(
    matching.map((hook) =>
      deliverWebhook(db, hook, event, payload).catch(() => null),
    ),
  );
}