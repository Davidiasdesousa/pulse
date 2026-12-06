// Avisos de cobranca por e-mail (DUVIDAS Q27: so e-mail, nada pelo WhatsApp da plataforma).
// Sempre fora de tx (I/O externo): o chamador manda depois do commit. Falha de envio nunca
// derruba o webhook nem o cron (fica registrada na email_outbox).
import { origemDoApp } from "../security.mjs";

const DATA_BR = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric" });

/** Data ISO -> "dd/mm/aaaa" no horario de Brasilia. */
export function dataBr(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : DATA_BR.format(d);
}

const moeda = (v) => (typeof v === "number" && v > 0 ? v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" }) : "");

/**
 * Manda o aviso para o dono da conta.
 * @param {import("../data/types.mjs").Db} db
 * @param {{sendEmail: Function}|null|undefined} mailer
 * @param {{tipo: 'trial-acabando'|'pagamento-atrasado'|'somente-leitura', accountId: string, dias?: number, valor?: number}} aviso
 * @param {{log?: any}} [opts]
 * @returns {Promise<boolean>} se o e-mail entrou na outbox
 */
export async function enviarAvisoCobranca(db, mailer, aviso, { log = console } = {}) {
  if (!mailer) return false;
  try {
    const conta = await db.one(
      `SELECT a.id, a.trial_ends_at, a.grace_until, u.name, u.email
         FROM accounts a JOIN users u ON u.id = a.owner_user_id WHERE a.id = ?`,
      [aviso.accountId],
    );
    if (!conta?.email) return false;
    const origem = await origemDoApp(db);
    const sub = await db.one(
      "SELECT invoice_url, next_due_date FROM subscriptions WHERE account_id = ? AND status <> 'cancelled' ORDER BY created_at DESC, id DESC LIMIT 1",
      [conta.id],
    );
    const linkConta = `${origem}/admin/conta#assinatura`;
    const base = { nome: conta.name || "", origem };
    let data;
    if (aviso.tipo === "trial-acabando") {
      data = { ...base, dias: aviso.dias ?? 0, dataFim: dataBr(conta.trial_ends_at), link: linkConta };
    } else if (aviso.tipo === "pagamento-atrasado") {
      // O link da fatura e do Asaas (https); sem ele, a tela da assinatura.
      const fatura = sub?.invoice_url && /^https:\/\//.test(sub.invoice_url) ? sub.invoice_url : linkConta;
      data = { ...base, valor: moeda(aviso.valor), vencimento: sub?.next_due_date ? dataBr(`${sub.next_due_date}T12:00:00-03:00`) : "", carenciaAte: dataBr(conta.grace_until), link: fatura };
    } else {
      data = { ...base, link: linkConta };
    }
    await mailer.sendEmail({ to: conta.email, template: aviso.tipo, data, accountId: conta.id });
    return true;
  } catch (e) {
    log?.error?.(`[cobranca] aviso ${aviso.tipo} da conta ${aviso.accountId} nao saiu: ${/** @type {any} */ (e)?.message || e}`);
    return false;
  }
}
