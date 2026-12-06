import express from "express";
import { createActiveClinicMiddleware, createRequireAuth } from "./auth.mjs";
import { makeId, safeJsonParse } from "./db.mjs";
import { audit } from "./security.mjs";
import { createProblemasRouter } from "./problemas.mjs";
import { generatePixQr, makePixTxid } from "./pix.mjs";
import { hasAccess } from "./auth.mjs";
import { forNoKeyUpdate, forUpdate, lockResource } from "./data/locks.mjs";

/*
 * Gestão do dono: relatório do mês e contratos.
 * - Contrato de paciente: pacote ou plano. Ao ativar, as parcelas entram no Financeiro.
 * - Contrato com convênio, prefeitura ou empresa: tabela de preço por serviço, teto e
 *   produção do mês (atendimentos marcados "pago por" este contrato).
 */

export function ensureGestaoSchema(raw) {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS contracts (
      id TEXT PRIMARY KEY,
      clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      number TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      patient_id TEXT DEFAULT NULL REFERENCES patients(id) ON DELETE SET NULL,
      proposal_id TEXT DEFAULT NULL REFERENCES proposals(id) ON DELETE SET NULL,
      client_type TEXT NOT NULL DEFAULT '',
      client_name TEXT NOT NULL DEFAULT '',
      client_doc TEXT NOT NULL DEFAULT '',
      client_contact TEXT NOT NULL DEFAULT '',
      client_email TEXT NOT NULL DEFAULT '',
      client_phone TEXT NOT NULL DEFAULT '',
      items_json TEXT NOT NULL DEFAULT '[]',
      total_cents INTEGER NOT NULL DEFAULT 0,
      installments INTEGER NOT NULL DEFAULT 1,
      first_due_date TEXT DEFAULT NULL,
      method TEXT NOT NULL DEFAULT 'pix',
      monthly_cap_cents INTEGER NOT NULL DEFAULT 0,
      billing_day INTEGER NOT NULL DEFAULT 10,
      starts_on TEXT NOT NULL,
      ends_on TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'rascunho',
      terms TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      activated_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_contracts_clinic ON contracts(clinic_id, status);
  `);
  addColumn(raw, "transactions", "contract_id", "TEXT DEFAULT NULL");
  addColumn(raw, "appointments", "contract_id", "TEXT DEFAULT NULL");
}

function addColumn(raw, table, col, def) {
  if (!raw.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) {
    raw.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
}

const KINDS = new Set(["paciente", "convenio"]);
const CLIENT_TYPES = new Set(["convenio", "prefeitura", "empresa"]);
const STATUSES = new Set(["rascunho", "ativo", "encerrado", "cancelado"]);
const METHODS = new Set(["pix", "cartao_credito", "cartao_debito", "boleto", "dinheiro", "transferencia"]);

const fail = (status, error, code) => Object.assign(new Error(error), { status, code });

/** Hoje em São Paulo, AAAA-MM-DD. */
function today() {
  return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const base = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  base.setUTCDate(Math.min(d, last));
  return base.toISOString().slice(0, 10);
}

/** Soma (ou subtrai) dias de uma data AAAA-MM-DD. */
export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/**
 * Faixa [início, fim) em UTC (ISO) de um mês civil de São Paulo (UTC-3, sem horário de verão).
 * Substitui `substr(datetime(created_at, '-3 hours'), 1, 7) = ?`, que não existe no Postgres:
 * created_at é ISO em UTC, então a comparação de texto equivale à de instantes.
 */
export function monthRangeSp(month) {
  return [`${month}-01T03:00:00.000Z`, `${addMonths(`${month}-01`, 1).slice(0, 7)}-01T03:00:00.000Z`];
}

const validDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
const validMonth = (v) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(String(v || "")) ? String(v) : null);
const cents = (v) => Math.max(0, Math.round(Number(v) || 0));
const clip = (v, n) => String(v ?? "").trim().slice(0, n);

function prevMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

function monthLabel(month) {
  const nomes = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  const [y, m] = month.split("-").map(Number);
  return `${nomes[m - 1]} de ${y}`;
}

const brl = (c) => (c / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

// ---------------------------------------------------------------- Relatório do mês

/** Números de um mês. Atendimento conta pelo dia marcado; dinheiro recebido conta pelo dia em que entrou. */
export async function buildMonthReport(db, clinicId, month) {
  const appts = await db.all(`
      SELECT a.id, a.status, a.kind, a.starts_at, a.price_cents, a.professional_id, a.service_id, a.patient_id, a.contract_id,
             s.name AS service_name, ct.client_name AS contract_title, ct.items_json AS contract_items
      FROM appointments a
      LEFT JOIN services s ON s.id = a.service_id
      LEFT JOIN contracts ct ON ct.id = a.contract_id
      WHERE a.clinic_id = ? AND substr(a.starts_at, 1, 7) = ? AND a.kind != 'block' AND a.status != 'blocked'
    `, [clinicId, month]);

  const tx = await db.all(`
      SELECT type, status, category, amount_cents, professional_id, due_date, paid_at
      FROM transactions
      WHERE clinic_id = ? AND status != 'cancelled'
        AND (substr(COALESCE(paid_at, due_date), 1, 7) = ? OR (status = 'pending' AND substr(due_date, 1, 7) <= ?))
    `, [clinicId, month, month]);

  const profs = await db.all("SELECT id, name, role, commission_pct, active FROM professionals WHERE clinic_id = ?", [clinicId]);

  const s = {
    scheduled: appts.length,
    completed: 0,
    noShow: 0,
    cancelled: 0,
    open: 0,
    producedCents: 0,
    receivedCents: 0,
    receivablePendingCents: 0,
    overdueCents: 0,
    expensesCents: 0,
    expensesPendingCents: 0,
    payoutCents: 0,
    newPatients: 0,
    patientsSeen: 0,
  };

  const byProf = new Map(profs.map((p) => [p.id, { professionalId: p.id, name: p.name, role: p.role, active: Boolean(p.active), commissionPct: Number(p.commission_pct || 0), scheduled: 0, completed: 0, noShow: 0, cancelled: 0, producedCents: 0, receivedCents: 0, payoutCents: 0 }]));
  const byService = new Map();
  const byPayer = new Map();
  const days = new Map();
  const seen = new Set();

  const contractPrice = (a) => {
    if (!a.contract_id) return Number(a.price_cents || 0);
    const items = safeJsonParse(a.contract_items, []);
    const it = items.find((i) => i.serviceId && i.serviceId === a.service_id);
    return it ? cents(it.unitCents) : Number(a.price_cents || 0);
  };

  for (const a of appts) {
    const p = byProf.get(a.professional_id);
    if (p) p.scheduled += 1;
    const day = a.starts_at.slice(0, 10);
    const d = days.get(day) || { date: day, completed: 0, noShow: 0 };
    days.set(day, d);
    if (a.status === "completed") {
      const value = contractPrice(a);
      s.completed += 1;
      s.producedCents += value;
      d.completed += 1;
      if (a.patient_id) seen.add(a.patient_id);
      if (p) {
        p.completed += 1;
        p.producedCents += value;
      }
      const sk = a.service_id || "_";
      const sv = byService.get(sk) || { serviceId: a.service_id, name: a.service_name || "Sem serviço", completed: 0, producedCents: 0 };
      sv.completed += 1;
      sv.producedCents += value;
      byService.set(sk, sv);
      const pk = a.contract_id || "_particular";
      const py = byPayer.get(pk) || { contractId: a.contract_id || null, name: a.contract_id ? a.contract_title : "Particular", completed: 0, producedCents: 0 };
      py.completed += 1;
      py.producedCents += value;
      byPayer.set(pk, py);
    } else if (a.status === "no_show") {
      s.noShow += 1;
      d.noShow += 1;
      if (p) p.noShow += 1;
    } else if (a.status === "cancelled") {
      s.cancelled += 1;
      if (p) p.cancelled += 1;
    } else {
      s.open += 1;
    }
  }
  s.patientsSeen = seen.size;

  const endOfMonth = addMonths(`${month}-01`, 1);
  const now = today();
  for (const t of tx) {
    const amt = Number(t.amount_cents || 0);
    const when = String(t.paid_at || t.due_date || "").slice(0, 7);
    if (t.type === "income") {
      if (t.status === "paid" && when === month) {
        s.receivedCents += amt;
        const p = t.professional_id && byProf.get(t.professional_id);
        if (p) p.receivedCents += amt;
      } else if (t.status === "pending") {
        const due = String(t.due_date || "").slice(0, 10);
        if (due.slice(0, 7) === month) s.receivablePendingCents += amt;
        if (due < now && due < endOfMonth) s.overdueCents += amt;
      }
    } else if (t.type === "expense") {
      if (t.status === "paid" && when === month) s.expensesCents += amt;
      else if (t.status === "pending" && String(t.due_date || "").slice(0, 7) === month) s.expensesPendingCents += amt;
    }
  }

  for (const p of byProf.values()) {
    p.payoutCents = Math.round((p.receivedCents * p.commissionPct) / 100);
    s.payoutCents += p.payoutCents;
  }

  const [monthStart, monthEnd] = monthRangeSp(month);
  s.newPatients = Number(
    (await db.one("SELECT COUNT(*) AS n FROM patients WHERE clinic_id = ? AND created_at >= ? AND created_at < ?", [clinicId, monthStart, monthEnd]))?.n || 0,
  );

  const decided = s.completed + s.noShow;
  return {
    month,
    label: monthLabel(month),
    summary: {
      ...s,
      noShowRate: decided ? Math.round((s.noShow / decided) * 1000) / 10 : 0,
      avgTicketCents: s.completed ? Math.round(s.producedCents / s.completed) : 0,
      resultCents: s.receivedCents - s.expensesCents - s.payoutCents,
    },
    byProfessional: [...byProf.values()]
      .filter((p) => p.active || p.scheduled || p.receivedCents)
      .map((p) => ({ ...p, noShowRate: p.completed + p.noShow ? Math.round((p.noShow / (p.completed + p.noShow)) * 1000) / 10 : 0 }))
      .sort((a, b) => b.completed - a.completed || a.name.localeCompare(b.name)),
    byService: [...byService.values()].sort((a, b) => b.producedCents - a.producedCents),
    byPayer: [...byPayer.values()].sort((a, b) => b.producedCents - a.producedCents),
    daily: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

// ---------------------------------------------------------------- Contratos

async function nextNumber(db, clinicId) {
  const year = today().slice(0, 4);
  const rows = await db.all("SELECT number FROM contracts WHERE clinic_id = ? AND number LIKE ?", [clinicId, `CT-${year}-%`]);
  const max = rows.reduce((m, r) => Math.max(m, Number(String(r.number).split("-")[2]) || 0), 0);
  return `CT-${year}-${String(max + 1).padStart(3, "0")}`;
}

async function cleanItems(db, clinicId, raw, kind) {
  const list = Array.isArray(raw) ? raw : [];
  const services = new Map((await db.all("SELECT id, name, price_cents, sigtap_code FROM services WHERE clinic_id = ?", [clinicId])).map((s) => [s.id, s]));
  const out = [];
  for (const it of list.slice(0, 60)) {
    const sid = clip(it?.serviceId, 80);
    const svc = sid ? services.get(sid) : null;
    if (sid && !svc) throw fail(400, "Um dos serviços não é desta clínica.", "INVALID_SERVICE");
    const name = clip(it?.name, 160) || svc?.name || "";
    if (!name) continue;
    out.push({
      serviceId: svc ? svc.id : null,
      name,
      sigtapCode: svc?.sigtap_code || "",
      qty: kind === "paciente" ? Math.min(999, Math.max(1, Math.round(Number(it?.qty) || 1))) : 1,
      unitCents: cents(it?.unitCents ?? svc?.price_cents ?? 0),
    });
  }
  return out;
}

async function sessionsUsage(db, c) {
  if (c.kind !== "paciente" || !c.patient_id) return null;
  const items = safeJsonParse(c.items_json, []);
  const ids = items.map((i) => i.serviceId).filter(Boolean);
  const total = items.filter((i) => i.serviceId).reduce((n, i) => n + Number(i.qty || 0), 0);
  if (!ids.length) return { total: 0, used: 0 };
  const marks = ids.map(() => "?").join(",");
  const end = c.ends_on || "9999-12-31";
  const used = Number(
    (await db.one(`
        SELECT COUNT(*) AS n FROM appointments
        WHERE clinic_id = ? AND patient_id = ? AND status = 'completed' AND service_id IN (${marks})
          AND substr(starts_at, 1, 10) >= ? AND substr(starts_at, 1, 10) <= ?
      `, [c.clinic_id, c.patient_id, ...ids, c.starts_on, end]))?.n || 0,
  );
  return { total, used: Math.min(used, total || used), done: used };
}

async function production(db, c, month) {
  if (c.kind !== "convenio") return null;
  const items = safeJsonParse(c.items_json, []);
  const price = new Map(items.filter((i) => i.serviceId).map((i) => [i.serviceId, cents(i.unitCents)]));
  const rows = await db.all(`
      SELECT a.id, a.starts_at, a.status, a.price_cents, a.service_id, s.name AS service_name, p.name AS patient_name, pr.name AS professional_name
      FROM appointments a
      LEFT JOIN services s ON s.id = a.service_id
      LEFT JOIN patients p ON p.id = a.patient_id
      LEFT JOIN professionals pr ON pr.id = a.professional_id
      WHERE a.clinic_id = ? AND a.contract_id = ? AND substr(a.starts_at, 1, 7) = ?
      ORDER BY a.starts_at
    `, [c.clinic_id, c.id, month]);
  const list = rows.map((r) => ({
    appointmentId: r.id,
    date: r.starts_at,
    status: r.status,
    patientName: r.patient_name || "",
    professionalName: r.professional_name || "",
    serviceName: r.service_name || "",
    valueCents: price.has(r.service_id) ? price.get(r.service_id) : Number(r.price_cents || 0),
    inTable: price.has(r.service_id),
  }));
  const done = list.filter((r) => r.status === "completed");
  const totalCents = done.reduce((n, r) => n + r.valueCents, 0);
  const billed = c.monthly_cap_cents > 0 ? Math.min(totalCents, c.monthly_cap_cents) : totalCents;
  const charge = await db.one("SELECT id, amount_cents, status FROM transactions WHERE contract_id = ? AND clinic_id = ? AND category = 'convenio' AND substr(due_date, 1, 7) = ? AND status != 'cancelled' LIMIT 1", [c.id, c.clinic_id, addMonths(`${month}-01`, 1).slice(0, 7)]);
  return {
    month,
    label: monthLabel(month),
    appointments: list,
    completed: done.length,
    totalCents,
    billableCents: billed,
    overCapCents: totalCents - billed,
    charge: charge ? { id: charge.id, amountCents: charge.amount_cents, status: charge.status } : null,
  };
}

async function formatContract(db, c, { month, detail = false } = {}) {
  const patient = c.patient_id ? await db.one("SELECT id, name, cpf, phone, email FROM patients WHERE id = ? AND clinic_id = ?", [c.patient_id, c.clinic_id]) : null;
  const installments = await db.all("SELECT id, description, amount_cents, due_date, status, paid_at FROM transactions WHERE contract_id = ? AND clinic_id = ? AND category != 'convenio' ORDER BY due_date", [c.id, c.clinic_id]);
  const paid = installments.filter((t) => t.status === "paid").reduce((n, t) => n + t.amount_cents, 0);
  const out = {
    id: c.id,
    number: c.number,
    kind: c.kind,
    title: c.title,
    status: c.status,
    patientId: c.patient_id,
    patientName: patient?.name || "",
    proposalId: c.proposal_id,
    clientType: c.client_type,
    clientName: c.client_name,
    clientDoc: c.client_doc,
    clientContact: c.client_contact,
    clientEmail: c.client_email,
    clientPhone: c.client_phone,
    items: safeJsonParse(c.items_json, []),
    totalCents: c.total_cents,
    installments: c.installments,
    firstDueDate: c.first_due_date,
    method: c.method,
    monthlyCapCents: c.monthly_cap_cents,
    billingDay: c.billing_day,
    startsOn: c.starts_on,
    endsOn: c.ends_on,
    terms: c.terms,
    notes: c.notes,
    activatedAt: c.activated_at,
    createdAt: c.created_at,
    paidCents: paid,
    sessions: await sessionsUsage(db, c),
    expired: Boolean(c.ends_on && c.ends_on < today() && c.status === "ativo"),
  };
  if (detail) {
    out.patient = patient ? { id: patient.id, name: patient.name, cpf: patient.cpf, phone: patient.phone, email: patient.email } : null;
    out.schedule = installments.map((t) => ({ id: t.id, description: t.description, amountCents: t.amount_cents, dueDate: t.due_date, status: t.status, paidAt: t.paid_at }));
    out.production = await production(db, c, month || today().slice(0, 7));
  } else if (c.kind === "convenio") {
    const p = await production(db, c, today().slice(0, 7));
    out.monthCompleted = p.completed;
    out.monthTotalCents = p.totalCents;
  }
  return out;
}

async function readBody(db, clinic, body, current) {
  const kind = current ? current.kind : clip(body.kind, 20);
  if (!KINDS.has(kind)) throw fail(400, "Escolha o tipo: paciente ou convênio.", "INVALID_KIND");
  const pick = (k, fallback) => (body[k] !== undefined ? body[k] : fallback);

  const title = clip(pick("title", current?.title), 180);
  if (title.length < 3) throw fail(400, "Dê um nome ao contrato (ex.: Pacote 10 sessões de fisioterapia).", "INVALID_TITLE");

  let patientId = current?.patient_id || null;
  let proposalId = current?.proposal_id || null;
  if (kind === "paciente") {
    if (body.patientId !== undefined) {
      const p = await db.one("SELECT id FROM patients WHERE id = ? AND clinic_id = ?", [clip(body.patientId, 80), clinic.id]);
      if (!p) throw fail(400, "Escolha o paciente do contrato.", "INVALID_PATIENT");
      patientId = p.id;
    }
    if (!patientId) throw fail(400, "Escolha o paciente do contrato.", "INVALID_PATIENT");
    if (body.proposalId !== undefined) {
      if (!body.proposalId) proposalId = null;
      else {
        const pr = await db.one("SELECT id FROM proposals WHERE id = ? AND clinic_id = ? AND patient_id = ?", [clip(body.proposalId, 80), clinic.id, patientId]);
        if (!pr) throw fail(400, "A proposta não é deste paciente.", "INVALID_PROPOSAL");
        proposalId = pr.id;
      }
    }
  }

  const clientType = kind === "convenio" ? clip(pick("clientType", current?.client_type || "convenio"), 20) : "";
  if (kind === "convenio" && !CLIENT_TYPES.has(clientType)) throw fail(400, "Tipo de cliente inválido.", "INVALID_CLIENT_TYPE");
  const clientName = kind === "convenio" ? clip(pick("clientName", current?.client_name), 160) : "";
  if (kind === "convenio" && clientName.length < 2) throw fail(400, "Informe o nome do convênio, prefeitura ou empresa.", "INVALID_CLIENT");

  const items = body.items !== undefined ? await cleanItems(db, clinic.id, body.items, kind) : safeJsonParse(current?.items_json, []);
  if (kind === "convenio" && !items.length) throw fail(400, "Coloque ao menos um serviço na tabela de preços.", "INVALID_ITEMS");

  const itemsSum = items.reduce((n, i) => n + i.qty * i.unitCents, 0);
  const totalCents = kind === "paciente" ? cents(pick("totalCents", current ? current.total_cents : itemsSum)) : 0;
  if (kind === "paciente" && totalCents <= 0) throw fail(400, "O valor do contrato precisa ser maior que zero.", "INVALID_AMOUNT");

  const startsOn = validDate(pick("startsOn", current?.starts_on || today()));
  if (!startsOn) throw fail(400, "Data de início inválida.", "INVALID_DATE");
  const rawEnd = pick("endsOn", current?.ends_on || null);
  const endsOn = rawEnd ? validDate(rawEnd) : null;
  if (rawEnd && !endsOn) throw fail(400, "Data de fim inválida.", "INVALID_DATE");
  if (endsOn && endsOn < startsOn) throw fail(400, "O fim do contrato vem antes do início.", "INVALID_DATE");

  const installments = kind === "paciente" ? Math.min(48, Math.max(1, Math.round(Number(pick("installments", current?.installments || 1)) || 1))) : 1;
  const firstDue = kind === "paciente" ? validDate(pick("firstDueDate", current?.first_due_date || startsOn)) || startsOn : null;
  const method = clip(pick("method", current?.method || "pix"), 30);
  if (!METHODS.has(method)) throw fail(400, "Forma de pagamento inválida.", "INVALID_METHOD");

  return {
    kind,
    title,
    patient_id: patientId,
    proposal_id: proposalId,
    client_type: clientType,
    client_name: clientName,
    client_doc: kind === "convenio" ? clip(pick("clientDoc", current?.client_doc), 30) : "",
    client_contact: kind === "convenio" ? clip(pick("clientContact", current?.client_contact), 120) : "",
    client_email: kind === "convenio" ? clip(pick("clientEmail", current?.client_email), 160) : "",
    client_phone: kind === "convenio" ? clip(pick("clientPhone", current?.client_phone), 40) : "",
    items_json: JSON.stringify(items),
    total_cents: totalCents,
    installments,
    first_due_date: firstDue,
    method,
    monthly_cap_cents: kind === "convenio" ? cents(pick("monthlyCapCents", current?.monthly_cap_cents || 0)) : 0,
    billing_day: kind === "convenio" ? Math.min(28, Math.max(1, Math.round(Number(pick("billingDay", current?.billing_day || 10)) || 10))) : 10,
    starts_on: startsOn,
    ends_on: endsOn,
    terms: clip(pick("terms", current?.terms), 12000),
    notes: clip(pick("notes", current?.notes), 2000),
  };
}

/** Parcelas do contrato de paciente no Financeiro. Proposta já cobrada: aproveita o que existe. */
async function createInstallments(db, clinic, c) {
  if (c.kind !== "paciente") return 0;
  const has = (await db.one("SELECT COUNT(*) AS n FROM transactions WHERE contract_id = ? AND clinic_id = ?", [c.id, clinic.id])).n;
  if (has) return 0;
  const patient = await db.one("SELECT name FROM patients WHERE id = ? AND clinic_id = ?", [c.patient_id, clinic.id]);
  let already = 0;
  if (c.proposal_id) {
    const prev = await db.all("SELECT id, amount_cents FROM transactions WHERE proposal_id = ? AND clinic_id = ? AND status != 'cancelled'", [c.proposal_id, clinic.id]);
    for (const t of prev) {
      await db.run("UPDATE transactions SET contract_id = ? WHERE id = ?", [c.id, t.id]);
      already += t.amount_cents;
    }
  }
  const rest = c.total_cents - already;
  if (rest <= 0) return 0;
  const n = c.installments;
  const base = Math.floor(rest / n);
  const first = rest - base * (n - 1);
  const now = new Date().toISOString();
  const prof = c.proposal_id ? (await db.one("SELECT professional_id FROM proposals WHERE id = ?", [c.proposal_id]))?.professional_id || null : null;
  for (let i = 0; i < n; i++) {
    await db.run(`
      INSERT INTO transactions (id, clinic_id, patient_id, proposal_id, professional_id, contract_id, type, category, description, amount_cents, method, status, due_date, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'income', 'contrato', ?, ?, ?, 'pending', ?, ?)
    `, [
      makeId("tx"),
      clinic.id,
      c.patient_id,
      c.proposal_id,
      prof,
      c.id,
      `${n > 1 ? `Parcela ${i + 1}/${n}` : "Pagamento"} · ${c.title} (${patient?.name || "Paciente"})`,
      i === 0 ? first : base,
      c.method,
      addMonths(c.first_due_date || c.starts_on, i),
      now,
    ]);
  }
  return n;
}

export function createGestaoRouter(db) {
  if (db.dialect === "sqlite") ensureGestaoSchema(db.raw); // M2-T7: remover ramo sqlite (Postgres: migracoes)
  const router = express.Router();
  router.use(createRequireAuth(db));
  router.use(createActiveClinicMiddleware(db));
  router.use(createProblemasRouter(db));

  // ---------------------------------------------------------------------
  // Meu perfil: nome da pessoa e, se ela atende, o cadastro dela na agenda
  // (especialidade, registro no conselho, sala, apresentação).
  // ---------------------------------------------------------------------
  const perfilOf = async (req) => {
    const user = await db.one("SELECT id, name, email, avatar_url, created_at FROM users WHERE id = ?", [req.user.id]);
    const prof = req.professionalId
      ? await db.one("SELECT id, name, role, registry, room_name, bio, slot_interval_min, avatar_url FROM professionals WHERE id = ? AND clinic_id = ?", [req.professionalId, req.clinic.id])
      : null;
    const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const stats = prof
      ? await db.one(
            `SELECT
               SUM(CASE WHEN substr(starts_at, 1, 10) = ? AND status NOT IN ('cancelled','blocked') AND kind != 'block' THEN 1 ELSE 0 END) AS hoje,
               SUM(CASE WHEN substr(starts_at, 1, 10) >= ? AND substr(starts_at, 1, 10) <= ? AND status = 'completed' THEN 1 ELSE 0 END) AS mes,
               COUNT(DISTINCT CASE WHEN status = 'completed' THEN patient_id END) AS pacientes
             FROM appointments WHERE clinic_id = ? AND professional_id = ?`,
            [hoje, addDays(hoje, -30), hoje, req.clinic.id, prof.id],
          )
      : null;
    return {
      clinicName: req.clinic.name,
      memberSince: user?.created_at || "",
      stats: stats ? { hoje: stats.hoje || 0, mes: stats.mes || 0, pacientes: stats.pacientes || 0 } : null,
      user: { name: user?.name || "", email: user?.email || "", avatarUrl: user?.avatar_url || (prof?.avatar_url?.startsWith("/midia/") ? prof.avatar_url : "") },
      accesses: [...(req.clinicAccesses || [])],
      professional: prof
        ? { id: prof.id, name: prof.name, specialty: prof.role, registry: prof.registry, roomName: prof.room_name, bio: prof.bio, slotIntervalMin: prof.slot_interval_min, avatarUrl: prof.avatar_url || "" }
        : null,
    };
  };
  router.get("/me/perfil", async (req, res) => res.json(await perfilOf(req)));
  router.put("/me/perfil", async (req, res) => {
    const b = req.body || {};
    const name = String(b.name ?? "").trim().slice(0, 120);
    if (b.name !== undefined && name.length < 3) return res.status(400).json({ error: "Escreva o nome completo.", code: "INVALID_NAME" });
    if (name) await db.run("UPDATE users SET name = ? WHERE id = ?", [name, req.user.id]);
    const p = b.professional;
    if (p && req.professionalId) {
      const cur = await db.one("SELECT * FROM professionals WHERE id = ? AND clinic_id = ?", [req.professionalId, req.clinic.id]);
      if (cur) {
        const txt = (v, max, fb) => (v === undefined || v === null ? fb : String(v).trim().slice(0, max));
        const interval = p.slotIntervalMin === undefined ? cur.slot_interval_min : Math.round(Number(p.slotIntervalMin));
        if (![10, 15, 20, 30, 40, 45, 60].includes(interval)) return res.status(400).json({ error: "Intervalo da agenda inválido.", code: "INVALID_INTERVAL" });
        await db.run("UPDATE professionals SET name = ?, role = ?, registry = ?, room_name = ?, bio = ?, slot_interval_min = ? WHERE id = ?", [
          name || cur.name,
          txt(p.specialty, 80, cur.role) || cur.role,
          txt(p.registry, 80, cur.registry),
          txt(p.roomName, 60, cur.room_name) || cur.room_name,
          txt(p.bio, 600, cur.bio),
          interval,
          cur.id,
        ]);
      }
    }
    await audit(db, req, "me.profile_updated", { meta: { professionalId: req.professionalId || null } });
    return res.json(await perfilOf(req));
  });

  const handle = (fn) => (req, res, next) => {
    const falhou = (err) => (err?.status ? res.status(err.status).json({ error: err.message, code: err.code }) : next(err));
    try {
      const out = fn(req, res);
      return out && typeof out.then === "function" ? out.catch(falhou) : out;
    } catch (err) {
      return falhou(err);
    }
  };
  /**
   * Dentro de uma tx (h != db) a linha do contrato vem travada (D20): FOR NO KEY UPDATE, que nao
   * barra INSERT de parcela (FK); FOR UPDATE so quando a tx vai apagar o contrato.
   */
  const getContract = async (req, h = db, { apagar = false } = {}) => {
    const trava = h === db ? "" : apagar ? forUpdate(h) : forNoKeyUpdate(h);
    const c = await h.one(`SELECT * FROM contracts WHERE id = ? AND clinic_id = ?${trava}`, [req.params.id, req.clinic.id]);
    if (!c) throw fail(404, "Contrato não encontrado.", "NOT_FOUND");
    // Recepção fecha contrato com paciente; convênio, prefeitura e empresa são da gestão.
    if (c.kind !== "paciente" && !hasAccess(req)) throw fail(403, "Contrato de convênio fica com a gestão.", "ROLE_FORBIDDEN");
    return c;
  };
  const soPacienteSeRecepcao = (req) => {
    if (!hasAccess(req) && String(req.body?.kind || "paciente") !== "paciente") throw fail(403, "A recepção faz contrato com paciente. Convênio fica com a gestão.", "ROLE_FORBIDDEN");
  };

  // -------- Relatório
  router.get(
    "/reports/month",
    handle(async (req, res) => {
      const month = validMonth(req.query.month) || today().slice(0, 7);
      const report = await buildMonthReport(db, req.clinic.id, month);
      const previous = await buildMonthReport(db, req.clinic.id, prevMonth(month));
      return res.json({ ...report, previous: { month: previous.month, label: previous.label, summary: previous.summary } });
    }),
  );

  // -------- Contratos
  router.get(
    "/contracts",
    handle(async (req, res) => {
      const kind = !hasAccess(req) ? "paciente" : KINDS.has(String(req.query.kind)) ? String(req.query.kind) : null;
      const rows = await db.all(`SELECT * FROM contracts WHERE clinic_id = ? ${kind ? "AND kind = ?" : ""} ORDER BY CASE status WHEN 'ativo' THEN 0 WHEN 'rascunho' THEN 1 ELSE 2 END, created_at DESC`, kind ? [req.clinic.id, kind] : [req.clinic.id]);
      const contracts = [];
      for (const c of rows) contracts.push(await formatContract(db, c));
      return res.json({ contracts });
    }),
  );

  /** Para a agenda: convênios ativos que podem pagar um atendimento. Recepção também usa. */
  router.get(
    "/contracts/payers",
    handle(async (req, res) => {
      const rows = await db.all("SELECT id, number, title, client_name, client_type, items_json, ends_on FROM contracts WHERE clinic_id = ? AND kind = 'convenio' AND status = 'ativo' ORDER BY client_name", [req.clinic.id]);
      const t = today();
      return res.json({
        payers: rows
          .filter((r) => !r.ends_on || r.ends_on >= t)
          .map((r) => ({ id: r.id, number: r.number, name: r.client_name, title: r.title, clientType: r.client_type, serviceIds: safeJsonParse(r.items_json, []).map((i) => i.serviceId).filter(Boolean) })),
      });
    }),
  );

  router.get(
    "/contracts/:id",
    handle(async (req, res) => {
      const c = await getContract(req);
      const clinic = await db.one("SELECT name, address, city, state, phone, email FROM clinics WHERE id = ?", [req.clinic.id]);
      return res.json({ contract: await formatContract(db, c, { month: validMonth(req.query.month), detail: true }), clinic });
    }),
  );

  router.post(
    "/contracts",
    handle(async (req, res) => {
      soPacienteSeRecepcao(req);
      const data = await readBody(db, req.clinic, req.body || {}, null);
      const id = makeId("ct");
      const now = new Date().toISOString();
      // Numero do contrato: o maior do ano + 1, decidido com a trava da clinica (D20) e gravado
      // na mesma tx, para duas criacoes simultaneas nao pegarem o mesmo numero.
      await db.tx(async (tx) => {
        await lockResource(tx, "contrato-numero", req.clinic.id);
        await tx.run(`
          INSERT INTO contracts (id, clinic_id, number, kind, title, patient_id, proposal_id, client_type, client_name, client_doc, client_contact, client_email, client_phone,
            items_json, total_cents, installments, first_due_date, method, monthly_cap_cents, billing_day, starts_on, ends_on, status, terms, notes, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rascunho', ?, ?, ?, ?)
        `, [
          id, req.clinic.id, await nextNumber(tx, req.clinic.id), data.kind, data.title, data.patient_id, data.proposal_id, data.client_type, data.client_name, data.client_doc,
          data.client_contact, data.client_email, data.client_phone, data.items_json, data.total_cents, data.installments, data.first_due_date, data.method,
          data.monthly_cap_cents, data.billing_day, data.starts_on, data.ends_on, data.terms, data.notes, now, now,
        ]);
      });
      await audit(db, req, "contract.created", { meta: { contractId: id, kind: data.kind } });
      const c = await db.one("SELECT * FROM contracts WHERE id = ?", [id]);
      return res.status(201).json({ contract: await formatContract(db, c, { detail: true }) });
    }),
  );

  router.put(
    "/contracts/:id",
    handle(async (req, res) => {
      await getContract(req); // 404/403 antes de abrir a tx
      // Releitura, validação e escrita na mesma transação (D20): corre contra /status.
      const current = await db.tx(async (tx) => {
      const current = await getContract(req, tx);
      if (current.status === "cancelado" || current.status === "encerrado") throw fail(409, "Contrato encerrado ou cancelado não muda mais.", "CONTRACT_CLOSED");
      const data = await readBody(tx, req.clinic, req.body || {}, current);
      // Parcelas já geradas: valor, parcelas e paciente ficam travados.
      if (current.status === "ativo" && current.kind === "paciente") {
        const locked = ["total_cents", "installments", "first_due_date", "patient_id", "method"].filter((k) => String(data[k] ?? "") !== String(current[k] ?? ""));
        if (locked.length) throw fail(409, "Contrato ativo: valor, parcelas e paciente não mudam. Cancele e faça outro.", "CONTRACT_LOCKED");
      }
      await tx.run(`
        UPDATE contracts SET title = ?, patient_id = ?, proposal_id = ?, client_type = ?, client_name = ?, client_doc = ?, client_contact = ?, client_email = ?, client_phone = ?,
          items_json = ?, total_cents = ?, installments = ?, first_due_date = ?, method = ?, monthly_cap_cents = ?, billing_day = ?, starts_on = ?, ends_on = ?, terms = ?, notes = ?, updated_at = ?
        WHERE id = ?
      `, [
        data.title, data.patient_id, data.proposal_id, data.client_type, data.client_name, data.client_doc, data.client_contact, data.client_email, data.client_phone,
        data.items_json, data.total_cents, data.installments, data.first_due_date, data.method, data.monthly_cap_cents, data.billing_day, data.starts_on, data.ends_on,
        data.terms, data.notes, new Date().toISOString(), current.id,
      ]);
      return current;
      });
      await audit(db, req, "contract.updated", { meta: { contractId: current.id } });
      return res.json({ contract: await formatContract(db, await getContract(req), { detail: true }) });
    }),
  );

  router.post(
    "/contracts/:id/status",
    handle(async (req, res) => {
      const c = await getContract(req); // 404/403 antes de abrir a tx
      const next = clip(req.body?.status, 20);
      if (!STATUSES.has(next) || next === "rascunho") throw fail(400, "Situação inválida.", "INVALID_STATUS");
      const allowed = { rascunho: ["ativo", "cancelado"], ativo: ["encerrado", "cancelado"], encerrado: [], cancelado: [] };
      const now = new Date().toISOString();
      let created = 0;
      let cancelledInstallments = 0;
      await db.tx(async (tx) => {
        // Situação relida dentro da tx: a transição é validada contra o estado atual (D20).
        const atual = await getContract(req, tx);
        if (!allowed[atual.status].includes(next)) throw fail(409, "Não dá para mudar o contrato para essa situação.", "INVALID_TRANSITION");
        await tx.run("UPDATE contracts SET status = ?, activated_at = COALESCE(activated_at, ?), updated_at = ? WHERE id = ?", [next, next === "ativo" ? now : null, now, c.id]);
        if (next === "ativo") created = await createInstallments(tx, req.clinic, { ...atual, status: next });
        if (next === "cancelado") {
          cancelledInstallments = Number((await tx.run("UPDATE transactions SET status = 'cancelled' WHERE contract_id = ? AND clinic_id = ? AND status = 'pending'", [c.id, req.clinic.id])).changes || 0);
        }
      });
      await audit(db, req, `contract.${next}`, { meta: { contractId: c.id, installments: created, cancelledInstallments } });
      return res.json({ contract: await formatContract(db, await getContract(req), { detail: true }), installmentsCreated: created, installmentsCancelled: cancelledInstallments });
    }),
  );

  router.delete(
    "/contracts/:id",
    handle(async (req, res) => {
      const c = await getContract(req);
      await db.tx(async (tx) => {
        const atual = await getContract(req, tx, { apagar: true });
        if (atual.status !== "rascunho") throw fail(409, "Só rascunho pode ser apagado. Contrato ativo se cancela.", "CONTRACT_NOT_DRAFT");
        await tx.run("DELETE FROM contracts WHERE id = ?", [c.id]);
      });
      await audit(db, req, "contract.deleted", { meta: { contractId: c.id } });
      return res.json({ ok: true });
    }),
  );

  /** Parcela do contrato: Pix copia e cola + QR + link para mandar ao paciente no WhatsApp. */
  router.post(
    "/contracts/:id/parcelas/:txId/pix",
    handle(async (req, res) => {
      const c = await getContract(req);
      const t = await db.one("SELECT * FROM transactions WHERE id = ? AND contract_id = ? AND clinic_id = ?", [req.params.txId, c.id, req.clinic.id]);
      if (!t) throw fail(404, "Parcela não encontrada.", "NOT_FOUND");
      if (t.status !== "pending") throw fail(409, t.status === "paid" ? "Essa parcela já foi recebida." : "Parcela cancelada.", "NOT_PENDING");
      const clinic = await db.one("SELECT * FROM clinics WHERE id = ?", [req.clinic.id]);
      if (!clinic.pix_key || !clinic.pix_key.trim()) throw fail(400, "A clínica ainda não tem chave Pix. A gestão põe em Estúdio do site › Paleta & Pix.", "NO_PIX_KEY");
      const txid = t.pix_txid || makePixTxid("CT");
      const dadosPix = (txidUsado) => ({
        key: clinic.pix_key,
        keyType: clinic.pix_key_type,
        merchantName: clinic.pix_merchant_name || clinic.name,
        merchantCity: clinic.pix_merchant_city || clinic.city || "SAO PAULO",
        amountCents: t.amount_cents,
        txid: txidUsado,
        description: `Contrato ${c.number}`,
      });
      let pix = await generatePixQr(dadosPix(txid));
      // O QR foi gerado fora da tx; a parcela pode ter sido recebida/cancelada nesse meio tempo (mesmo 409 do pre-check).
      await db.tx(async (tx) => {
        const agora = await tx.one(`SELECT status, pix_txid FROM transactions WHERE id = ? AND contract_id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [t.id, c.id, req.clinic.id]);
        if (!agora) throw fail(404, "Parcela não encontrada.", "NOT_FOUND");
        if (agora.status !== "pending") throw fail(409, agora.status === "paid" ? "Essa parcela já foi recebida." : "Parcela cancelada.", "NOT_PENDING");
        // Outra chamada ja gravou um txid: adota o gravado (QR e so calculo local), para a resposta bater com o banco.
        if (agora.pix_txid && agora.pix_txid !== pix.txid) pix = await generatePixQr(dadosPix(agora.pix_txid));
        await tx.run("UPDATE transactions SET pix_txid = ?, pix_payload = ?, method = 'pix' WHERE id = ?", [pix.txid, pix.payload, t.id]);
      });
      const patient = c.patient_id ? await db.one("SELECT name, phone FROM patients WHERE id = ? AND clinic_id = ?", [c.patient_id, req.clinic.id]) : null;
      const valor = brl(t.amount_cents);
      const venc = t.due_date ? t.due_date.split("-").reverse().join("/") : "";
      const texto = `Olá${patient?.name ? `, ${patient.name.split(" ")[0]}` : ""}! Segue o Pix da ${t.description.split(" · ")[0].toLowerCase()} do seu contrato na ${clinic.name}: ${valor}${venc ? `, vence em ${venc}` : ""}.\n\nPix copia e cola:\n${pix.payload}`;
      const digits = String(patient?.phone || c.client_phone || "").replace(/\D/g, "");
      const phone = digits.length === 10 || digits.length === 11 ? `55${digits}` : digits;
      await audit(db, req, "contract.installment_pix", { meta: { contractId: c.id, transactionId: t.id } });
      return res.json({ payload: pix.payload, qrDataUrl: pix.qrDataUrl, amountCents: t.amount_cents, whatsappUrl: phone ? `https://wa.me/${phone}?text=${encodeURIComponent(texto)}` : "", message: texto });
    }),
  );

  /** Recebi: marca a parcela como paga (dinheiro, cartão ou Pix que caiu). */
  router.post(
    "/contracts/:id/parcelas/:txId/recebido",
    handle(async (req, res) => {
      const c = await getContract(req);
      // Leitura do status da parcela + baixa dependente na mesma transação (D20).
      const { t, metodo } = await db.tx(async (tx) => {
        const t = await tx.one(`SELECT * FROM transactions WHERE id = ? AND contract_id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [req.params.txId, c.id, req.clinic.id]);
        if (!t) throw fail(404, "Parcela não encontrada.", "NOT_FOUND");
        if (t.status !== "pending") throw fail(409, "Essa parcela não está a receber.", "NOT_PENDING");
        const metodo = ["pix", "dinheiro", "cartao_credito", "cartao_debito", "transferencia"].includes(String(req.body?.method)) ? String(req.body.method) : t.method || "pix";
        await tx.run("UPDATE transactions SET status = 'paid', method = ?, paid_at = ? WHERE id = ?", [metodo, new Date().toISOString(), t.id]);
        return { t, metodo };
      });
      await audit(db, req, "contract.installment_paid", { meta: { contractId: c.id, transactionId: t.id, method: metodo } });
      return res.json({ contract: await formatContract(db, await getContract(req), { detail: true }) });
    }),
  );

  /** Convênio: lança no Financeiro a cobrança do mês (o que foi atendido, até o teto). */
  router.post(
    "/contracts/:id/bill",
    handle(async (req, res) => {
      const c = await getContract(req);
      if (c.kind !== "convenio") throw fail(400, "Só contrato de convênio tem cobrança do mês.", "NOT_CONVENIO");
      if (c.status !== "ativo" && c.status !== "encerrado") throw fail(409, "Ative o contrato antes de cobrar.", "CONTRACT_NOT_ACTIVE");
      const month = validMonth(req.body?.month);
      if (!month) throw fail(400, "Escolha o mês.", "INVALID_MONTH");
      const id = makeId("tx");
      // Leitura da cobrança do mês + lançamento dependente na mesma transação (D20).
      const { p, due } = await db.tx(async (tx) => {
        // Contrato relido e travado na tx (D20): duas cobrancas do mesmo mes fazem fila, e um
        // cancelamento ou edicao no meio-tempo vale (mesmas checagens de fora, sobre a linha atual).
        const atual = await getContract(req, tx);
        if (atual.kind !== "convenio") throw fail(400, "Só contrato de convênio tem cobrança do mês.", "NOT_CONVENIO");
        if (atual.status !== "ativo" && atual.status !== "encerrado") throw fail(409, "Ative o contrato antes de cobrar.", "CONTRACT_NOT_ACTIVE");
        const p = await production(tx, atual, month);
        if (p.charge) throw fail(409, "A cobrança deste mês já foi lançada.", "ALREADY_BILLED");
        if (p.billableCents <= 0) throw fail(400, "Nenhum atendimento concluído neste mês para cobrar.", "NOTHING_TO_BILL");
        const due = `${addMonths(`${month}-01`, 1).slice(0, 7)}-${String(atual.billing_day).padStart(2, "0")}`;
        await tx.run(`
          INSERT INTO transactions (id, clinic_id, contract_id, type, category, description, amount_cents, method, status, due_date, created_at)
          VALUES (?, ?, ?, 'income', 'convenio', ?, ?, 'transferencia', 'pending', ?, ?)
        `, [id, req.clinic.id, atual.id, `${atual.client_name} · produção de ${monthLabel(month)} (${p.completed} atend.)`, p.billableCents, due, new Date().toISOString()]);
        return { p, due };
      });
      await audit(db, req, "contract.billed", { meta: { contractId: c.id, month, amountCents: p.billableCents } });
      return res.status(201).json({ contract: await formatContract(db, c, { month, detail: true }), transactionId: id, amountCents: p.billableCents, dueDate: due, label: brl(p.billableCents) });
    }),
  );

  /** Quem paga o atendimento: particular (null) ou um convênio ativo. */
  router.put(
    "/appointments/:id/payer",
    handle(async (req, res) => {
      const cid = req.body?.contractId ? clip(req.body.contractId, 80) : null;
      // Checagens e gravacao numa tx, com as linhas travadas (D20): consulta, depois o convenio.
      // Um cancelamento do convenio ou remarcacao da consulta no meio-tempo vale.
      const { a, name } = await db.tx(async (tx) => {
        const a = await tx.one(`SELECT id, service_id, starts_at FROM appointments WHERE id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [req.params.id, req.clinic.id]);
        if (!a) throw fail(404, "Atendimento não encontrado.", "NOT_FOUND");
        let name = "Particular";
        if (cid) {
          const c = await tx.one(`SELECT id, client_name, status, starts_on, ends_on FROM contracts WHERE id = ? AND clinic_id = ? AND kind = 'convenio'${forNoKeyUpdate(tx)}`, [cid, req.clinic.id]);
          if (!c || c.status !== "ativo") throw fail(400, "Escolha um convênio ativo.", "INVALID_PAYER");
          const day = a.starts_at.slice(0, 10);
          if (day < c.starts_on || (c.ends_on && day > c.ends_on)) throw fail(400, "O atendimento está fora da vigência desse convênio.", "OUT_OF_TERM");
          name = c.client_name;
        }
        await tx.run("UPDATE appointments SET contract_id = ?, updated_at = ? WHERE id = ?", [cid, new Date().toISOString(), a.id]);
        return { a, name };
      });
      return res.json({ appointmentId: a.id, contractId: cid, payerName: name });
    }),
  );

  return router;
}
