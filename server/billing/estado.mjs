// Maquina de estados da cobranca (M7-T6, spec §6.3, DUVIDAS Q7) e o processamento de um evento
// do Asaas (webhook e reconciliacao do cron usam o mesmo caminho).
//
// Estados da conta: trial, active, overdue, read_only, suspended, cancelled.
// - PAYMENT_CONFIRMED / PAYMENT_RECEIVED: trial, active, overdue e read_only -> active (carencia
//   zerada, o plano da assinatura passa a valer). suspended so volta pelo superadmin (estorno ou
//   chargeback); cancelled e final.
// - PAYMENT_OVERDUE: active -> overdue com grace_until = agora + carencia (7 dias, Q7). Nos outros
//   estados nao muda nada (trial vencido ja fica somente leitura pelo prazo do teste).
// - PAYMENT_REFUNDED / PAYMENT_CHARGEBACK_REQUESTED / PAYMENT_CHARGEBACK_DISPUTE -> suspended.
// - SUBSCRIPTION_DELETED (da assinatura atual da conta) -> cancelled, com cancelled_at (90 dias
//   de leitura e exportacao, depois purge pelo cron).
// - overdue -> read_only e trial vencido -> read_only sao do cron (M7-T7), nao de evento.
//
// Ordem: cada evento traz a data dele no Asaas (`dateCreated`). Evento que mudaria o status e e
// mais antigo que `accounts.billing_state_at` (o ultimo que mudou o status) fica registrado mas
// nao tem efeito: um OVERDUE atrasado depois de um CONFIRMED mais novo nao rebaixa a conta.
//
// Cobrancas em atraso (revisao M7b, I1): PAYMENT_OVERDUE poe a cobranca em
// `accounts.overdue_payment_ids`; o pagamento dela tira. Saindo de overdue/read_only, PAGO so
// reativa se nao sobrar cobranca em atraso (pagamento antigo de outra cobranca nao reativa), e o
// pagamento de uma cobranca em atraso vale mesmo com data mais antiga (o atraso foi anotado antes).
// PAYMENT_RECEIVED de uma cobranca cujo PAYMENT_CONFIRMED ja foi processado nao tem efeito.
//
// Upgrade pendente (I4): `subscriptions.pending_plan_id` so vira o plano no PAGO de uma cobranca
// com valor >= o preco do plano novo. Downgrade vale na hora (checkout). Sem upgrade pendente, o
// PAGO nao mexe no plano da conta que ja tem um (revisao M8, menor 7).
//
// Idempotencia: `billing_events.event_id` e unico; o mesmo evento ja processado nao tem efeito.
// A linha de uma tentativa que falhou (processed_at nulo) e retomada (revisao M8, I-4).
// Travas (M2-T5): consultiva `billing-account` antes da linha da conta (FOR NO KEY UPDATE).
// Nada de I/O externo aqui: os e-mails saem depois do commit, pelo chamador (`avisos`).
import { lockResource, forNoKeyUpdate } from "../data/locks.mjs";
import { makeId } from "../db.mjs";

export const CARENCIA_DIAS_PADRAO = 7;
export const EVENTOS_PAGO = new Set(["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED"]);
export const EVENTOS_ATRASO = new Set(["PAYMENT_OVERDUE"]);
export const EVENTOS_ESTORNO = new Set(["PAYMENT_REFUNDED", "PAYMENT_CHARGEBACK_REQUESTED", "PAYMENT_CHARGEBACK_DISPUTE"]);
export const EVENTOS_CANCELAMENTO = new Set(["SUBSCRIPTION_DELETED"]);
/**
 * Cobranca que deixa de existir como divida (revisao M8, I-3): sai de `overdue_payment_ids`.
 * PAYMENT_RESTORED reavalia: se a cobranca restaurada esta vencida (`payment.status = OVERDUE`),
 * conta como um PAYMENT_OVERDUE; senao so sai da lista.
 */
export const EVENTOS_REMOVE_ATRASO = new Set(["PAYMENT_DELETED", "PAYMENT_REFUNDED", "PAYMENT_RESTORED"]);
/** Eventos que mexem na fatura em aberto (link e vencimento), sem efeito no status. */
const EVENTOS_FATURA = new Set(["PAYMENT_CREATED", "PAYMENT_UPDATED"]);

