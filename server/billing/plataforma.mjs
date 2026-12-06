// Pagina "Cobranca" do superadmin (M7-T8): contagem por status, contas que pedem atencao,
// ultimos eventos do Asaas e dos crons, e "forcar status" para o teste manual por status.
// Montado no router da plataforma (ja atras do requirePlatformAdmin). Leitura auditada para
// todo admin; forcar status so o dono da plataforma, com motivo e auditoria na mesma tx.
import { forNoKeyUpdate, lockResource } from "../data/locks.mjs";
import { auditarPlataforma } from "../platform/audit.mjs";
import { asaasConfigurado, ambienteDe, createAsaasClient } from "./asaas.mjs";
import { assinaturaAtual } from "./estado.mjs";
import { STATUS_CONTA } from "./entitlements.mjs";

const DIA = 86_400_000;

function formatEvento(e) {
  return {
    id: e.id,
    eventId: e.event_id,
    type: e.type,
    provider: e.provider,
    accountId: e.account_id || null,
    accountName: e.account_name || null,
    eventAt: e.event_at || null,
    receivedAt: e.received_at,
    processedAt: e.processed_at || null,
    error: e.error || null,
  };
}

function formatConta(c) {
  return {
    id: c.id,
    name: c.name,
    status: c.status,
    planId: c.plan_id || null,
    trialEndsAt: c.trial_ends_at || null,
    graceUntil: c.grace_until || null,
    cancelledAt: c.cancelled_at || null,
    subscription: c.sub_plan_id
      ? { planId: c.sub_plan_id, status: c.sub_status, nextDueDate: c.sub_next_due || null, invoiceUrl: c.sub_invoice || null, lastError: c.sub_error || null }
      : null,
  };
}

/**
 * @param {import("express").Router} router
 * @param {import("../data/types.mjs").Db} db
 * @param {{soDono: any, motivoDe: (req: any) => string, env?: Record<string, string|undefined>}} deps
 */
