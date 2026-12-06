// Webhook do Asaas (M7-T6): POST /api/public/billing/asaas.
// - Autenticacao: header `asaas-access-token` igual a ASAAS_WEBHOOK_TOKEN, comparado em tempo
//   constante (hash dos dois lados + timingSafeEqual). Sem ASAAS_WEBHOOK_TOKEN configurado, recusa
//   tudo (503): nunca aceita evento sem segredo.
// - Evento repetido (`billing_events.event_id` unico) responde 200 sem efeito; conta desconhecida
//   responde 200 e fica registrada (o Asaas nao deve reenviar para sempre).
// - Erro interno responde 500: o Asaas reenvia.
import crypto from "node:crypto";
import express from "express";
import { enviarAvisoCobranca } from "./avisos.mjs";
import { carenciaDias, normalizarEvento, processarEvento } from "./estado.mjs";

const hash = (v) => crypto.createHash("sha256").update(String(v)).digest();

/** Token do webhook confere com o configurado? Tempo constante; sem configuracao, sempre falso. */
export function tokenWebhookConfere(recebido, esperado) {
  if (!esperado || !recebido) return false;
  return crypto.timingSafeEqual(hash(recebido), hash(esperado));
}

/**
 * @param {import("../data/types.mjs").Db} db
 * @param {{mailer?: any, log?: any, env?: Record<string, string|undefined>, agora?: () => Date}} [opts]
 */
export function createBillingWebhookRouter(db, { mailer = null, log = console, env = process.env, agora = () => new Date() } = {}) {
  const router = express.Router();

  router.post("/asaas", async (req, res) => {
    const esperado = String(env.ASAAS_WEBHOOK_TOKEN || "");
    if (!esperado) {
      log?.error?.("[cobranca] webhook do Asaas recebido sem ASAAS_WEBHOOK_TOKEN configurado: recusado");
      return res.status(503).json({ error: "Webhook de cobrança não configurado.", code: "WEBHOOK_NOT_CONFIGURED" });
    }
    if (!tokenWebhookConfere(req.get("asaas-access-token"), esperado)) {
      return res.status(401).json({ error: "Token inválido.", code: "INVALID_TOKEN" });
    }
    const quando = agora();
    let ev;
    try {
      ev = normalizarEvento(req.body, { agora: quando });
    } catch (e) {
      return res.status(400).json({ error: /** @type {any} */ (e).message, code: "INVALID_EVENT" });
    }
    let r;
    try {
      r = await processarEvento(db, ev, { agora: quando, carencia: carenciaDias(env), payload: req.body });
    } catch (e) {
      log?.error?.(`[cobranca] falha ao processar ${ev.tipo} (${ev.eventId}): ${/** @type {any} */ (e)?.message || e}`);
      return res.status(500).json({ error: "Falha ao processar o evento.", code: "PROCESSING_FAILED" });
    }
    for (const aviso of r.avisos) {
      await enviarAvisoCobranca(db, mailer, { ...aviso, valor: typeof ev.valor === "number" ? ev.valor : undefined }, { log });
    }
    return res.json({
      ok: true,
      ...(r.duplicado ? { duplicate: true } : {}),
      ...(r.contaDesconhecida ? { unknownAccount: true } : {}),
      ...(r.aplicado !== undefined ? { applied: r.aplicado } : {}),
    });
  });

  return router;
}
