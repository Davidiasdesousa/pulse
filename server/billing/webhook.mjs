// Webhook do Asaas (M7-T6): POST /api/public/billing/asaas.
// - Autenticacao: header `asaas-access-token` igual a ASAAS_WEBHOOK_TOKEN, comparado em tempo
//   constante (hash dos dois lados + timingSafeEqual). Sem ASAAS_WEBHOOK_TOKEN configurado, recusa
//   tudo com o mesmo 401 do token errado (revisao M7b, Minor 1: o detalhe fica so no log).
// - Evento repetido (`billing_events.event_id` unico) responde 200 sem efeito; conta desconhecida
//   responde 200 e fica registrada (o Asaas nao deve reenviar para sempre).
// - Corpo autenticado sem id ou tipo, e falha ao processar, respondem 200 e ficam registrados em
//   billing_events com `error` (melhor esforco, fora da tx) e log alto (Minor 2): um 4xx/5xx
//   repetido pausa a fila de webhooks do Asaas e para a cobranca de todas as contas. A
//   reconciliacao diaria (M7-T7) corrige o status perdido.
import crypto from "node:crypto";
import express from "express";
import { enviarAvisoCobranca } from "./avisos.mjs";
import { makeId } from "../db.mjs";
import { carenciaDias, normalizarEvento, payloadParaGravar, processarEvento } from "./estado.mjs";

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

  /** Linha de erro em billing_events, fora de tx; nunca lanca. */
  async function registrarErro(eventId, tipo, erroTexto, payload, quando) {
    try {
      await db.run(
        `INSERT INTO billing_events (id, provider, event_id, type, payload_json, received_at, error)
         VALUES (?, 'asaas', ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO UPDATE SET error = excluded.error`,
        [makeId("bev"), eventId, String(tipo || "INVALID").slice(0, 80), payloadParaGravar(payload), quando.toISOString(), String(erroTexto).slice(0, 300)],
      );
    } catch (e) {
      log?.error?.(`[cobranca] nem a linha de erro do webhook foi gravada (${eventId}): ${/** @type {any} */ (e)?.message || e}`);
    }
  }

  router.post("/asaas", async (req, res) => {
    const esperado = String(env.ASAAS_WEBHOOK_TOKEN || "");
    if (!esperado) {
      log?.error?.("[cobranca] webhook do Asaas recebido sem ASAAS_WEBHOOK_TOKEN configurado: recusado");
      return res.status(401).json({ error: "Não autorizado.", code: "UNAUTHORIZED" });
    }
    if (!tokenWebhookConfere(req.get("asaas-access-token"), esperado)) {
      return res.status(401).json({ error: "Não autorizado.", code: "UNAUTHORIZED" });
    }
    const quando = agora();
    let ev;
    try {
      ev = normalizarEvento(req.body, { agora: quando });
    } catch (e) {
      log?.error?.(`[cobranca] webhook do Asaas autenticado sem id ou tipo: registrado e ignorado`);
      await registrarErro(`invalid:${makeId("evt")}`, req.body?.event, `evento invalido: ${/** @type {any} */ (e)?.message || e}`, req.body, quando);
      return res.json({ ok: true, ignored: true });
    }
    let r;
    try {
      r = await processarEvento(db, ev, { agora: quando, carencia: carenciaDias(env), payload: req.body });
    } catch (e) {
      log?.error?.(`[cobranca] ERRO ao processar ${ev.tipo} (${ev.eventId}); registrado para a reconciliacao: ${/** @type {any} */ (e)?.message || e}`);
      await registrarErro(ev.eventId, ev.tipo, `falha ao processar: ${/** @type {any} */ (e)?.message || e}`, req.body, quando);
      return res.json({ ok: true, failed: true });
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