const DIA = 86_400_000;

/** Carencia em dias (PULSO_CARENCIA_DIAS, padrao 7 da Q7). */
export function carenciaDias(env = process.env) {
  const n = Number(env.PULSO_CARENCIA_DIAS);
  return Number.isInteger(n) && n >= 0 && n <= 60 ? n : CARENCIA_DIAS_PADRAO;
}

/**
 * Data do evento do Asaas em ISO (UTC). O Asaas manda `dateCreated` como "AAAA-MM-DD HH:mm:ss" no
 * horario de Brasilia (sem fuso, UTC-3 sem horario de verao desde 2019). Sem data legivel, null.
 * @param {any} valor
 */
export function dataDoEvento(valor) {
  const s = String(valor || "").trim();
  if (!s) return null;
  let iso = s;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s)) iso = `${s.replace(" ", "T")}-03:00`;
  else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) iso = `${s}T00:00:00-03:00`;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const texto = (v, max = 200) => (v === undefined || v === null ? null : String(v).slice(0, max) || null);

/**
 * Evento do Asaas normalizado. Lanca (400) se faltar id ou tipo.
 * @param {any} corpo corpo do webhook
 * @param {{agora?: Date}} [opts]
 */
export function normalizarEvento(corpo, { agora = new Date() } = {}) {
  const c = corpo && typeof corpo === "object" ? corpo : {};
  const eventId = texto(c.id);
  const tipo = texto(c.event, 80);
  if (!eventId || !tipo || !/^[A-Z_]{3,80}$/.test(tipo)) {
    throw Object.assign(new Error("Evento sem id ou tipo."), { status: 400, code: "INVALID_EVENT" });
  }
  const p = c.payment && typeof c.payment === "object" ? c.payment : null;
  const s = c.subscription && typeof c.subscription === "object" ? c.subscription : null;
  return {
    eventId,
    tipo,
    eventAt: dataDoEvento(c.dateCreated) || agora.toISOString(),
    paymentId: texto(p?.id),
    subscriptionId: texto(p?.subscription) || texto(s?.id),
    customerId: texto(p?.customer) || texto(s?.customer),
    externalReference: texto(p?.externalReference) || texto(s?.externalReference),
    invoiceUrl: texto(p?.invoiceUrl, 500),
    dueDate: texto(p?.dueDate, 20),
    valor: p?.value ?? null,
    statusCobranca: texto(p?.status, 40),
  };
}

/**
 * A conta esta presa so pelo atraso (e sai dele quando a lista de cobrancas em atraso esvazia)?
 * overdue, ou somente leitura vinda da carencia vencida (grace_until preenchido). Somente leitura
 * pelo fim do teste nao (grace_until nulo), nem suspensa ou cancelada.
 */
export function saiDoAtraso(conta) {
  return conta.status === "overdue" || (conta.status === "read_only" && Boolean(conta.grace_until));
}

/**
 * Transicao pura (sem banco): o que o evento faz com a conta.
 * @param {{status: string, billing_state_at?: string|null}} conta
 * @param {{tipo: string, eventAt: string, daAssinaturaAtual?: boolean}} ev
 * @param {{agora?: Date, carencia?: number}} [opts]
 * @returns {{aplicar: boolean, para: string, motivo: string, set: Record<string, any>}}
 */
export const MOTIVO_FORA_DE_ORDEM = "evento mais antigo que o ultimo aplicado";

