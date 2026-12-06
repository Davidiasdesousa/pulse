// Assinatura da conta no painel (M7-T5) e status da cobranca para as faixas (M7-T8).
// Montado em /api/admin/billing: livre em somente leitura (pagar destrava a conta, M7-T2).
//
// - GET  /status    : qualquer pessoa da clinica ativa. Status da conta para as faixas e para
//                     desligar os botoes em somente leitura.
// - GET  /          : so o dono da conta. Planos a venda, assinatura atual e link da fatura.
// - POST /checkout  : so o dono da conta. {planId, cpfCnpj?}. Sem assinatura no Asaas: cria o
//                     cliente (se faltar) e a assinatura e grava os ids; com assinatura: troca de
//                     plano = updateSubscription (valor novo tambem nas faturas em aberto).
//
// Nada de chamada ao Asaas dentro de tx (spec §4.1). A tx 1 reserva o checkout (linha `pending`
// na trava `billing-account`), as chamadas ao Asaas rodam fora, e a tx 2 grava os ids. Dois
// checkouts ao mesmo tempo: o segundo recebe 409 CHECKOUT_IN_PROGRESS.
import express from "express";
import { createActiveClinicMiddleware, createRequireAuth } from "../auth.mjs";
import { forNoKeyUpdate, lockResource } from "../data/locks.mjs";
import { makeId } from "../db.mjs";
import { audit } from "../security.mjs";
import { asaasConfigurado, cicloDoPlano, createAsaasClient } from "./asaas.mjs";
import { lerFeatures } from "./catalogo.mjs";
import { assinaturaAtual } from "./estado.mjs";

/** Checkout reservado ha mais que isso sem id do Asaas foi abandonado (queda no meio). */
const RESERVA_MS = 2 * 60_000;
const PLANO_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const HOJE_SP = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" });

/** Data AAAA-MM-DD no horario de Brasilia. */
export function dataSp(d) {
  return HOJE_SP.format(d);
}

/**
 * Primeiro vencimento: hoje; em teste ainda valendo, o fim do teste (os dias gratis continuam
 * gratis; pagar antes ativa na hora).
 */
export function primeiroVencimento(conta, agora = new Date()) {
  const fim = conta.status === "trial" && conta.trial_ends_at ? new Date(conta.trial_ends_at) : null;
  if (fim && !Number.isNaN(fim.getTime()) && fim.getTime() > agora.getTime()) return dataSp(fim);
  return dataSp(agora);
}

function formatPlanoVenda(p) {
  return {
    id: p.id,
    name: p.name,
    description: p.description || "",
    priceCents: Number(p.price_cents || 0),
    billingInterval: p.billing_interval,
    features: lerFeatures(p.features_json),
    limits: JSON.parse(p.limits_json || "{}"),
    purchasable: Number(p.price_cents || 0) > 0,
  };
}

function formatAssinatura(s) {
  if (!s) return null;
  return {
    id: s.id,
    planId: s.plan_id,
    status: s.status,
    invoiceUrl: s.invoice_url && /^https:\/\//.test(s.invoice_url) ? s.invoice_url : null,
    nextDueDate: s.next_due_date || null,
    linked: Boolean(s.asaas_subscription_id),
    createdAt: s.created_at,
    updatedAt: s.updated_at,
  };
}

const erro = (res, status, error, code, extra = {}) => res.status(status).json({ error, code, ...extra });

/**
 * @param {import("../data/types.mjs").Db} db
 * @param {{asaas?: (() => ReturnType<typeof createAsaasClient>) | null, env?: Record<string, string|undefined>, log?: any, agora?: () => Date}} [opts]
 *   asaas: fabrica do cliente (os testes injetam um servidor falso); padrao pelo ambiente.
 */