export function montarRotasCobranca(router, db, { soDono, motivoDe, env = process.env, asaas = null, log = console }) {
  // Fabrica do cliente do Asaas (os testes injetam um falso); sem configuracao, nada vai ao Asaas.
  const clienteAsaas = asaas || (asaasConfigurado(env) ? () => createAsaasClient({ env, log }) : null);
  const erro = (res, status, error, code) => res.status(status).json({ error, code });

  router.get("/billing", async (req, res) => {
    const agora = new Date();
    const counts = Object.fromEntries(STATUS_CONTA.map((s) => [s, 0]));
    for (const r of await db.all("SELECT status, COUNT(*) AS n FROM accounts GROUP BY status")) {
      if (r.status in counts) counts[r.status] = Number(r.n);
    }
    // Pedem atencao: atrasadas, somente leitura, suspensas, teste acabando em 3 dias, checkout com erro.
    const atencao = await db.all(
      `SELECT a.*, s.plan_id AS sub_plan_id, s.status AS sub_status, s.next_due_date AS sub_next_due, s.invoice_url AS sub_invoice, s.last_error AS sub_error
         FROM accounts a
         LEFT JOIN subscriptions s ON s.id = (
           SELECT s2.id FROM subscriptions s2 WHERE s2.account_id = a.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        WHERE a.status IN ('overdue', 'read_only', 'suspended')
           OR (a.status = 'trial' AND a.trial_ends_at <= ?)
           OR s.last_error IS NOT NULL
        ORDER BY a.updated_at DESC LIMIT 100`,
      [new Date(agora.getTime() + 3 * DIA).toISOString()],
    );
    const eventos = await db.all(
      `SELECT e.*, a.name AS account_name FROM billing_events e LEFT JOIN accounts a ON a.id = e.account_id
        ORDER BY e.received_at DESC, e.id DESC LIMIT 50`,
    );
    await auditarPlataforma(db, req, { action: "view.billing" });
    return res.json({
      counts,
      attention: atencao.map(formatConta),
      events: eventos.map(formatEvento),
      asaas: { configured: asaasConfigurado(env), environment: ambienteDe(env.ASAAS_ENV), webhookConfigured: Boolean(env.ASAAS_WEBHOOK_TOKEN) },
    });
  });

  // Forcar o status da conta (teste manual por status, M7-T8, e suporte). Nao toca no Asaas nem
  // em billing_state_at: o proximo evento real do Asaas continua valendo.
  router.post("/accounts/:id/billing-status", soDono, async (req, res) => {
    const reason = motivoDe(req);
    if (!reason) return erro(res, 400, "Informe o motivo (pelo menos 3 caracteres).", "REASON_REQUIRED");
    const status = String(req.body?.status || "");
    if (!STATUS_CONTA.includes(status)) return erro(res, 400, "Status inválido.", "INVALID_STATUS");
    const dias = req.body?.graceDays === undefined ? 7 : Number(req.body.graceDays);
    if (!Number.isInteger(dias) || dias < -30 || dias > 60) return erro(res, 400, "Carência de -30 a 60 dias.", "INVALID_DAYS");
    const id = String(req.params.id);
    const out = await db.tx(async (tx) => {
      await lockResource(tx, "billing-account", id);
      const conta = await tx.one(`SELECT * FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [id]);
      if (!conta) return { erro: [404, "Conta não encontrada.", "NOT_FOUND"] };
      // M10-T4: com o purge comecado (storage ja sendo apagado) a conta nao volta.
      if (conta.purge_started_at || conta.purged_at) return { erro: [409, "A exclusão dos dados desta conta já começou.", "PURGE_IN_PROGRESS"] };
      if (conta.status === status) return { erro: [409, "A conta já está nesse status.", "SAME_STATUS"] };
      const agora = new Date();
      const iso = agora.toISOString();
      const set = { status, updated_at: iso };
      // Atrasada precisa de prazo (dias negativos = carencia ja vencida, para testar o cron).
      if (status === "overdue") set.grace_until = new Date(agora.getTime() + dias * DIA).toISOString();
      if (status === "active") set.grace_until = null;
      if (status === "cancelled") set.cancelled_at = iso;
      if (status === "trial" && !conta.trial_ends_at) set.trial_ends_at = new Date(agora.getTime() + 14 * DIA).toISOString();
      const cols = Object.keys(set);
      await tx.run(`UPDATE accounts SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => set[c]), id]);
      await auditarPlataforma(tx, req, { action: "account.billing_status", targetType: "account", targetId: id, reason, meta: { de: conta.status, para: status, ...(set.grace_until ? { graceUntil: set.grace_until } : {}) } });
      return {};
    });
    if (out.erro) return erro(res, out.erro[0], out.erro[1], out.erro[2]);
    // Revisao M7b (Minor 3): forcar `cancelled` cancela tambem a assinatura no Asaas (fora da tx,
    // melhor esforco), senao o Asaas segue cobrando uma conta cancelada. O resultado vai para a
    // auditoria e para a resposta (a tela avisa quando falha).
    let asaasCancel = "none";
    if (status === "cancelled") {
      const sub = await assinaturaAtual(db, id);
      if (sub?.asaas_subscription_id && !clienteAsaas) asaasCancel = "not_configured";
      else if (sub?.asaas_subscription_id) {
        try {
          await clienteAsaas().cancelSubscription(sub.asaas_subscription_id);
          asaasCancel = "done";
          const iso = new Date().toISOString();
          await db.run("UPDATE subscriptions SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status <> 'cancelled'", [iso, iso, sub.id]);
        } catch (e) {
          asaasCancel = "failed";
          log?.error?.(`[cobranca] cancelar a assinatura ${sub.asaas_subscription_id} da conta ${id} no Asaas falhou: ${/** @type {any} */ (e)?.code || e}`);
        }
      }
      if (asaasCancel !== "none") {
        await auditarPlataforma(db, req, { action: "account.asaas_cancel", targetType: "account", targetId: id, reason, meta: { resultado: asaasCancel, assinatura: sub?.asaas_subscription_id || null } }).catch(() => {});
      }
    }
    return res.json({ ok: true, asaasCancel });
  });
}