export function transicao(conta, ev, { agora = new Date(), carencia = CARENCIA_DIAS_PADRAO } = {}) {
  const de = conta.status;
  const nada = (motivo) => ({ aplicar: false, para: de, motivo, set: {} });
  const mexeNoStatus = EVENTOS_PAGO.has(ev.tipo) || EVENTOS_ATRASO.has(ev.tipo) || EVENTOS_ESTORNO.has(ev.tipo) || EVENTOS_CANCELAMENTO.has(ev.tipo);
  if (!mexeNoStatus) return nada("evento sem efeito no status");
  if ((EVENTOS_PAGO.has(ev.tipo) || EVENTOS_ATRASO.has(ev.tipo)) && ev.pagamentoJaProcessado) return nada("pagamento desta cobranca ja processado");
  // O pagamento de uma cobranca que esta em atraso vale qualquer que seja a data dele.
  const quita = EVENTOS_PAGO.has(ev.tipo) && ev.quitaAtraso;
  if (!quita && conta.billing_state_at && ev.eventAt < conta.billing_state_at) return nada(MOTIVO_FORA_DE_ORDEM);
  if (de === "cancelled") return nada("conta cancelada (estado final)");
  const marca = { billing_state_at: quita && conta.billing_state_at && ev.eventAt < conta.billing_state_at ? conta.billing_state_at : ev.eventAt };

  if (EVENTOS_PAGO.has(ev.tipo)) {
    if (de === "suspended") return nada("conta suspensa: so o superadmin reativa");
    if ((de === "overdue" || de === "read_only") && Number(ev.atrasosRestantes || 0) > 0) {
      return nada(quita ? "ainda ha outra cobranca em atraso" : "pagamento de cobranca que nao esta em atraso; ha cobranca em atraso");
    }
    return { aplicar: true, para: "active", motivo: "pagamento confirmado", set: { status: "active", grace_until: null, ...marca } };
  }
  if (EVENTOS_ATRASO.has(ev.tipo)) {
    if (de !== "active") return nada(`atraso com a conta em ${de}: sem efeito`);
    const grace = new Date(agora.getTime() + carencia * DIA).toISOString();
    return { aplicar: true, para: "overdue", motivo: "pagamento em atraso", set: { status: "overdue", grace_until: grace, ...marca } };
  }
  if (EVENTOS_ESTORNO.has(ev.tipo)) {
    if (de === "suspended") return nada("conta ja suspensa");
    return { aplicar: true, para: "suspended", motivo: "estorno ou chargeback", set: { status: "suspended", ...marca } };
  }
  // Cancelamento: so o da assinatura atual (trocar de assinatura nao cancela a conta).
  if (!ev.daAssinaturaAtual) return nada("cancelamento de assinatura que nao e a atual");
  return {
    aplicar: true,
    para: "cancelled",
    motivo: "assinatura cancelada",
    set: { status: "cancelled", grace_until: null, cancelled_at: agora.toISOString(), ...marca },
  };
}