export function createBillingRouter(db, { asaas = null, env = process.env, log = console, agora = () => new Date() } = {}) {
  const router = express.Router();
  const clienteAsaas = asaas || (() => createAsaasClient({ env, log }));
  const configurado = () => (asaas ? true : asaasConfigurado(env));
  router.use(createRequireAuth(db), createActiveClinicMiddleware(db));

  /** Conta da clinica ativa, so para o dono. */
  async function contaDoDono(req, res) {
    const accountId = req.clinic?.account_id;
    const conta = accountId ? await db.one("SELECT * FROM accounts WHERE id = ?", [accountId]) : null;
    if (!conta || conta.owner_user_id !== req.user.id) {
      erro(res, 403, "Só o dono da conta cuida da assinatura.", "ACCOUNT_FORBIDDEN");
      return null;
    }
    return conta;
  }

  router.get("/status", async (req, res) => {
    const ent = req.entitlements;
    const conta = req.clinic?.account_id ? await db.one("SELECT owner_user_id FROM accounts WHERE id = ?", [req.clinic.account_id]) : null;
    if (!ent) {
      // Instalacao propria sem conta/plano: sem cobranca.
      return res.json({ billing: false, status: "active", readOnly: false, readOnlyReason: null, trialEndsAt: null, graceUntil: null, planId: null, features: null, isOwner: false });
    }
    return res.json({
      billing: true,
      status: ent.status,
      readOnly: ent.readOnly,
      readOnlyReason: ent.readOnlyReason,
      trialEndsAt: ent.trialEndsAt,
      graceUntil: ent.graceUntil,
      planId: ent.planId,
      features: [...ent.features],
      isOwner: Boolean(conta && conta.owner_user_id === req.user.id),
    });
  });

  router.get("/", async (req, res) => {
    const conta = await contaDoDono(req, res);
    if (!conta) return;
    const planos = await db.all("SELECT * FROM plans WHERE active = 1 AND public = 1 ORDER BY sort_order ASC, id ASC");
    const sub = await assinaturaAtual(db, conta.id);
    return res.json({
      account: {
        id: conta.id,
        status: conta.status,
        planId: conta.plan_id || null,
        trialEndsAt: conta.trial_ends_at || null,
        graceUntil: conta.grace_until || null,
        cancelledAt: conta.cancelled_at || null,
        hasCustomer: Boolean(conta.asaas_customer_id),
      },
      plans: planos.map(formatPlanoVenda),
      subscription: formatAssinatura(sub),
      asaasConfigured: configurado(),
    });
  });

  router.post("/checkout", async (req, res) => {
    const planId = String(req.body?.planId ?? "").trim();
    if (!PLANO_ID.test(planId)) return erro(res, 400, "Escolha um plano.", "INVALID_PLAN");
    const conta0 = await contaDoDono(req, res);
    if (!conta0) return;
    const plano = await db.one("SELECT * FROM plans WHERE id = ? AND active = 1", [planId]);
    if (!plano) return erro(res, 404, "Plano não encontrado.", "PLAN_NOT_FOUND");
    if (!(Number(plano.price_cents) > 0)) {
      return erro(res, 409, "Este plano ainda não tem preço definido. Fale com o suporte.", "PLAN_NOT_PURCHASABLE");
    }
    if (!configurado()) return erro(res, 503, "A cobrança ainda não está configurada nesta instalação.", "ASAAS_NOT_CONFIGURED");
    const cpfCnpj = String(req.body?.cpfCnpj ?? "").replace(/\D/g, "");
    if (cpfCnpj && cpfCnpj.length !== 11 && cpfCnpj.length !== 14) return erro(res, 400, "CPF ou CNPJ inválido.", "INVALID_CPF_CNPJ");
    const quando = agora();
    const accountId = conta0.id;

    // Tx 1: reserva o checkout (ou acha a assinatura para trocar de plano).
    const r1 = await db.tx(async (tx) => {
      await lockResource(tx, "billing-account", accountId);
      const conta = await tx.one(`SELECT * FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [accountId]);
      if (conta.status === "cancelled") return { erro: [409, "A assinatura desta conta foi cancelada. Fale com o suporte para reativar.", "ACCOUNT_CANCELLED"] };
      if (conta.status === "suspended") return { erro: [409, "A conta está suspensa. Fale com o suporte.", "ACCOUNT_SUSPENDED"] };
      let atual = await assinaturaAtual(tx, accountId);
      if (atual && !atual.asaas_subscription_id) {
        if (quando.getTime() - new Date(atual.created_at).getTime() < RESERVA_MS) {
          return { erro: [409, "Já existe uma contratação em andamento. Aguarde um instante.", "CHECKOUT_IN_PROGRESS"] };
        }
        await tx.run("UPDATE subscriptions SET status = 'cancelled', cancelled_at = ?, last_error = 'abandonado', updated_at = ? WHERE id = ?", [
          quando.toISOString(),
          quando.toISOString(),
          atual.id,
        ]);
        atual = null;
      }
      if (atual) {
        if (atual.plan_id === planId) return { erro: [409, "A conta já está neste plano.", "SAME_PLAN"] };
        return { modo: "trocar", conta, sub: atual };
      }
      if (!conta.asaas_customer_id && !cpfCnpj) return { erro: [400, "Informe o CPF ou CNPJ de quem paga.", "CPF_CNPJ_REQUIRED"] };
      const id = makeId("sub");
      const iso = quando.toISOString();
      await tx.run(
        "INSERT INTO subscriptions (id, account_id, plan_id, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)",
        [id, accountId, planId, iso, iso],
      );
      return { modo: "criar", conta, sub: { id } };
    });
    if (r1.erro) return erro(res, r1.erro[0], r1.erro[1], r1.erro[2]);

    const asaasCli = clienteAsaas();
    const descricao = `Bio Leitura: plano ${plano.name}`.slice(0, 200);
    const ciclo = cicloDoPlano(plano.billing_interval);

    if (r1.modo === "trocar") {
      try {
        await asaasCli.updateSubscription(r1.sub.asaas_subscription_id, {
          valueCents: Number(plano.price_cents),
          cycle: ciclo,
          description: descricao,
          updatePendingPayments: true,
        });
      } catch (e) {
        log?.error?.(`[cobranca] troca de plano da conta ${accountId} falhou no Asaas: ${/** @type {any} */ (e)?.code || e}`);
        return erro(res, 502, "Não foi possível trocar o plano no Asaas agora. Tente de novo em instantes.", "ASAAS_FAILED");
      }
      await db.tx(async (tx) => {
        await lockResource(tx, "billing-account", accountId);
        const conta = await tx.one(`SELECT status FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [accountId]);
        const iso = agora().toISOString();
        await tx.run("UPDATE subscriptions SET plan_id = ?, last_error = NULL, updated_at = ? WHERE id = ?", [planId, iso, r1.sub.id]);
        // Assinatura ja paga: o plano novo vale na hora. Ainda nao paga: vale no pagamento (webhook).
        if (["active", "overdue", "read_only"].includes(conta.status) && r1.sub.status !== "pending") {
          await tx.run("UPDATE accounts SET plan_id = ?, updated_at = ? WHERE id = ?", [planId, iso, accountId]);
        }
      });
      await audit(db, req, "billing.change_plan", { status: 200, meta: { de: r1.sub.plan_id, para: planId } });
      return res.json({ ok: true, mode: "change", subscription: formatAssinatura(await assinaturaAtual(db, accountId)) });
    }

    // Criar: cliente (se faltar) e assinatura no Asaas, fora de tx.
    const falhar = async (e, etapa) => {
      const code = String(/** @type {any} */ (e)?.code || "ERRO").slice(0, 60);
      log?.error?.(`[cobranca] checkout da conta ${accountId} falhou em ${etapa}: ${code}`);
      await db.run("UPDATE subscriptions SET status = 'cancelled', cancelled_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND asaas_subscription_id IS NULL", [
        agora().toISOString(),
        `${etapa}: ${code}`,
        agora().toISOString(),
        r1.sub.id,
      ]);
      return erro(res, 502, "Não foi possível falar com o Asaas agora. Tente de novo em instantes.", "ASAAS_FAILED");
    };
    let customerId = r1.conta.asaas_customer_id;
    if (!customerId) {
      const dono = await db.one("SELECT name, email FROM users WHERE id = ?", [r1.conta.owner_user_id]);
      try {
        const c = await asaasCli.createCustomer({
          name: r1.conta.name || dono?.name || "Conta Bio Leitura",
          email: dono?.email || undefined,
          cpfCnpj,
          externalReference: accountId,
          notificationDisabled: false,
        });
        customerId = c.id;
      } catch (e) {
        return falhar(e, "cliente");
      }
      // Grava ja: se a assinatura falhar, a proxima tentativa nao cria outro cliente.
      await db.run("UPDATE accounts SET asaas_customer_id = ?, updated_at = ? WHERE id = ? AND asaas_customer_id IS NULL", [
        customerId,
        agora().toISOString(),
        accountId,
      ]);
    }
    let assinatura;
    try {
      assinatura = await asaasCli.createSubscription({
        customer: customerId,
        valueCents: Number(plano.price_cents),
        nextDueDate: primeiroVencimento(r1.conta, quando),
        cycle: ciclo,
        description: descricao,
        externalReference: accountId,
      });
    } catch (e) {
      return falhar(e, "assinatura");
    }
    // Primeira fatura (o link que a tela mostra). Falhar aqui nao desfaz: o webhook
    // PAYMENT_CREATED traz o link depois.
    let fatura = null;
    try {
      const pg = await asaasCli.listPayments({ subscription: assinatura.id, limit: 1 });
      fatura = pg.data[0] || null;
    } catch (e) {
      log?.warn?.(`[cobranca] fatura da assinatura nova da conta ${accountId} ainda nao veio: ${/** @type {any} */ (e)?.code || e}`);
    }
    await db.tx(async (tx) => {
      await lockResource(tx, "billing-account", accountId);
      await tx.one(`SELECT id FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [accountId]);
      await tx.run(
        `UPDATE subscriptions SET asaas_subscription_id = ?, invoice_url = ?, next_due_date = ?, last_payment_id = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
        [
          assinatura.id,
          fatura?.invoiceUrl && /^https:\/\//.test(String(fatura.invoiceUrl)) ? String(fatura.invoiceUrl).slice(0, 500) : null,
          fatura?.dueDate ? String(fatura.dueDate).slice(0, 20) : primeiroVencimento(r1.conta, quando),
          fatura?.id ? String(fatura.id).slice(0, 200) : null,
          agora().toISOString(),
          r1.sub.id,
        ],
      );
    });
    await audit(db, req, "billing.checkout", { status: 201, meta: { planId } });
    return res.status(201).json({ ok: true, mode: "create", subscription: formatAssinatura(await assinaturaAtual(db, accountId)) });
  });

  return router;
}