/** Lista de cobrancas em atraso da conta (JSON em TEXT; lixo vira lista vazia). */
export function lerAtrasos(json) {
  try {
    const v = JSON.parse(json || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : [];
  } catch {
    return [];
  }
}

/** Valor em centavos do evento (o Asaas manda reais). */
const centavos = (valor) => (typeof valor === "number" && Number.isFinite(valor) ? Math.round(valor * 100) : null);

/** Assinatura atual da conta: a mais nova que nao foi cancelada. */
export async function assinaturaAtual(db, accountId) {
  return db.one(
    "SELECT * FROM subscriptions WHERE account_id = ? AND status <> 'cancelled' ORDER BY created_at DESC, id DESC LIMIT 1",
    [accountId],
  );
}

/** Prazo do teste quando o superadmin reativa uma conta que nada cobra (revisao M11, contas M1). */
export const DIAS_TESTE_REATIVACAO = 7;

/**
 * Revisao M11 (contas M1): a conta tem assinatura viva no Asaas (criada la e nao cancelada)? Sem
 * ela, nenhum evento nem cron volta a cobrar a conta: reativar ou forcar `active` vira teste com
 * prazo, nao `active` sem fim.
 * @param {import("../data/types.mjs").Db} db
 * @param {string} accountId
 */
export async function temAssinaturaViva(db, accountId) {
  return Boolean(
    await db.one("SELECT 1 AS ok FROM subscriptions WHERE account_id = ? AND asaas_subscription_id IS NOT NULL AND status <> 'cancelled' LIMIT 1", [accountId]),
  );
}

/**
 * Conta do evento: pela assinatura do Asaas, depois pelo cliente, depois pela referencia externa
 * (o id da conta que o checkout manda). Leitura sem trava (a trava vem depois, pela conta).
 */
async function contaDoEvento(db, ev) {
  let sub = null;
  if (ev.subscriptionId) sub = await db.one("SELECT * FROM subscriptions WHERE asaas_subscription_id = ?", [ev.subscriptionId]);
  if (sub) return { accountId: sub.account_id, sub };
  if (ev.customerId) {
    const a = await db.one("SELECT id FROM accounts WHERE asaas_customer_id = ?", [ev.customerId]);
    if (a) return { accountId: a.id, sub: null };
  }
  if (ev.externalReference) {
    // Assinatura nova leva o id da reserva (revisao M7b, I3); as antigas, o id da conta.
    const reserva = await db.one("SELECT * FROM subscriptions WHERE id = ?", [ev.externalReference]);
    if (reserva) return { accountId: reserva.account_id, sub: reserva.asaas_subscription_id && reserva.asaas_subscription_id !== ev.subscriptionId ? null : reserva };
    const a = await db.one("SELECT id FROM accounts WHERE id = ?", [ev.externalReference]);
    if (a) return { accountId: a.id, sub: null };
  }
  return { accountId: null, sub: null };
}

/**
 * Processa um evento do Asaas (normalizado). Tudo numa tx: grava o evento (unico), aplica a
 * transicao e atualiza a assinatura. Devolve o resultado e os avisos por e-mail a mandar depois.
 * @param {import("../data/types.mjs").Db} db
 * @param {ReturnType<typeof normalizarEvento>} ev
 * @param {{agora?: Date, carencia?: number, payload?: any, provider?: string}} [opts]
 * @returns {Promise<{duplicado?: boolean, contaDesconhecida?: boolean, accountId?: string, aplicado?: boolean, de?: string, para?: string, motivo?: string, avisos: Array<{tipo: string, accountId: string}>}>}
 */
export async function processarEvento(db, ev, { agora = new Date(), carencia = CARENCIA_DIAS_PADRAO, payload = {}, provider = "asaas", descartarForaDeOrdem = false } = {}) {
  const { accountId, sub } = await contaDoEvento(db, ev);
  // Cobranca restaurada ja vencida (I-3): para status e lista, vale como PAYMENT_OVERDUE.
  const restauradaVencida = ev.tipo === "PAYMENT_RESTORED" && ev.statusCobranca === "OVERDUE";
  const tipoEfetivo = restauradaVencida ? "PAYMENT_OVERDUE" : ev.tipo;
  return db.tx(async (tx) => {
    if (accountId) await lockResource(tx, "billing-account", accountId);
    const agoraIso = agora.toISOString();
    // Revisao M8 (I-4): linha de uma tentativa que falhou (processed_at nulo) e retomada; so o
    // evento ja processado e duplicado. Concorrentes esperam a trava da linha e, depois do
    // commit do outro, veem processed_at preenchido (duplicado).
    const ins = await tx.run(
      `INSERT INTO billing_events (id, provider, event_id, type, account_id, payment_id, payload_json, event_at, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (event_id) DO UPDATE SET account_id = excluded.account_id, payment_id = excluded.payment_id, event_at = excluded.event_at
       WHERE billing_events.processed_at IS NULL`,
      [makeId("bev"), provider, ev.eventId, ev.tipo, accountId, ev.paymentId || null, payloadParaGravar(payload), ev.eventAt, agoraIso],
    );
    if (!ins.changes) return { duplicado: true, avisos: [] };
    // `error` guarda o problema (conta desconhecida) ou, sem efeito no status, o porque.
    const fechar = (nota) => tx.run("UPDATE billing_events SET processed_at = ?, error = ? WHERE event_id = ?", [agoraIso, nota, ev.eventId]);

    if (!accountId) {
      await fechar("conta desconhecida");
      return { contaDesconhecida: true, avisos: [] };
    }
    const conta = await tx.one(`SELECT * FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [accountId]);
    if (!conta) {
      await fechar("conta desconhecida");
      return { contaDesconhecida: true, avisos: [] };
    }
    const atual = await assinaturaAtual(tx, accountId);
    const daAssinaturaAtual = Boolean(sub && atual && sub.id === atual.id);
    const pago = EVENTOS_PAGO.has(tipoEfetivo);
    const atraso = EVENTOS_ATRASO.has(tipoEfetivo);
    const removeAtraso = !restauradaVencida && EVENTOS_REMOVE_ATRASO.has(ev.tipo);
    // Esta cobranca ja foi paga (outro evento de pagamento dela ja processado)?
    const jaPaga =
      (pago || atraso) && ev.paymentId
        ? Boolean(
            await tx.one(
              `SELECT 1 AS ok FROM billing_events WHERE payment_id = ? AND type IN ('PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED') AND event_id <> ? AND processed_at IS NOT NULL LIMIT 1`,
              [ev.paymentId, ev.eventId],
            ),
          )
        : false;
    const atrasos = lerAtrasos(conta.overdue_payment_ids);
    const quitaAtraso = pago && Boolean(ev.paymentId) && atrasos.includes(ev.paymentId);
    const restantes = pago && ev.paymentId ? atrasos.filter((x) => x !== ev.paymentId) : atrasos;
    let t = transicao(conta, { ...ev, tipo: tipoEfetivo, daAssinaturaAtual, pagamentoJaProcessado: jaPaga, quitaAtraso, atrasosRestantes: restantes.length }, { agora, carencia });

    // Reconciliacao (I2): evento descartado so pela ordem nao queima o id (amanha tenta de novo).
    if (descartarForaDeOrdem && !t.aplicar && t.motivo === MOTIVO_FORA_DE_ORDEM) {
      await tx.run("DELETE FROM billing_events WHERE event_id = ?", [ev.eventId]);
      return { foraDeOrdem: true, accountId, aplicado: false, de: conta.status, para: conta.status, motivo: t.motivo, avisos: [] };
    }

    const subAlvo = sub || atual;
    // Upgrade pendente: so o PAGO de uma cobranca com o valor novo (ou mais) promove o plano.
    let promover = null;
    if (pago && !jaPaga && subAlvo?.pending_plan_id && t.aplicar) {
      const plano = await tx.one("SELECT price_cents FROM plans WHERE id = ?", [subAlvo.pending_plan_id]);
      const v = centavos(ev.valor);
      if (plano && v !== null && v >= Number(plano.price_cents || 0)) promover = subAlvo.pending_plan_id;
    }

    // Cobrancas em atraso da conta.
    let novosAtrasos = atrasos;
    if (pago && !jaPaga && ev.paymentId) novosAtrasos = restantes;
    else if (atraso && !jaPaga && ev.paymentId && conta.status !== "cancelled" && !atrasos.includes(ev.paymentId)) novosAtrasos = [...atrasos, ev.paymentId].slice(-50);
    else if (removeAtraso && ev.paymentId && atrasos.includes(ev.paymentId)) {
      // Apagada, estornada ou restaurada em dia (I-3): a cobranca deixa de prender a conta.
      novosAtrasos = atrasos.filter((x) => x !== ev.paymentId);
      // Era a ultima: a conta presa so pelo atraso volta a ativa (estorno segue suspendendo).
      if (!t.aplicar && ev.tipo !== "PAYMENT_REFUNDED" && !novosAtrasos.length && saiDoAtraso(conta)) {
        const marca = conta.billing_state_at && conta.billing_state_at > ev.eventAt ? conta.billing_state_at : ev.eventAt;
        t = { aplicar: true, para: "active", motivo: "a cobranca em atraso deixou de existir", set: { status: "active", grace_until: null, billing_state_at: marca } };
      }
    }
    const setConta = t.aplicar ? { ...t.set } : {};
    if (novosAtrasos !== atrasos) setConta.overdue_payment_ids = JSON.stringify(novosAtrasos);
    if (pago && t.aplicar && t.para === "active") {
      // Pagou (revisao M8, menor 7): o upgrade promovido passa a valer; sem upgrade, a conta
      // mantem o plano dela (o sob medida do superadmin nao e revertido) e so a conta sem plano
      // (primeira assinatura) recebe o plano da assinatura.
      const planoConta = promover || (conta.plan_id ? null : subAlvo?.plan_id);
      if (planoConta) setConta.plan_id = planoConta;
    }
    if (Object.keys(setConta).length) {
      setConta.updated_at = agoraIso;
      const cols = Object.keys(setConta);
      await tx.run(`UPDATE accounts SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => setConta[c]), accountId]);
    }

    // Assinatura: status e fatura em aberto (mesmo sem efeito no status da conta).
    if (subAlvo) {
      const s = {};
      if (pago && !jaPaga) {
        if (subAlvo.status !== "cancelled" && t.aplicar) s.status = "active";
        if (!ev.paymentId || ev.paymentId === subAlvo.last_payment_id) s.invoice_url = null;
        if (promover) {
          s.plan_id = promover;
          s.pending_plan_id = null;
        }
      } else if (atraso && subAlvo.status === "active" && t.aplicar) {
        s.status = "overdue";
      } else if (removeAtraso && t.aplicar && t.para === "active" && subAlvo.status === "overdue") {
        s.status = "active";
      } else if (EVENTOS_CANCELAMENTO.has(ev.tipo) && sub && sub.status !== "cancelled") {
        s.status = "cancelled";
        s.cancelled_at = agoraIso;
      }
      if ((EVENTOS_FATURA.has(ev.tipo) || atraso) && ev.invoiceUrl && /^https:\/\//.test(ev.invoiceUrl)) {
        s.invoice_url = ev.invoiceUrl;
        if (ev.dueDate) s.next_due_date = ev.dueDate;
        if (ev.paymentId) s.last_payment_id = ev.paymentId;
      }
      if (Object.keys(s).length) {
        s.updated_at = agoraIso;
        const cols = Object.keys(s);
        await tx.run(`UPDATE subscriptions SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => s[c]), subAlvo.id]);
      }
    }

    await fechar(t.aplicar ? null : `sem efeito: ${t.motivo}`.slice(0, 300));
    const avisos = t.aplicar && t.para === "overdue" ? [{ tipo: "pagamento-atrasado", accountId }] : [];
    return { accountId, aplicado: t.aplicar, de: conta.status, para: t.para, motivo: t.motivo, avisos, planoPromovido: promover };
  });
}

/** SQLSTATE de erro transitorio do Postgres (vale tentar de novo). */
const SQLSTATE_TRANSITORIO = new Set(["40001", "40P01", "53300", "53400", "55P03", "57014", "57P01", "57P02", "57P03"]);

/**
 * O erro e transitorio (conexao, deadlock, serializacao, conexoes demais, tempo esgotado)? O
 * webhook responde 503 para o Asaas reenviar; erro de dados segue 200 registrado (revisao M8, I-4).
 * @param {any} e
 */
export function erroTransitorio(e) {
  if (!e) return false;
  const code = String(e.code || "");
  if (SQLSTATE_TRANSITORIO.has(code) || /^08/.test(code)) return true;
  if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN"].includes(code)) return true;
  return /timeout|timed out|connection terminated|too many clients|connection refused|could not connect/i.test(String(e.message || ""));
}

const LIMITE_PAYLOAD = 20_000;

/**
 * Payload para `billing_events.payload_json` (revisao M7b, Minor 6): JSON valido sempre; grande
 * demais vira `{truncated: true, ...campos principais}` em vez de um JSON cortado no meio.
 */
export function payloadParaGravar(payload) {
  let json;
  try {
    json = JSON.stringify(payload ?? {});
  } catch {
    json = "{}";
  }
  if (json.length <= LIMITE_PAYLOAD) return json;
  const p = payload && typeof payload === "object" ? payload : {};
  const pay = p.payment && typeof p.payment === "object" ? p.payment : null;
  const sb = p.subscription && typeof p.subscription === "object" ? p.subscription : null;
  const curto = (v) => (v === undefined || v === null ? undefined : typeof v === "number" || typeof v === "boolean" ? v : String(v).slice(0, 200));
  const escolher = (o, campos) => (o ? Object.fromEntries(campos.map((c) => [c, curto(o[c])]).filter(([, v]) => v !== undefined)) : undefined);
  return JSON.stringify({
    truncated: true,
    id: curto(p.id),
    event: curto(p.event),
    dateCreated: curto(p.dateCreated),
    payment: escolher(pay, ["id", "status", "value", "subscription", "customer", "dueDate", "billingType", "externalReference"]),
    subscription: escolher(sb, ["id", "status", "customer", "value", "externalReference"]),
  });
}
