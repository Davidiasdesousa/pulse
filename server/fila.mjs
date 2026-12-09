/*
 * Atendimento no espirito do PEC (e-SUS APS):
 * - Fila do dia em cima das consultas (aguardando -> chamado -> em atendimento -> atendido / nao aguardou).
 * - Escuta inicial (sinais vitais + classificacao de risco), opcional por clinica.
 * - Desfecho do atendimento vira tarefa da recepcao (agendar retorno, cobrar, encaminhamento).
 * - Exames: pedido pelo profissional, recepcao registra a chegada, profissional avalia e deixa
 *   um recado para a recepcao; a recepcao ve a situacao e o recado, nunca o resultado.
 */
import { publicOriginFor } from "./origens.mjs";
import crypto from "node:crypto";
import express from "express";
import { CBO_FORA_DA_LISTA, cboInfo, formatCbo, listarCbosLiberados, specialtyFromCbo } from "./cbo.mjs"; // [upstream-sus]
import { validCns, validCpf } from "./bpa.mjs"; // [upstream-sus]
import fs from "node:fs";
import path from "node:path";
import { hasAccess, hasClinicalAccess, invalidarLinksDeRedefinicao, parseAccesses, ACCESSES } from "./auth.mjs";
import { hashPassword, makeId, normalizePhoneDigits, safeJsonParse } from "./db.mjs";
import { audit } from "./security.mjs";
import { negacaoDoEscopo } from "./escopo-profissional.mjs"; // [integracao] carteira do profissional (SEG)
import { EMAIL_INDISPONIVEL, bloqueioEmailNaoVerificado, isSaasMode, usuarioSoDestaConta } from "./contas.mjs";
import { forNoKeyUpdate, forUpdate, lockResource, lockResources } from "./data/locks.mjs";
import { generatePixQr, makePixTxid } from "./pix.mjs";
import { addDaysToDateStr, getSaoPauloTodayDateStr, toSaoPauloIso } from "./routes-public.mjs";
import { assertLimit, chaveLimite, travarLimite } from "./billing/limites.mjs";
import { createStorage, isNotFound, isStorageKey, pipeToResponse, storageKey } from "./storage/index.mjs";
import { apagarOuAgendar, guardarUpload } from "./storage/limpeza.mjs";

export const RISKS = ["", "azul", "verde", "amarelo", "vermelho"];
const RISK_ORDER = { vermelho: 0, amarelo: 1, verde: 2, azul: 3, "": 4 };
const EXAM_STATUSES = ["pedido", "chegou", "avaliado", "entregue"];
const TASK_KINDS = new Set(["agendar_retorno", "cobrar", "encaminhamento", "exame_entregar", "exame_retorno"]);
const ALLOWED_FILE = {
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/png": ".png",
};
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/** O conteudo bate com o tipo declarado? (um "PDF" que e HTML nao entra). */
function fileLooksRight(mime, buf) {
  return (
    (mime === "application/pdf" && buf.subarray(0, 4).toString() === "%PDF") ||
    (mime === "image/png" && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
    (mime === "image/jpeg" && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
  );
}

/**
 * Arquivo de paciente servido sem poder rodar nada: caixa de areia e sem adivinhar tipo. O
 * conteudo vem por stream do storage (M4-T2), so depois da checagem de acesso de quem chama.
 */
function sendPatientFile(res, obj, mime, name, { head = false } = {}) {
  res.setHeader("Content-Type", mime || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(name || "arquivo")}"`);
  res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  return pipeToResponse(res, obj, { head });
}

const ARQUIVO_FORA = { error: "O arquivo não está disponível agora. Tente de novo em instantes.", code: "STORAGE_UNAVAILABLE" };

/** Campos que so a equipe clinica (e a gestao) enxerga. */
const CLINICAL_KEYS = new Set([
  "allergies",
  "medications",
  "bloodType",
  "chiefComplaint",
  "triage",
  "clinicalNotes",
  "bodyMarks",
  "specialtyData", // [upstream-esp] ficha da especialidade na evolucao
  "escuta",
  "resultNote",
  // [upstream-pront] lista clinica estruturada e resultado de exame (valor, critico, ciencia)
  "structuredAllergies",
  "structuredMedications",
  "resultValue",
  "refRange",
  "ackNote",
]);
export const CLINICAL_PATIENT_BODY_FIELDS = [
  "allergies",
  "medications",
  "bloodType",
  "chiefComplaint",
  "notes",
  "triage",
];

// Acesso de suporte (revisao M6b, Q17): alem do redator clinico, a consulta sai sem desfecho,
// encaminhamento e notas, e sem os links/tokens do paciente (triagem e confirmacao), que abrem
// rotas publicas com dado do agendamento.
const SUPPORT_KEYS = new Set([
  ...CLINICAL_KEYS,
  "notes",
  "desfecho",
  "encaminhamento",
  "referral",
  "triageToken",
  "triageUrl",
  "triagePath",
  "confirmToken",
  "confirmUrl",
  "confirmPath",
  "icsPath",
  "whatsappMessage",
  "whatsappConfirmUrl",
  "whatsappUrl",
  // Revisao M11 (publico I-1): dados digitados no agendamento pelo site (CPF, e-mail).
  "booking",
  // Revisao M7a (I3): a ficha nao traz propostas (token/link publico de aceite) nem lancamentos
  // financeiros; o risco da triagem e a nota do historico de etapas saem vazios.
  "proposals",
  "transactions",
  "risk",
  "note",
  // [upstream-pront] identificacao do paciente (CNS, mae, endereco, contato de emergencia) e
  // acesso de emergencia: o suporte nao precisa.
  "cns",
  "motherName",
  "addressLine",
  "emergencyContact",
  "breakGlass",
]);

/** Suporte: o titulo da consulta (texto livre, as vezes com o motivo clinico) sai vazio. */
function redactSupportAppointments(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const v of value) redactSupportAppointments(v, depth + 1);
    return;
  }
  if ("startsAt" in value && "title" in value) value.title = "";
  for (const v of Object.values(value)) redactSupportAppointments(v, depth + 1);
}

function redactDeep(value, depth = 0, keys = CLINICAL_KEYS) {
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (const v of value) redactDeep(v, depth + 1, keys);
    return value;
  }
  for (const key of Object.keys(value)) {
    if (keys.has(key)) {
      const v = value[key];
      value[key] = Array.isArray(v) ? [] : v && typeof v === "object" ? {} : v === null || v === undefined ? v : "";
    } else {
      redactDeep(value[key], depth + 1, keys);
    }
  }
  return value;
}

/**
 * Montado antes dos roteadores de /api/admin: quando a resposta sai, se quem pediu nao tem acesso
 * clinico, os campos clinicos sao esvaziados (ficha, agenda, listas). Defesa unica, em um lugar so.
 */
export function createClinicalRedactor() {
  // Vale para toda resposta (ler, salvar, criar): a recepção nunca recebe dado clínico, nem de volta de um PATCH.
  return function clinicalRedactor(req, res, next) {
    const original = res.json.bind(res);
    res.json = (body) => {
      if (req.clinicAccesses && !hasClinicalAccess(req) && body && typeof body === "object") {
        redactDeep(body, 0, req.impersonation ? SUPPORT_KEYS : CLINICAL_KEYS);
        if (req.impersonation) redactSupportAppointments(body);
        if (body.patient && typeof body.patient === "object") {
          body.patient.notes = "";
          body.redacted = true;
        }
      }
      return original(body);
    };
    return next();
  };
}

function nowIso() {
  return new Date().toISOString();
}

function cleanText(v, max = 240) {
  return String(v ?? "").trim().slice(0, max);
}

function numOrNull(v, min, max) {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(String(v).replace(",", "."));
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return Math.round(n * 10) / 10;
}

function sanitizeEscuta(body) {
  const pa = cleanText(body.pa, 9);
  return {
    pa: /^\d{2,3}\/\d{2,3}$/.test(pa) ? pa : "",
    fc: numOrNull(body.fc, 20, 250),
    fr: numOrNull(body.fr, 4, 80),
    temp: numOrNull(body.temp, 30, 45),
    peso: numOrNull(body.peso, 0.5, 400),
    altura: numOrNull(body.altura, 30, 250),
    glicemia: numOrNull(body.glicemia, 10, 900),
    sat: numOrNull(body.sat, 40, 100),
    queixa: cleanText(body.queixa, 600),
    obs: cleanText(body.obs, 600),
    por: "",
    em: "",
  };
}

function formatFila(row, req) {
  const clinical = hasClinicalAccess(req);
  const money = hasAccess(req, "recepcao");
  const desfecho = safeJsonParse(row.desfecho_json, {});
  return {
    id: row.id,
    time: String(row.starts_at || "").slice(11, 16),
    startsAt: row.starts_at,
    status: row.status,
    risk: row.risk || "",
    channel: row.channel || "",
    arrivedAt: row.checked_in_at || null,
    calledAt: row.called_at || null,
    calledRoom: row.called_room || "",
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    patient: row.patient_id ? { id: row.patient_id, name: row.patient_name || "", phone: row.patient_phone || "" } : null,
    professional: { id: row.professional_id, name: row.professional_name || "", room: row.professional_room || "" },
    service: row.service_name || row.title || "Consulta",
    escutaFeita: row.escuta_json && row.escuta_json !== "{}",
    escuta: clinical ? safeJsonParse(row.escuta_json, {}) : null,
    chiefComplaint: clinical ? row.chief_complaint || "" : "",
    allergies: clinical ? row.patient_allergies || "" : "",
    // Revisao M11 (publico I-1): pre-triagem do link publico (informada por quem agendou).
    triage: clinical ? safeJsonParse(row.triage_json, {}) : null,
    triageDone: Boolean(row.triage_completed_at),
    priceCents: money ? row.price_cents : null,
    depositCents: money ? row.deposit_cents : null,
    depositStatus: money ? row.deposit_status : null,
    /** Quanto já entrou por este atendimento (sinal + o que a recepção recebeu). */
    paidCents: money ? Number(row.paid_cents || 0) : null,
    desfecho: desfecho.tipo ? { tipo: desfecho.tipo, retornoDias: desfecho.retornoDias || null } : null,
  };
}

const FILA_SELECT = `
  SELECT a.*, p.name AS patient_name, p.phone AS patient_phone, p.allergies AS patient_allergies,
         pr.name AS professional_name, pr.room_name AS professional_room, s.name AS service_name,
         (SELECT COALESCE(SUM(t.amount_cents), 0) FROM transactions t
           WHERE t.appointment_id = a.id AND t.type = 'income' AND t.status = 'paid') AS paid_cents
  FROM appointments a
  LEFT JOIN patients p ON p.id = a.patient_id
  LEFT JOIN professionals pr ON pr.id = a.professional_id
  LEFT JOIN services s ON s.id = a.service_id
`;

function formatTask(t) {
  return {
    id: t.id,
    kind: t.kind,
    title: t.title,
    detail: t.detail,
    dueDate: t.due_date || null,
    patient: t.patient_id ? { id: t.patient_id, name: t.patient_name || "", phone: t.patient_phone || "" } : null,
    appointmentId: t.appointment_id || null,
    examId: t.exam_id || null,
    amountCents: t.amount_cents || 0,
    createdAt: t.created_at,
    doneAt: t.done_at || null,
    doneBy: t.done_by || "",
  };
}

function formatExam(e, req) {
  const clinical = hasClinicalAccess(req);
  return {
    id: e.id,
    patient: { id: e.patient_id, name: e.patient_name || "" },
    name: e.name,
    status: e.status,
    requestedBy: e.requested_by || "",
    requestedAt: e.requested_at,
    arrivedAt: e.arrived_at || null,
    evaluatedAt: e.evaluated_at || null,
    deliveredAt: e.delivered_at || null,
    hasFile: Boolean(e.file_name),
    fileName: clinical ? e.file_name || "" : "",
    resultNote: clinical ? e.result_note || "" : "",
    // [upstream-pront] valor, unidade, referencia, valor critico e ciencia nominal (read-back)
    resultValue: clinical ? e.result_value || "" : "",
    unit: clinical ? e.unit || "" : "",
    refRange: clinical ? e.ref_range || "" : "",
    isCritical: clinical ? Boolean(e.is_critical) : false,
    acknowledgedBy: clinical ? e.acknowledged_by || "" : "",
    acknowledgedAt: clinical ? e.acknowledged_at || null : null,
    ackNote: clinical ? e.ack_note || "" : "",
    recado: e.recado || "",
    acao: e.acao || "",
  };
}

/** Código secreto da TV da recepção: sem ele, /tv/<clínica> não mostra a fila (nome e horário são dado pessoal). */
export async function tvChaveDe(db, clinicId) {
  const row = await db.one("SELECT tv_token FROM clinics WHERE id = ?", [clinicId]);
  if (!row) return null;
  if (row.tv_token) return row.tv_token;
  const k = crypto.randomBytes(12).toString("base64url");
  await db.run("UPDATE clinics SET tv_token = ? WHERE id = ? AND (tv_token IS NULL OR tv_token = '')", [k, clinicId]);
  return (await db.one("SELECT tv_token FROM clinics WHERE id = ?", [clinicId])).tv_token;
}

/**
 * `storage`: onde ficam resultados de exame e anexos (M4-T2; chaves `clinics/<id>/exames|anexos/...`).
 * `examesDir`: so para ler e apagar arquivo gravado em disco antes do M4 (`file_path` absoluto).
 */
export function createFilaRouter(db, { requireAuth, activeClinic, examesDir, ai = null, storage = createStorage(), log = console }) {
  const router = express.Router();
  router.use(requireAuth, activeClinic);

  const deny = (res, msg = "Seu acesso nesta clínica não inclui esta ação.") =>
    res.status(403).json({ error: msg, code: "ROLE_FORBIDDEN" });
  const who = (req) => req.user?.name || req.user?.email || "equipe";

  /** Dentro de uma tx (h != db) a linha vem travada (FOR NO KEY UPDATE, D20): transicao de estado sem corrida, sem barrar INSERT de filha. */
  function getAppt(req, h = db) {
    const trava = h === db ? "" : forNoKeyUpdate(h);
    return h.one(`SELECT * FROM appointments WHERE id = ? AND clinic_id = ? AND kind != 'block' LIMIT 1${trava}`, [req.params.id, req.clinic.id]);
  }

  function filaRow(id, h = db) {
    return h.one(`${FILA_SELECT} WHERE a.id = ?`, [id]);
  }

  async function addTask(clinicId, t, h = db) {
    const id = makeId("tsk");
    await h.run(`
      INSERT INTO recepcao_tarefas (id, clinic_id, patient_id, appointment_id, exam_id, kind, title, detail, due_date, amount_cents, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, clinicId, t.patientId || null, t.appointmentId || null, t.examId || null, t.kind, cleanText(t.title, 160), cleanText(t.detail, 600), t.dueDate || null, Math.max(0, Math.round(t.amountCents || 0)), t.by || "", nowIso()]);
    return id;
  }

  // ------------------------------------------------------------------ Fila do dia

  router.get("/fila", async (req, res) => {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || "")) ? String(req.query.date) : getSaoPauloTodayDateStr();
    let rows = await db.all(`${FILA_SELECT} WHERE a.clinic_id = ? AND a.kind != 'block' AND a.status != 'cancelled' AND substr(a.starts_at, 1, 10) = ? ORDER BY a.starts_at ASC`, [req.clinic.id, date]);
    if (req.query.mine === "1" && req.professionalId) rows = rows.filter((r) => r.professional_id === req.professionalId);
    const items = rows.map((r) => formatFila(r, req));
    // Quem esta na clinica vem primeiro, por risco e depois por chegada (como a fila do PEC).
    const live = new Set(["waiting", "called", "in_progress"]);
    items.sort((a, b) => {
      const la = live.has(a.status) ? 0 : 1;
      const lb = live.has(b.status) ? 0 : 1;
      if (la !== lb) return la - lb;
      if (la === 0 && RISK_ORDER[a.risk] !== RISK_ORDER[b.risk]) return RISK_ORDER[a.risk] - RISK_ORDER[b.risk];
      return String(a.arrivedAt || a.startsAt).localeCompare(String(b.arrivedAt || b.startsAt));
    });
    const clinicRow = await db.one("SELECT escuta_inicial FROM clinics WHERE id = ?", [req.clinic.id]);
    return res.json({
      date,
      items,
      settings: { escutaInicial: Boolean(clinicRow?.escuta_inicial) },
      me: { accesses: [...req.clinicAccesses], professionalId: req.professionalId },
    });
  });

  router.put("/fila/config", async (req, res) => {
    if (!hasAccess(req)) return deny(res, "Só a gestão muda esta configuração.");
    await db.run("UPDATE clinics SET escuta_inicial = ? WHERE id = ?", [req.body?.escutaInicial ? 1 : 0, req.clinic.id]);
    return res.json({ settings: { escutaInicial: Boolean(req.body?.escutaInicial) } });
  });

  /** Recepcao coloca na fila quem chegou sem hora marcada (demanda espontanea). */
  router.post("/fila", async (req, res) => {
    if (!hasAccess(req, "recepcao")) return deny(res);
    const body = req.body || {};
    const prof = await db.one("SELECT * FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1", [String(body.professionalId || ""), req.clinic.id]);
    if (!prof) return res.status(400).json({ error: "Escolha o profissional.", code: "INVALID_PROFESSIONAL" });

    let name = "";
    let phone = "";
    if (!body.patientId) {
      name = cleanText(body.name, 140);
      phone = normalizePhoneDigits(body.phone || "");
      if (name.length < 2) return res.status(400).json({ error: "Informe o nome do paciente.", code: "INVALID_NAME" });
      if (phone.length < 10) return res.status(400).json({ error: "Informe o telefone com DDD.", code: "INVALID_PHONE" });
    }

    // Paciente (achar ou criar) e atendimento juntos: dois pacientes novos com o mesmo telefone nao se duplicam (D20).
    const out = await db.tx(async (tx) => {
      let patientId = null;
      if (body.patientId) {
        const p = await tx.one("SELECT id FROM patients WHERE id = ? AND clinic_id = ?", [String(body.patientId), req.clinic.id]);
        if (!p) return { status: 404, body: { error: "Paciente não encontrado.", code: "NOT_FOUND" } };
        patientId = p.id;
      } else {
        // Trava o telefone na clinica antes da releitura (D20, Postgres).
        await lockResource(tx, "paciente-tel", `${req.clinic.id}:${phone}`);
        const existing = await tx.one("SELECT id FROM patients WHERE clinic_id = ? AND phone = ? LIMIT 1", [req.clinic.id, phone]);
        if (existing) patientId = existing.id;
        else {
          patientId = makeId("pat");
          const ts = nowIso();
          await tx.run(`
            INSERT INTO patients (id, clinic_id, name, phone, stage, source, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'confirmado', 'recepcao', ?, ?)
          `, [patientId, req.clinic.id, name, phone, ts, ts]);
        }
      }

      const service = body.serviceId
        ? await tx.one("SELECT * FROM services WHERE id = ? AND clinic_id = ? LIMIT 1", [String(body.serviceId), req.clinic.id])
        : null;
      const now = new Date();
      const duration = service?.duration_min || 30;
      const id = makeId("apt");
      const ts = nowIso();
      await tx.run(`
        INSERT INTO appointments (id, clinic_id, patient_id, professional_id, service_id, kind, title, starts_at, ends_at, duration_min,
          status, price_cents, deposit_cents, deposit_status, checked_in_at, confirmed_at, channel, chief_complaint, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'consultation', ?, ?, ?, ?, 'waiting', ?, 0, 'waived', ?, ?, 'demanda', ?, ?, ?)
      `, [
        id,
        req.clinic.id,
        patientId,
        prof.id,
        service?.id || null,
        service?.name || "Demanda espontânea",
        toSaoPauloIso(now),
        toSaoPauloIso(new Date(now.getTime() + duration * 60000)),
        duration,
        service?.price_cents || 0,
        ts,
        ts,
        cleanText(body.queixa, 600),
        ts,
        ts,
      ]);
      return { status: 201, id };
    });
    if (out.status !== 201) return res.status(out.status).json(out.body);
    return res.status(201).json({ item: formatFila(await filaRow(out.id), req) });
  });

  router.post("/fila/:id/nao-aguardou", async (req, res) => {
    if (!hasAccess(req, "recepcao")) return deny(res);
    // Estado lido e gravado na mesma transacao (D20).
    const out = await db.tx(async (tx) => {
      const a = await getAppt(req, tx);
      if (!a) return { status: 404, body: { error: "Atendimento não encontrado.", code: "NOT_FOUND" } };
      if (!["waiting", "called"].includes(a.status)) return { status: 409, body: { error: "Só quem está aguardando pode sair da fila.", code: "INVALID_STATE" } };
      await tx.run("UPDATE appointments SET status = 'no_show', desfecho_json = ?, updated_at = ? WHERE id = ?", [JSON.stringify({ tipo: "nao_aguardou", por: who(req) }), nowIso(), a.id]);
      return { status: 200, id: a.id };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    return res.json({ item: formatFila(await filaRow(out.id), req) });
  });

  router.post("/fila/:id/escuta", async (req, res) => {
    if (!hasAccess(req, "enfermagem", "profissional")) return deny(res);
    const a = await getAppt(req);
    if (!a) return res.status(404).json({ error: "Atendimento não encontrado.", code: "NOT_FOUND" });
    const escuta = sanitizeEscuta(req.body || {});
    escuta.por = who(req);
    escuta.em = nowIso();
    // Risco que nao veio no corpo fica o da linha no momento do UPDATE (D20), nao o de uma leitura velha.
    const temRisco = RISKS.includes(req.body?.risk);
    await db.run("UPDATE appointments SET escuta_json = ?, risk = CASE WHEN ? = 1 THEN ? ELSE COALESCE(risk, '') END, chief_complaint = CASE WHEN ? != '' THEN ? ELSE chief_complaint END, updated_at = ? WHERE id = ?", [
      JSON.stringify(escuta),
      temRisco ? 1 : 0,
      temRisco ? req.body.risk : "",
      escuta.queixa,
      escuta.queixa,
      nowIso(),
      a.id,
    ]);
    return res.json({ item: formatFila(await filaRow(a.id), req) });
  });

  // ------------------------------------------------------------------ IA do médico
  /** Quem pode usar o assistente nesta clínica (a gestão decide em IA da clínica). Recepção nunca. */
  async function podeUsarIa(req) {
    if (!ai) return false;
    const p = (await ai.lerSettings(req.clinic.id)).permissoes.medico;
    if (!p.ativo) return false;
    const a = req.clinicAccesses || new Set();
    return (p.profissional && (a.has("profissional") || a.has("gestao"))) || (p.enfermagem && a.has("enfermagem"));
  }

  router.get("/fila/ia-medico", async (req, res) => {
    const configurada = Boolean(ai && (await ai.lerProviderModel(req.clinic.id)));
    const cfgIa = ai ? await ai.lerSettings(req.clinic.id) : null;
    const p = cfgIa ? cfgIa.permissoes.medico : null;
    res.json({ podeUsar: (await podeUsarIa(req)) && configurada, configurada, dadosDaConsulta: Boolean(p?.dadosDaConsulta), modelo: cfgIa ? cfgIa.modelos.medico || (await ai.lerProviderModel(req.clinic.id)) : "" });
  });

  router.post("/fila/:id/ia", async (req, res) => {
    if (!(await podeUsarIa(req))) return deny(res, "O assistente de IA não está liberado para o seu acesso.");
    const a = await getAppt(req);
    if (!a) return res.status(404).json({ error: "Atendimento não encontrado.", code: "NOT_FOUND" });
    const perm = (await ai.lerSettings(req.clinic.id)).permissoes.medico;
    let contexto = "";
    if (perm.dadosDaConsulta && req.body?.incluirConsulta !== false) {
      // Sem nome, CPF, telefone ou endereço: só o que ajuda a pensar o caso.
      const p = a.patient_id ? await db.one("SELECT birth_date, allergies, medications, blood_type FROM patients WHERE id = ? AND clinic_id = ?", [a.patient_id, req.clinic.id]) : null;
      const esc = safeJsonParse(a.escuta_json, {});
      const idade = p?.birth_date ? Math.floor((Date.now() - new Date(p.birth_date).getTime()) / (365.25 * 864e5)) : null;
      const vit = [esc.pa && `PA ${esc.pa}`, esc.fc && `FC ${esc.fc}`, esc.fr && `FR ${esc.fr}`, esc.temp && `T ${esc.temp} °C`, esc.sat && `SpO2 ${esc.sat}%`, esc.glicemia && `glicemia ${esc.glicemia}`, esc.peso && `peso ${esc.peso} kg`, esc.altura && `altura ${esc.altura} cm`].filter(Boolean);
      const soap = req.body?.soap || {};
      const linhas = [
        idade !== null && Number.isFinite(idade) ? `Idade: ${idade} anos` : "",
        a.chief_complaint || esc.queixa ? `Queixa: ${cleanText(a.chief_complaint || esc.queixa, 600)}` : "",
        vit.length ? `Escuta inicial: ${vit.join(", ")}` : "",
        esc.obs ? `Obs. da escuta: ${cleanText(esc.obs, 600)}` : "",
        `Alergias: ${cleanText(p?.allergies, 300) || "nenhuma registrada"}`,
        p?.medications ? `Remédios em uso: ${cleanText(p.medications, 400)}` : "",
        p?.blood_type ? `Tipo sanguíneo: ${p.blood_type}` : "",
        soap.subjective ? `S (rascunho): ${cleanText(soap.subjective, 2000)}` : "",
        soap.objective ? `O (rascunho): ${cleanText(soap.objective, 2000)}` : "",
        soap.assessment ? `A (rascunho): ${cleanText(soap.assessment, 2000)}` : "",
        soap.plan ? `P (rascunho): ${cleanText(soap.plan, 2000)}` : "",
      ].filter(Boolean);
      contexto = linhas.join("\n");
    }
    const out = await ai.assistenteMedico(req.clinic.id, { contexto, messages: Array.isArray(req.body?.messages) ? req.body.messages : [], who: who(req) });
    if (!out.ok) return res.status(out.noKey ? 409 : out.limite ? 429 : 502).json({ error: out.error, code: out.noKey ? "AI_NOT_CONFIGURED" : out.limite ? "AI_LIMIT" : "AI_ERROR" });
    return res.json({ text: out.text, enviouDados: Boolean(contexto) });
  });

  router.post("/fila/:id/chamar", async (req, res) => {
    if (!hasAccess(req, "enfermagem", "profissional")) return deny(res);
    const out = await db.tx(async (tx) => {
      const a = await getAppt(req, tx);
      if (!a) return { status: 404, body: { error: "Atendimento não encontrado.", code: "NOT_FOUND" } };
      if (!["waiting", "called", "confirmed", "scheduled"].includes(a.status)) {
        return { status: 409, body: { error: "Este paciente não está aguardando.", code: "INVALID_STATE" } };
      }
      const prof = await tx.one("SELECT room_name FROM professionals WHERE id = ?", [a.professional_id]);
      const room = cleanText(req.body?.room || prof?.room_name || "Consultório", 80);
      const ts = nowIso();
      await tx.run("UPDATE appointments SET status = 'called', called_at = ?, called_room = ?, checked_in_at = COALESCE(checked_in_at, ?), updated_at = ? WHERE id = ?", [ts, room, ts, ts, a.id]);
      return { status: 200, id: a.id };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    return res.json({ item: formatFila(await filaRow(out.id), req) });
  });

  router.post("/fila/:id/iniciar", async (req, res) => {
    if (!hasAccess(req, "enfermagem", "profissional")) return deny(res);
    const out = await db.tx(async (tx) => {
      const a = await getAppt(req, tx);
      if (!a) return { status: 404, body: { error: "Atendimento não encontrado.", code: "NOT_FOUND" } };
      if (["completed", "no_show", "cancelled"].includes(a.status)) return { status: 409, body: { error: "Este atendimento já foi encerrado.", code: "INVALID_STATE" } };
      const ts = nowIso();
      await tx.run("UPDATE appointments SET status = 'in_progress', started_at = COALESCE(started_at, ?), checked_in_at = COALESCE(checked_in_at, ?), updated_at = ? WHERE id = ?", [ts, ts, ts, a.id]);
      return { status: 200, id: a.id };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    return res.json({ item: formatFila(await filaRow(out.id), req) });
  });

  /** Desfecho: o profissional encerra e a recepcao recebe as tarefas. */
  router.post("/fila/:id/finalizar", async (req, res) => {
    if (!hasAccess(req, "profissional", "enfermagem")) return deny(res);
    const body = req.body || {};
    const tipo = ["liberar", "retorno", "encaminhar"].includes(body.tipo) ? body.tipo : "liberar";
    const retornoDias = tipo === "retorno" ? Math.max(1, Math.min(365, Math.round(Number(body.retornoDias) || 30))) : null;
    const encaminhamento = tipo === "encaminhar" ? cleanText(body.encaminhamento, 200) : "";
    // A checagem de estado e as escritas ficam juntas: dois "finalizar" nao duplicam as tarefas (D20).
    const out = await db.tx(async (tx) => {
      const a = await getAppt(req, tx);
      if (!a) return { status: 404, body: { error: "Atendimento não encontrado.", code: "NOT_FOUND" } };
      if (["completed", "no_show", "cancelled"].includes(a.status)) return { status: 409, body: { error: "Este atendimento já foi encerrado.", code: "INVALID_STATE" } };
      if (tipo === "encaminhar" && !encaminhamento) return { status: 400, body: { error: "Para onde o paciente vai ser encaminhado?", code: "MISSING_REFERRAL" } };
      const recado = cleanText(body.recado, 400);
      const ts = nowIso();
      const desfecho = { tipo, retornoDias, encaminhamento, recado, por: who(req), em: ts };
      await tx.run("UPDATE appointments SET status = 'completed', finished_at = ?, started_at = COALESCE(started_at, ?), desfecho_json = ?, updated_at = ? WHERE id = ?", [ts, ts, JSON.stringify(desfecho), ts, a.id]);
      if (a.patient_id) await tx.run("UPDATE patients SET last_visit_at = ?, updated_at = ? WHERE id = ?", [ts, ts, a.patient_id]);

      const base = { patientId: a.patient_id, appointmentId: a.id, by: who(req) };
      const today = getSaoPauloTodayDateStr();
      if (tipo === "retorno") {
        await addTask(req.clinic.id, { ...base, kind: "agendar_retorno", title: `Agendar retorno em ${retornoDias} dias`, detail: recado, dueDate: addDaysToDateStr(today, retornoDias) }, tx);
      }
      if (tipo === "encaminhar") {
        await addTask(req.clinic.id, { ...base, kind: "encaminhamento", title: `Encaminhamento: ${encaminhamento}`, detail: recado, dueDate: today }, tx);
      }
      const paid = (await tx.one("SELECT COALESCE(SUM(amount_cents), 0) AS v FROM transactions WHERE appointment_id = ? AND clinic_id = ? AND type = 'income' AND status = 'paid'", [a.id, req.clinic.id])).v;
      const depositPaid = a.deposit_status === "paid" ? a.deposit_cents : 0;
      const due = Math.max(0, (a.price_cents || 0) - paid - depositPaid);
      if (due > 0 && body.cobrar !== false) {
        await addTask(req.clinic.id, { ...base, kind: "cobrar", title: "Receber pela consulta", detail: tipo === "liberar" ? recado : "", dueDate: today, amountCents: due }, tx);
      }
      if (tipo === "liberar" && recado && due === 0) {
        await addTask(req.clinic.id, { ...base, kind: "encaminhamento", title: "Recado do profissional", detail: recado, dueDate: today }, tx);
      }
      return { status: 200, id: a.id };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    return res.json({ item: formatFila(await filaRow(out.id), req) });
  });

  const METODOS = ["pix", "dinheiro", "cartao_credito", "cartao_debito"];

  /**
   * Recepcao gera o Pix da consulta na hora (QR + copia e cola com a chave da clinica).
   * Fica pendente ate a recepcao confirmar que caiu; gerar de novo com o mesmo valor reaproveita o mesmo.
   */
  router.post("/fila/:id/pix", async (req, res) => {
    if (!hasAccess(req, "recepcao")) return deny(res);
    const a = await getAppt(req);
    if (!a) return res.status(404).json({ error: "Atendimento não encontrado.", code: "NOT_FOUND" });
    const amount = Math.round(Number(req.body?.amountCents));
    if (!Number.isFinite(amount) || amount < 100 || amount > 10_000_000) return res.status(400).json({ error: "Valor inválido (mínimo R$ 1,00).", code: "INVALID_AMOUNT" });
    const clinic = await db.one("SELECT * FROM clinics WHERE id = ?", [req.clinic.id]);
    if (!String(clinic?.pix_key || "").trim()) {
      return res.status(400).json({ error: "A clínica ainda não tem chave Pix. Peça para a gestão cadastrar no Estúdio do Site.", code: "PIX_KEY_MISSING" });
    }
    const patient = a.patient_id ? await db.one("SELECT name FROM patients WHERE id = ?", [a.patient_id]) : null;
    const description = `Consulta${patient ? ` · ${patient.name}` : ""}`;
    const qrOpts = {
      key: clinic.pix_key,
      keyType: clinic.pix_key_type,
      merchantName: clinic.pix_merchant_name || clinic.name,
      merchantCity: clinic.pix_merchant_city || clinic.city || "SAO PAULO",
      amountCents: amount,
      description: description.slice(0, 40),
    };
    // Procura do Pix pendente e criacao numa tx, com a consulta travada (D20; mesma ordem do
    // pagamento: consulta, depois lancamentos): duas chamadas com o mesmo valor reaproveitam um so.
    const { t, pix } = await db.tx(async (h) => {
      await h.one(`SELECT id FROM appointments WHERE id = ?${forNoKeyUpdate(h)}`, [a.id]);
      let t = await h.one("SELECT * FROM transactions WHERE clinic_id = ? AND appointment_id = ? AND type = 'income' AND method = 'pix' AND status = 'pending' AND category = 'consulta' AND amount_cents = ? ORDER BY created_at DESC LIMIT 1", [req.clinic.id, a.id, amount]);
      const pix = await generatePixQr({ ...qrOpts, txid: t?.pix_txid || makePixTxid("CNS") });
      if (!t) {
        const id = makeId("tx");
        await h.run(`
          INSERT INTO transactions (id, clinic_id, patient_id, appointment_id, professional_id, type, category, description, amount_cents, method, status, pix_txid, pix_payload, due_date, created_at)
          VALUES (?, ?, ?, ?, ?, 'income', 'consulta', ?, ?, 'pix', 'pending', ?, ?, ?, ?)
        `, [id, req.clinic.id, a.patient_id, a.id, a.professional_id, description, amount, pix.txid, pix.payload, getSaoPauloTodayDateStr(), nowIso()]);
        t = { id };
      }
      return { t, pix };
    });
    return res.status(201).json({ transactionId: t.id, pix: { payload: pix.payload, qrDataUrl: pix.qrDataUrl, amountCents: amount } });
  });

  /**
   * Recepcao da baixa no pagamento do dia (Pix, dinheiro, cartao) e a tarefa de cobrar some.
   * Com transactionId: confirma o Pix gerado acima. Sem: lanca o recebimento (dinheiro, cartao, Pix direto na chave).
   * Pix gerado e nao usado (pagou de outro jeito) e cancelado para nao ficar "a receber".
   */
  router.post("/fila/:id/pagamento", async (req, res) => {
    if (!hasAccess(req, "recepcao")) return deny(res);
    const a = await getAppt(req);
    if (!a) return res.status(404).json({ error: "Atendimento não encontrado.", code: "NOT_FOUND" });
    const method = METODOS.includes(req.body?.method) ? req.body.method : "pix";
    const ts = nowIso();
    const today = getSaoPauloTodayDateStr();
    const transactionId = req.body?.transactionId ? String(req.body.transactionId) : "";
    const amountBody = Math.round(Number(req.body?.amountCents));
    // Checagem e baixa na mesma transacao: dois pagamentos simultaneos nao viram duas transacoes (D20).
    const out = await db.tx(async (tx) => {
      // Linha do atendimento travada (D20, Postgres): os pagamentos da mesma consulta fazem fila.
      await tx.one(`SELECT id FROM appointments WHERE id = ?${forNoKeyUpdate(tx)}`, [a.id]);
      const pend = transactionId
        ? await tx.one("SELECT * FROM transactions WHERE id = ? AND clinic_id = ? AND appointment_id = ? AND type = 'income' AND status = 'pending'", [transactionId, req.clinic.id, a.id])
        : null;
      let txId;
      if (pend) {
        txId = pend.id;
        await tx.run("UPDATE transactions SET status = 'paid', method = ?, paid_at = ?, due_date = ? WHERE id = ?", [method, ts, today, pend.id]);
      } else {
        // Idempotencia: o Pix informado ja foi baixado (por outra requisicao). Pagamentos manuais separados continuam livres.
        const jaPago = transactionId
          ? await tx.one("SELECT id FROM transactions WHERE id = ? AND clinic_id = ? AND appointment_id = ? AND type = 'income' AND status = 'paid'", [transactionId, req.clinic.id, a.id])
          : null;
        if (jaPago) return { status: 409, body: { error: "Este pagamento já foi registrado.", code: "ALREADY_PAID" } };
        const amount = amountBody;
        if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) return { status: 400, body: { error: "Valor inválido.", code: "INVALID_AMOUNT" } };
        txId = makeId("tx");
        const patient = a.patient_id ? await tx.one("SELECT name FROM patients WHERE id = ?", [a.patient_id]) : null;
        await tx.run(`
          INSERT INTO transactions (id, clinic_id, patient_id, appointment_id, professional_id, type, category, description, amount_cents, method, status, due_date, paid_at, created_at)
          VALUES (?, ?, ?, ?, ?, 'income', 'consulta', ?, ?, ?, 'paid', ?, ?, ?)
        `, [txId, req.clinic.id, a.patient_id, a.id, a.professional_id, `Consulta${patient ? ` · ${patient.name}` : ""}`, amount, method, today, ts, ts]);
      }
      await tx.run("UPDATE transactions SET status = 'cancelled' WHERE clinic_id = ? AND appointment_id = ? AND type = 'income' AND status = 'pending' AND category = 'consulta' AND method = 'pix' AND id != ?", [req.clinic.id, a.id, txId]);
      await tx.run("UPDATE recepcao_tarefas SET done_at = ?, done_by = ? WHERE clinic_id = ? AND appointment_id = ? AND kind = 'cobrar' AND done_at IS NULL", [ts, who(req), req.clinic.id, a.id]);
      return { status: 201, txId };
    });
    if (out.status !== 201) return res.status(out.status).json(out.body);
    await audit(db, req, "fila.pagamento", { meta: { appointmentId: a.id, method, transactionId: out.txId } });
    return res.status(201).json({ ok: true, transactionId: out.txId });
  });

  /** Link da TV com o código: só para quem é da recepção ou da gestão daquela clínica. */
  router.get("/tv/chave", async (req, res) => {
    const slug = String(req.query.slug || "");
    const clinic = slug ? await db.one("SELECT id, slug FROM clinics WHERE slug = ?", [slug]) : await db.one("SELECT id, slug FROM clinics WHERE id = ?", [req.clinic.id]);
    if (!clinic) return res.status(404).json({ error: "Clínica não encontrada.", code: "NOT_FOUND" });
    const m = await db.one("SELECT role, accesses, professional_id FROM clinic_members WHERE clinic_id = ? AND user_id = ?", [clinic.id, req.user.id]);
    const acc = m ? parseAccesses(m.accesses, m.role, m.professional_id) : new Set();
    if (!acc.has("recepcao") && !acc.has("gestao")) return deny(res, "Só a recepção ou a gestão abre a TV.");
    const k = await tvChaveDe(db, clinic.id);
    const path = `/tv/${clinic.slug}?k=${encodeURIComponent(k)}`;
    // M8-T4: link completo no site da clinica (com a raiz, o host dela).
    return res.json({ slug: clinic.slug, key: k, path, url: `${await publicOriginFor(db, clinic, { req })}${path}` });
  });

  /** Caixa de hoje da recepcao: o que entrou hoje, por forma de pagamento, para fechar a gaveta no fim do dia. */
  router.get("/caixa/hoje", async (req, res) => {
    if (!hasAccess(req, "recepcao")) return deny(res);
    const today = getSaoPauloTodayDateStr();
    const rows = await db.all(`
        SELECT t.id, t.amount_cents, t.method, t.category, t.paid_at, t.description, p.name AS patient_name
        FROM transactions t LEFT JOIN patients p ON p.id = t.patient_id AND p.clinic_id = t.clinic_id
        WHERE t.clinic_id = ? AND t.type = 'income' AND t.status = 'paid' AND substr(COALESCE(t.paid_at, ''), 1, 10) >= ?
        ORDER BY t.paid_at DESC LIMIT 300
      `, [req.clinic.id, addDaysToDateStr(today, -1)]);
    const hoje = rows.filter((r) => (toSaoPauloIso(r.paid_at) || "").slice(0, 10) === today);
    const porForma = { pix: 0, dinheiro: 0, cartao_credito: 0, cartao_debito: 0 };
    for (const r of hoje) porForma[r.method] = (porForma[r.method] || 0) + r.amount_cents;
    return res.json({
      date: today,
      totalCents: hoje.reduce((s, r) => s + r.amount_cents, 0),
      porForma,
      itens: hoje.slice(0, 60).map((r) => ({
        id: r.id,
        amountCents: r.amount_cents,
        method: r.method,
        sinal: r.category === "sinal_pix",
        hora: (toSaoPauloIso(r.paid_at) || "").slice(11, 16),
        paciente: r.patient_name || r.description || "",
      })),
    });
  });

  // ------------------------------------------------------------------ Tarefas da recepcao

  router.get("/tarefas", async (req, res) => {
    if (!hasAccess(req, "recepcao")) return deny(res);
    const rows = await db.all(`
        SELECT t.*, p.name AS patient_name, p.phone AS patient_phone
        FROM recepcao_tarefas t LEFT JOIN patients p ON p.id = t.patient_id AND p.clinic_id = t.clinic_id
        WHERE t.clinic_id = ? AND (t.done_at IS NULL OR t.done_at >= ?)
        ORDER BY t.done_at IS NOT NULL, COALESCE(t.due_date, '9999') ASC, t.created_at ASC
        LIMIT 200
      `, [req.clinic.id, `${getSaoPauloTodayDateStr()}T00:00:00`]);
    return res.json({ tasks: rows.map(formatTask) });
  });

  router.post("/tarefas/:id/concluir", async (req, res) => {
    if (!hasAccess(req, "recepcao")) return deny(res);
    const ok = await db.tx(async (tx) => {
      const t = await tx.one(`SELECT * FROM recepcao_tarefas WHERE id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [req.params.id, req.clinic.id]);
      if (!t) return false;
      await tx.run("UPDATE recepcao_tarefas SET done_at = ?, done_by = ? WHERE id = ?", [nowIso(), who(req), t.id]);
      if (t.exam_id && t.kind === "exame_entregar") {
        await tx.run("UPDATE exames SET status = 'entregue', delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND clinic_id = ?", [nowIso(), t.exam_id, req.clinic.id]);
      }
      return true;
    });
    if (!ok) return res.status(404).json({ error: "Tarefa não encontrada.", code: "NOT_FOUND" });
    return res.json({ ok: true });
  });

  // ------------------------------------------------------------------ Exames

  const EXAM_SELECT = "SELECT e.*, p.name AS patient_name FROM exames e LEFT JOIN patients p ON p.id = e.patient_id";
  // Dentro de uma tx (h != db) trava a linha do exame (D20); OF e: o LEFT JOIN nao aceita a trava sem alvo.
  const getExam = (req, h = db) => h.one(`${EXAM_SELECT} WHERE e.id = ? AND e.clinic_id = ?${h === db ? "" : forNoKeyUpdate(h, "e")}`, [req.params.id, req.clinic.id]);

  router.get("/exames", async (req, res) => {
    const where = ["e.clinic_id = ?"];
    const args = [req.clinic.id];
    if (req.query.patientId) {
      where.push("e.patient_id = ?");
      args.push(String(req.query.patientId));
    }
    if (EXAM_STATUSES.includes(String(req.query.status))) {
      where.push("e.status = ?");
      args.push(String(req.query.status));
    } else if (req.query.open === "1") {
      where.push("e.status != 'entregue'");
    }
    const rows = await db.all(`${EXAM_SELECT} WHERE ${where.join(" AND ")} ORDER BY e.requested_at DESC LIMIT 300`, args);
    return res.json({ exams: rows.map((e) => formatExam(e, req)) });
  });

  router.post("/exames", async (req, res) => {
    if (!hasAccess(req, "profissional", "enfermagem")) return deny(res);
    const body = req.body || {};
    const patient = await db.one("SELECT id FROM patients WHERE id = ? AND clinic_id = ?", [String(body.patientId || ""), req.clinic.id]);
    if (!patient) return res.status(404).json({ error: "Paciente não encontrado.", code: "NOT_FOUND" });
    const names = (Array.isArray(body.names) ? body.names : [body.name])
      .map((n) => cleanText(n, 120))
      .filter(Boolean)
      .slice(0, 20);
    if (!names.length) return res.status(400).json({ error: "Informe ao menos um exame.", code: "EMPTY" });
    const appt = body.appointmentId ? await db.one("SELECT id FROM appointments WHERE id = ? AND clinic_id = ?", [String(body.appointmentId), req.clinic.id]) : null;
    const ts = nowIso();
    const ids = [];
    // Pedido de varios exames: tudo ou nada.
    await db.tx(async (tx) => {
      for (const name of names) {
        const id = makeId("exm");
        await tx.run("INSERT INTO exames (id, clinic_id, patient_id, appointment_id, name, status, requested_by, requested_at) VALUES (?, ?, ?, ?, ?, 'pedido', ?, ?)", [id, req.clinic.id, patient.id, appt?.id || null, name, who(req), ts]);
        ids.push(id);
      }
    });
    const rows = [];
    for (const id of ids) rows.push(await db.one(`${EXAM_SELECT} WHERE e.id = ?`, [id]));
    return res.status(201).json({ exams: rows.map((e) => formatExam(e, req)) });
  });

  // Arquivo de paciente pelo `file_path`: chave do storage (M4) ou, so leitura, o caminho em disco
  // de antes do M4 dentro de `raizAntiga`. null = nao existe. Chave fora de `clinics/<clinica>/`
  // da clinica ativa tambem e "nao existe" (revisao do M4, M7: segunda trava alem do WHERE clinic_id).
  async function abrirArquivo(ref, raizAntiga, clinicId) {
    if (isStorageKey(ref)) {
      if (!String(ref).startsWith(`clinics/${String(clinicId || "").replace(/[^\w-]/g, "")}/`)) return null;
      try {
        return await storage.getStream(ref);
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    }
    const root = path.resolve(raizAntiga);
    const fp = path.resolve(String(ref || ""));
    if (!fp.startsWith(root + path.sep)) return null;
    try {
      const st = await fs.promises.stat(fp);
      return st.isFile() ? { stream: fs.createReadStream(fp), contentType: "", size: st.size } : null;
    } catch {
      return null;
    }
  }

  // Apaga o arquivo (depois do commit). No storage, falha vira job `storage.del` com retentativa
  // (revisao do M4, M1); arquivo antigo em disco, so log (o registro ja saiu).
  async function apagarArquivo(ref, raizAntiga) {
    try {
      if (isStorageKey(ref)) return await apagarOuAgendar(storage, db, ref, log);
      const root = path.resolve(raizAntiga);
      const fp = path.resolve(String(ref || ""));
      if (fp.startsWith(root + path.sep)) await fs.promises.rm(fp, { force: true });
    } catch (err) {
      log.error?.(`[arquivos] nao apagou ${ref}: ${err?.message || err}`);
    }
    return undefined;
  }

  async function servirArquivo(req, res, ref, raizAntiga, mime, nome) {
    let obj;
    try {
      obj = await abrirArquivo(ref, raizAntiga, req.clinic.id);
    } catch (err) {
      log.error?.(`[arquivos] storage falhou ao ler ${ref}: ${err?.message || err}`);
      return res.status(503).json(ARQUIVO_FORA);
    }
    if (!obj) return res.status(404).json({ error: "Arquivo não encontrado.", code: "NOT_FOUND" });
    return sendPatientFile(res, obj, mime, nome, { head: req.method === "HEAD" });
  }

  /**
   * Resultado chegou (com ou sem arquivo). Quem anexa nao precisa ver o conteudo depois.
   * O arquivo sobe para o storage antes da tx (nada de I/O externo dentro dela), numa chave nova;
   * se a tx recusar, a chave sai; se trocar um arquivo antigo, o antigo sai depois do commit.
   */
  router.post("/exames/:id/chegou", async (req, res) => {
    if (!hasAccess(req, "recepcao", "enfermagem", "profissional")) return deny(res);
    const naoAchou = { status: 404, body: { error: "Exame não encontrado.", code: "NOT_FOUND" } };
    const entregue = { status: 409, body: { error: "Este exame já foi entregue.", code: "INVALID_STATE" } };
    let upload = null;
    const f = req.body?.file;
    if (f && f.dataBase64) {
      const e0 = await getExam(req);
      if (!e0) return res.status(naoAchou.status).json(naoAchou.body);
      if (e0.status === "entregue") return res.status(entregue.status).json(entregue.body);
      const ext = ALLOWED_FILE[f.mime];
      if (!ext) return res.status(400).json({ error: "Envie PDF, JPG ou PNG.", code: "INVALID_FILE" });
      const buf = Buffer.from(String(f.dataBase64), "base64");
      if (!buf.length || buf.length > MAX_FILE_BYTES) return res.status(400).json({ error: "Arquivo vazio ou maior que 8 MB.", code: "INVALID_FILE" });
      if (!fileLooksRight(f.mime, buf)) return res.status(400).json({ error: "O arquivo não é o que diz ser.", code: "INVALID_FILE" });
      const key = storageKey(req.clinic.id, "exames", `${e0.id}_${crypto.randomBytes(6).toString("hex")}${ext}`);
      try {
        await storage.put(key, buf, { contentType: f.mime });
      } catch (err) {
        log.error?.(`[arquivos] storage falhou ao gravar ${key}: ${err?.message || err}`);
        return res.status(503).json(ARQUIVO_FORA);
      }
      // Se o processo cair antes do commit, a guarda apaga o objeto que ninguem referencia.
      await guardarUpload(db, key, log);
      upload = { name: cleanText(f.name || `resultado${ext}`, 120), key, mime: f.mime, bytes: buf.length };
    }
    let out;
    try {
      out = await db.tx(async (tx) => {
        // Com arquivo, a trava consultiva da cota vem antes da linha do exame (M2-T5).
        if (upload) await travarLimite(tx, req.clinic.account_id, "storage_mb");
        // Linha do exame travada (FOR NO KEY UPDATE) ANTES de ler file_path: duas chamadas
        // simultaneas veem o arquivo uma da outra e cada uma apaga o que trocou (revisao do M4, I2).
        const e = await getExam(req, tx);
        if (!e) return naoAchou;
        if (e.status === "entregue") return entregue;
        // Limite de armazenamento (M7-T3): o resultado do exame ainda nao guarda o tamanho (so os
        // anexos somam), mas o envio nao passa do que falta na cota. Se recusar, a chave sai no catch.
        if (upload) await assertLimit(tx, req.clinic.account_id, "storage_mb", { bytes: upload.bytes });
        const ts = nowIso();
        await tx.run(`
          UPDATE exames SET status = CASE WHEN status = 'pedido' THEN 'chegou' ELSE status END, arrived_at = COALESCE(arrived_at, ?),
            file_name = COALESCE(?, file_name), file_path = COALESCE(?, file_path), file_mime = COALESCE(?, file_mime)
          WHERE id = ?
        `, [ts, upload?.name ?? null, upload?.key ?? null, upload?.mime ?? null, e.id]);
        return { status: 200, antigo: upload && e.file_path && e.file_path !== upload.key ? e.file_path : null };
      });
    } catch (err) {
      if (upload) await apagarArquivo(upload.key, examesDir);
      throw err;
    }
    if (out.status !== 200) {
      if (upload) await apagarArquivo(upload.key, examesDir);
      return res.status(out.status).json(out.body);
    }
    if (out.antigo) await apagarArquivo(out.antigo, examesDir);
    return res.json({ exam: formatExam(await getExam(req), req) });
  });

  router.get("/exames/:id/arquivo", async (req, res) => {
    if (!hasClinicalAccess(req)) return deny(res, "O resultado do exame é visto pela equipe clínica.");
    const e = await getExam(req);
    if (!e || !e.file_path) return res.status(404).json({ error: "Sem arquivo.", code: "NOT_FOUND" });
    return servirArquivo(req, res, e.file_path, examesDir, e.file_mime, e.file_name || "resultado");
  });

  // ---------------------------------------------------------------------------
  // Anexos do atendimento: foto, laudo, documento. So a equipe clinica ve.
  const anexosRoot = path.join(examesDir, "anexos");
  const formatAnexo = (a) => ({
    id: a.id,
    patientId: a.patient_id,
    appointmentId: a.appointment_id || null,
    title: a.title || "",
    fileName: a.file_name,
    mime: a.file_mime,
    sizeBytes: Number(a.size_bytes || 0),
    createdBy: a.created_by,
    createdAt: a.created_at,
    mine: false,
  });
  const getAnexo = (req) => db.one("SELECT * FROM anexos WHERE id = ? AND clinic_id = ?", [req.params.id, req.clinic.id]);

  router.get("/anexos", async (req, res) => {
    if (!hasClinicalAccess(req)) return deny(res, "Anexos do atendimento são vistos pela equipe clínica.");
    const patientId = String(req.query.patientId || "");
    const rows = await db.all("SELECT * FROM anexos WHERE clinic_id = ? AND patient_id = ? ORDER BY created_at DESC LIMIT 200", [req.clinic.id, patientId]);
    return res.json({ anexos: rows.map((a) => ({ ...formatAnexo(a), mine: a.created_by_user === req.user.id })) });
  });

  router.post("/anexos", async (req, res) => {
    if (!hasClinicalAccess(req)) return deny(res, "Anexos do atendimento são feitos pela equipe clínica.");
    const body = req.body || {};
    const patient = await db.one("SELECT id FROM patients WHERE id = ? AND clinic_id = ?", [String(body.patientId || ""), req.clinic.id]);
    if (!patient) return res.status(404).json({ error: "Paciente não encontrado.", code: "NOT_FOUND" });
    const appt = body.appointmentId
      ? await db.one("SELECT id FROM appointments WHERE id = ? AND clinic_id = ? AND patient_id = ?", [String(body.appointmentId), req.clinic.id, patient.id])
      : null;
    const f = body.file || {};
    const ext = ALLOWED_FILE[f.mime];
    if (!ext) return res.status(400).json({ error: "Envie PDF, JPG ou PNG.", code: "INVALID_FILE" });
    const buf = Buffer.from(String(f.dataBase64 || ""), "base64");
    if (!buf.length || buf.length > MAX_FILE_BYTES) return res.status(400).json({ error: "Arquivo vazio ou maior que 8 MB.", code: "INVALID_FILE" });
    if (!fileLooksRight(f.mime, buf)) return res.status(400).json({ error: "O arquivo não é o que diz ser.", code: "INVALID_FILE" });
    const id = makeId("anx");
    const key = storageKey(req.clinic.id, "anexos", `${id}${ext}`);
    try {
      await storage.put(key, buf, { contentType: f.mime });
    } catch (err) {
      log.error?.(`[arquivos] storage falhou ao gravar ${key}: ${err?.message || err}`);
      return res.status(503).json(ARQUIVO_FORA);
    }
    await guardarUpload(db, key, log);
    const name = cleanText(String(f.name || "").replace(/[\u0000-\u001f\\/]/g, ""), 120) || `anexo${ext}`;
    try {
      // Limite de armazenamento (M7-T3) e gravacao na mesma tx: dois envios no fim da cota nao passam
      // juntos. Se a tx desfaz, a chave do storage sai (catch).
      await db.tx(async (tx) => {
        await assertLimit(tx, req.clinic.account_id, "storage_mb", { bytes: buf.length });
        await tx.run(`
          INSERT INTO anexos (id, clinic_id, patient_id, appointment_id, title, file_name, file_path, file_mime, size_bytes, created_by_user, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [id, req.clinic.id, patient.id, appt?.id || null, cleanText(body.title, 120), name, key, f.mime, buf.length, req.user.id, who(req), nowIso()]);
      });
    } catch (err) {
      await apagarArquivo(key, anexosRoot);
      throw err;
    }
    await audit(db, req, "patient.file_attached", { meta: { patientId: patient.id, anexoId: id } });
    const row = await db.one("SELECT * FROM anexos WHERE id = ?", [id]);
    return res.status(201).json({ anexo: { ...formatAnexo(row), mine: true } });
  });

  router.get("/anexos/:id/arquivo", async (req, res) => {
    if (!hasClinicalAccess(req)) return deny(res, "Anexos do atendimento são vistos pela equipe clínica.");
    const a = await getAnexo(req);
    if (!a) return res.status(404).json({ error: "Anexo não encontrado.", code: "NOT_FOUND" });
    return servirArquivo(req, res, a.file_path, anexosRoot, a.file_mime, a.file_name);
  });

  router.delete("/anexos/:id", async (req, res) => {
    if (!hasClinicalAccess(req)) return deny(res);
    const a = await getAnexo(req);
    if (!a) return res.status(404).json({ error: "Anexo não encontrado.", code: "NOT_FOUND" });
    if (a.created_by_user !== req.user.id && !hasAccess(req, "gestao")) return deny(res, "Só quem anexou ou a gestão apaga este arquivo.");
    await db.run("DELETE FROM anexos WHERE id = ?", [a.id]);
    await apagarArquivo(a.file_path, anexosRoot);
    await audit(db, req, "patient.file_removed", { meta: { patientId: a.patient_id, anexoId: a.id } });
    return res.json({ ok: true });
  });

  /** Profissional avalia: o resultado fica no prontuario; a recepcao recebe so o recado e o que fazer. */
  router.post("/exames/:id/avaliar", async (req, res) => {
    if (!hasAccess(req, "profissional")) return deny(res);
    const e = await getExam(req);
    if (!e) return res.status(404).json({ error: "Exame não encontrado.", code: "NOT_FOUND" });
    const acao = req.body?.acao === "agendar_retorno" ? "agendar_retorno" : "entregar";
    const recado = cleanText(req.body?.recado, 300) || (acao === "entregar" ? "Pode entregar ao paciente." : "Agendar retorno para mostrar o resultado.");
    const ts = nowIso();
    // Avaliacao e tarefa da recepcao juntas: nao fica avaliado sem a tarefa.
    await db.tx(async (tx) => {
      await tx.run("UPDATE exames SET status = 'avaliado', evaluated_at = ?, arrived_at = COALESCE(arrived_at, ?), result_note = ?, result_value = ?, unit = ?, ref_range = ?, is_critical = ?, recado = ?, acao = ? WHERE id = ?", [
        ts,
        ts,
        cleanText(req.body?.resultNote, 2000),
        cleanText(req.body?.resultValue, 80),
        cleanText(req.body?.unit, 40),
        cleanText(req.body?.refRange, 100),
        req.body?.isCritical ? 1 : 0,
        recado,
        acao,
        e.id,
      ]);
      await addTask(req.clinic.id, {
        patientId: e.patient_id,
        examId: e.id,
        kind: acao === "entregar" ? "exame_entregar" : "exame_retorno",
        title: acao === "entregar" ? `Entregar resultado: ${e.name}` : `Agendar retorno (exame ${e.name})`,
        detail: recado,
        dueDate: getSaoPauloTodayDateStr(),
        by: who(req),
      }, tx);
    });
    return res.json({ exam: formatExam(await getExam(req), req) });
  });

  /**
   * [upstream-pront] Ciencia nominal (read-back) de quem atende sobre resultado critico.
   * Marca o exame como critico, grava quem, quando e a conduta, e vai para a auditoria.
   */
  router.post("/exames/:id/acknowledge", async (req, res) => {
    if (!hasAccess(req, "profissional")) return deny(res, "Apenas o profissional confirma ciência de valor crítico.");
    // [integracao] exame de paciente fora da carteira (escopo "own"): mesma recusa da ficha.
    const doExame = await getExam(req);
    const negado = doExame ? await negacaoDoEscopo(db, req, doExame.patient_id) : null;
    if (negado) return res.status(negado.status).json(negado.body);
    const note = cleanText(req.body?.note, 400);
    const ts = nowIso();
    const e = await db.tx(async (tx) => {
      const ex = await getExam(req, tx);
      if (!ex) return null;
      await tx.run("UPDATE exames SET is_critical = 1, acknowledged_by = ?, acknowledged_at = ?, ack_note = ? WHERE id = ? AND clinic_id = ?", [who(req), ts, note, ex.id, req.clinic.id]);
      return ex;
    });
    if (!e) return res.status(404).json({ error: "Exame não encontrado.", code: "NOT_FOUND" });
    await audit(db, req, "exam.critical_acknowledged", { status: 200, meta: { examId: e.id, patientId: e.patient_id } });
    return res.json({ exam: formatExam(await getExam(req), req) });
  });

  router.post("/exames/:id/entregue", async (req, res) => {
    if (!hasAccess(req, "recepcao")) return deny(res);
    const ts = nowIso();
    const out = await db.tx(async (tx) => {
      const e = await getExam(req, tx);
      if (!e) return { status: 404, body: { error: "Exame não encontrado.", code: "NOT_FOUND" } };
      if (e.status !== "avaliado") return { status: 409, body: { error: "O profissional ainda não avaliou este exame.", code: "NOT_EVALUATED" } };
      await tx.run("UPDATE exames SET status = 'entregue', delivered_at = ? WHERE id = ?", [ts, e.id]);
      await tx.run("UPDATE recepcao_tarefas SET done_at = ?, done_by = ? WHERE clinic_id = ? AND exam_id = ? AND done_at IS NULL", [ts, who(req), req.clinic.id, e.id]);
      return { status: 200 };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    return res.json({ exam: formatExam(await getExam(req), req) });
  });

  // [upstream-sus] Dados do profissional (CBO, conselho, CPF, CNS, INE) -------------------------

  const UFS = ["AC", "AL", "AM", "AP", "BA", "CE", "DF", "ES", "GO", "MA", "MG", "MS", "MT", "PA", "PB", "PE", "PI", "PR", "RJ", "RN", "RO", "RR", "RS", "SC", "SE", "SP", "TO"];
  const CONSELHOS = ["CRM", "CRO", "CREFITO"];

  /**
   * Dados do profissional para agenda, prontuário e BPA: CBO (só os liberados),
   * conselho/UF/número, CPF, CNS e INE da equipe. Campo ausente = não mexe.
   * Devolve { set: {coluna: valor} } ou { error, code }.
   */
  function lerDadosProfissional(body, { exigirCbo = false } = {}) {
    const set = {};
    const has = (k) => body && Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined && body[k] !== null;
    if (has("cboCode") && String(body.cboCode).trim()) {
      const info = cboInfo(body.cboCode);
      if (!info) return { error: CBO_FORA_DA_LISTA, code: "CBO_NOT_ALLOWED" };
      set.cbo_code = formatCbo(info.codigo);
      set.specialty_key = specialtyFromCbo(info.codigo);
      if (!has("council")) set.council = info.conselho;
    } else if (exigirCbo) {
      return { error: "Selecione o CBO do profissional.", code: "CBO_REQUIRED" };
    }
    if (has("council")) {
      const c = String(body.council).trim().toUpperCase();
      if (c && !CONSELHOS.includes(c)) return { error: "Conselho inválido (CRM, CRO ou CREFITO).", code: "INVALID_COUNCIL" };
      set.council = c;
    }
    if (has("councilUf")) {
      const uf = String(body.councilUf).trim().toUpperCase();
      if (uf && !UFS.includes(uf)) return { error: "UF do conselho inválida.", code: "INVALID_UF" };
      set.council_uf = uf;
    }
    if (has("councilNumber")) {
      const n = String(body.councilNumber).trim().toUpperCase().replace(/\s+/g, "");
      if (n && !/^[0-9A-Z./-]{1,15}$/.test(n)) return { error: "Número do conselho inválido.", code: "INVALID_COUNCIL_NUMBER" };
      set.council_number = n;
    }
    if (has("cpf")) {
      const cpf = String(body.cpf).replace(/\D/g, "");
      if (cpf && !validCpf(cpf)) return { error: "CPF inválido: confira os números.", code: "INVALID_CPF" };
      set.cpf = cpf;
    }
    if (has("cns")) {
      const cns = String(body.cns).replace(/\D/g, "");
      if (cns && !validCns(cns)) return { error: "CNS inválido: o cartão do SUS tem 15 números e o último confere os outros.", code: "INVALID_CNS" };
      set.cns = cns;
    }
    if (has("ine")) {
      const ine = String(body.ine).replace(/\D/g, "");
      if (ine && ine.length !== 10) return { error: "O INE da equipe tem 10 números.", code: "INVALID_INE" };
      set.ine = ine;
    }
    if (has("professionalRole") && String(body.professionalRole).trim()) set.role = String(body.professionalRole).trim().slice(0, 120);
    return { set };
  }

  /**
   * CPF ou CNS que já é de outro cadastro da clínica? Trava o documento antes (D20): dois
   * cadastros com o mesmo CPF ao mesmo tempo não passam. `profId` null = cadastro novo.
   */
  async function docDuplicado(req, profId, set, h) {
    for (const [col, label] of [["cpf", "CPF"], ["cns", "CNS"]]) {
      const val = set[col];
      if (!val) continue;
      await lockResource(h, "profissional-doc", `${req.clinic.id}:${col}:${val}`);
      const other = await h.one(`SELECT name FROM professionals WHERE clinic_id = ? AND ${col} = ? AND id != ? LIMIT 1`, [req.clinic.id, val, profId || ""]);
      if (other) return { error: `Esse ${label} já está no cadastro de ${other.name}.`, code: "DUPLICATE_PROFESSIONAL_DOC" };
    }
    return null;
  }

  /** Grava os dados no cadastro do profissional e refaz o texto do registro ("CRM-SP 123456"). */
  async function gravarDadosProfissional(req, profId, set, h) {
    const conflito = await docDuplicado(req, profId, set, h);
    if (conflito) return conflito;
    const cols = Object.keys(set);
    if (cols.length) {
      await h.run(`UPDATE professionals SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ? AND clinic_id = ?`, [...cols.map((c) => set[c]), profId, req.clinic.id]);
    }
    const p = await h.one("SELECT council, council_uf, council_number, registry FROM professionals WHERE id = ? AND clinic_id = ?", [profId, req.clinic.id]);
    if (p && p.council_number) {
      const registry = `${p.council || "Registro"}${p.council_uf ? `-${p.council_uf}` : ""} ${p.council_number}`;
      if (registry !== p.registry) await h.run("UPDATE professionals SET registry = ? WHERE id = ? AND clinic_id = ?", [registry, profId, req.clinic.id]);
    }
    return null;
  }

  function formatProfDados(p) {
    const info = cboInfo(p.cbo_code);
    return {
      id: p.id,
      name: p.name,
      role: p.role,
      cboCode: p.cbo_code || "",
      cboDescricao: info?.descricao || "",
      cboGrupo: info?.grupo || "",
      cboLiberado: Boolean(info),
      specialtyKey: p.specialty_key || "",
      registry: p.registry || "",
      council: p.council || "",
      councilUf: p.council_uf || "",
      councilNumber: p.council_number || "",
      cpf: p.cpf || "",
      cns: p.cns || "",
      ine: p.ine || "",
    };
  }

  /** Lista de CBOs liberados, por grupo (cadastro de profissional). */
  router.get("/cbos", (_req, res) => {
    res.set("Cache-Control", "private, max-age=3600");
    return res.json({ grupos: listarCbosLiberados() });
  });

  /** Dados profissionais (CBO, conselho, CPF, CNS, INE) de um cadastro da agenda. Só a gestão. */
  router.put("/profissionais/:id/dados", async (req, res) => {
    if (!hasAccess(req)) return deny(res, "Só a gestão muda os dados dos profissionais.");
    const dados = lerDadosProfissional(req.body || {});
    // Releitura e gravação na mesma transação (D20): a trava do documento vem antes da linha.
    const out = await db.tx(async (tx) => {
      const existe = await tx.one("SELECT id FROM professionals WHERE id = ? AND clinic_id = ?", [req.params.id, req.clinic.id]);
      if (!existe) return { status: 404, body: { error: "Profissional não encontrado.", code: "NOT_FOUND" } };
      if (dados.error) return { status: 400, body: { error: dados.error, code: dados.code } };
      const conflito = await docDuplicado(req, existe.id, dados.set, tx);
      if (conflito) return { status: 409, body: conflito };
      await tx.one(`SELECT id FROM professionals WHERE id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [existe.id, req.clinic.id]);
      const err = await gravarDadosProfissional(req, existe.id, dados.set, tx);
      if (err) return { status: 409, body: err };
      return { status: 200, prof: await tx.one("SELECT * FROM professionals WHERE id = ? AND clinic_id = ?", [existe.id, req.clinic.id]) };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    await audit(db, req, "professional.data_updated", { meta: { professionalId: out.prof.id, changedFields: Object.keys(dados.set) } });
    return res.json({ professional: formatProfDados(out.prof) });
  });

  // ------------------------------------------------------------------ Acessos da equipe

  /**
   * Cadastro na agenda de quem atende (equipe Consultório).
   * - professionalId de um cadastro que já existe: liga (se não estiver ligado a outra pessoa);
   * - vazio ou "new": cria o profissional na hora, com o nome da pessoa, e ele já aparece na agenda e no site.
   * Os dados profissionais (CBO, conselho, CPF, CNS, INE) vão junto; o CBO é obrigatório no
   * cadastro novo [upstream-sus]. Devolve { id, created } ou { error }.
   */
  async function ligarProfissional(req, { userId = null, name, professionalId, professionalRole, registry, keepId = null, ...resto }, h = db) {
    const wanted = String(professionalId || "").trim();
    const body = { ...resto, professionalRole };
    const existente = wanted && wanted !== "new" ? wanted : !wanted && keepId ? keepId : null;
    if (existente) {
      const prof = await h.one("SELECT id FROM professionals WHERE id = ? AND clinic_id = ?", [existente, req.clinic.id]);
      // Cadastro que ja era da pessoa e sumiu: fica como antes (so o escolhido agora e conferido).
      if (!prof) return existente === wanted ? { error: "Profissional inválido.", code: "INVALID_PROFESSIONAL" } : { id: keepId, created: false };
      const dados = lerDadosProfissional(body);
      if (dados.error) return dados;
      if (existente === wanted) {
        // Um cadastro da agenda, uma pessoa: trava o vinculo antes de conferir quem ja o tem (D20).
        await lockResource(h, "profissional-vinculo", `${req.clinic.id}:${prof.id}`);
        const taken = await h.one("SELECT u.name FROM clinic_members m JOIN users u ON u.id = m.user_id WHERE m.clinic_id = ? AND m.professional_id = ? AND m.user_id != ?", [req.clinic.id, prof.id, userId || ""]);
        if (taken) return { error: `Esse cadastro da agenda já é de ${taken.name}.`, code: "PROFESSIONAL_TAKEN" };
      }
      const err = await gravarDadosProfissional(req, prof.id, dados.set, h);
      if (err) return err;
      return { id: prof.id, created: false };
    }
    const dados = lerDadosProfissional(body, { exigirCbo: true });
    if (dados.error) return dados;
    // Documento repetido barra antes de criar (o retorno com erro não desfaz a tx de quem chama).
    const conflito = await docDuplicado(req, null, dados.set, h);
    if (conflito) return conflito;
    await assertLimit(h, req.clinic.account_id, "professionals"); // M7-T3
    const id = makeId("prof");
    const info = cboInfo(dados.set.cbo_code);
    await h.run(`
      INSERT INTO professionals (id, clinic_id, name, role, cbo_code, specialty_key, registry, bio, avatar_url, room_name, commission_pct, slot_interval_min, schedule_json, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, '', '/clinica/medico-1.webp', 'Consultório 01', 45, 30, '{}', 1, ?)
    `, [
      id,
      req.clinic.id,
      String(name || "").trim().slice(0, 120) || "Profissional",
      dados.set.role || info?.descricao || "Profissional de saúde",
      dados.set.cbo_code,
      dados.set.specialty_key,
      String(registry || "").trim().slice(0, 80),
      nowIso(),
    ]);
    const { cbo_code: _c, specialty_key: _s, role: _r, ...rest } = dados.set;
    const err = await gravarDadosProfissional(req, id, rest, h);
    if (err) return err;
    // A auditoria fica a cargo de quem chama, depois da tx (um erro de SQL na auditoria derrubaria a tx no Postgres).
    return { id, created: true };
  }

  router.get("/acessos", async (req, res) => {
    if (!hasAccess(req)) return deny(res, "Só a gestão vê os acessos da equipe.");
    const rows = await db.all(`
        SELECT u.id, u.name, u.email, u.totp_enabled, m.role, m.accesses, m.professional_id
        FROM clinic_members m JOIN users u ON u.id = m.user_id
        WHERE m.clinic_id = ? ORDER BY u.name
      `, [req.clinic.id]);
    // linkedUserId: de quem já é o cadastro da agenda (um cadastro, uma pessoa).
    const professionals = (await db.all(`
        SELECT p.*,
          (SELECT m.user_id FROM clinic_members m WHERE m.clinic_id = p.clinic_id AND m.professional_id = p.id LIMIT 1) AS linked_user_id
        FROM professionals p WHERE p.clinic_id = ? AND p.active = 1 ORDER BY p.name
      `, [req.clinic.id]))
      .map((p) => ({ ...formatProfDados(p), linkedUserId: p.linked_user_id || null })); // [upstream-sus] com os dados profissionais
    return res.json({
      members: rows.map((r) => ({
        id: r.id,
        name: r.name,
        email: r.email,
        role: r.role,
        accesses: [...parseAccesses(r.accesses, r.role, r.professional_id)],
        professionalId: r.professional_id || null,
        totpEnabled: Boolean(Number(r.totp_enabled)), // [upstream-seg]
      })),
      professionals,
    });
  });

  router.put("/acessos/:userId", async (req, res) => {
    if (!hasAccess(req)) return deny(res, "Só a gestão muda acessos.");
    const negado = (error) => ({ status: 403, body: { error, code: "ROLE_FORBIDDEN" } });
    // Leitura do membro, vinculo com a agenda e gravacao na mesma transacao (D20).
    const out = await db.tx(async (tx) => {
      const m = await tx.one(`SELECT role, professional_id FROM clinic_members WHERE user_id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [req.params.userId, req.clinic.id]);
      if (!m) return { status: 404, body: { error: "Pessoa não encontrada na equipe.", code: "NOT_FOUND" } };
      const list = (Array.isArray(req.body?.accesses) ? req.body.accesses : []).filter((a) => ACCESSES.includes(a));
      if (!list.length) return { status: 400, body: { error: "Escolha ao menos um acesso.", code: "EMPTY" } };
      if (m.role === "owner" && !list.includes("gestao")) return { status: 400, body: { error: "O dono da clínica sempre mantém a gestão.", code: "OWNER_NEEDS_GESTAO" } };
      const alvoGestao = m.role === "owner" || m.role === "admin";
      if ((alvoGestao || list.includes("gestao")) && m.role !== "owner" && req.clinicRole !== "owner") {
        return negado("Só o dono da clínica dá ou tira o acesso de gestão.");
      }
      let professionalId = null;
      let professionalCreated = false;
      let auditarCriado = false;
      if (list.includes("profissional")) {
        const nome = (await tx.one("SELECT name FROM users WHERE id = ?", [req.params.userId]))?.name;
        const lig = await ligarProfissional(req, { ...(req.body || {}), userId: req.params.userId, name: nome, keepId: m.professional_id }, tx);
        if (lig.error) return { status: 400, body: { error: lig.error, code: lig.code } };
        professionalId = lig.id;
        professionalCreated = lig.created;
        auditarCriado = lig.created;
      } else if (req.body?.professionalId) {
        // Sem Consultório o vínculo é opcional (ex.: dono que também aparece na agenda).
        // [upstream-sus] Os dados profissionais (CBO no cadastro novo) vão junto.
        const lig = await ligarProfissional(req, { ...(req.body || {}), name: undefined, professionalId: req.body.professionalId, userId: req.params.userId }, tx);
        if (lig.error) return { status: 400, body: { error: lig.error, code: lig.code } };
        professionalId = lig.id;
        // So para a auditoria: a resposta continua com professionalCreated=false neste ramo.
        auditarCriado = lig.created;
      }
      // Atendente passa a ser so um nome antigo para "recepcao"; o papel fica coerente com a gestao.
      const role = m.role === "owner" ? "owner" : list.includes("gestao") ? "admin" : "atendente";
      await tx.run("UPDATE clinic_members SET accesses = ?, professional_id = ?, role = ? WHERE user_id = ? AND clinic_id = ?", [list.join(","), professionalId, role, req.params.userId, req.clinic.id]);
      return { status: 200, list, professionalId, professionalCreated, auditarCriado, role };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    if (out.auditarCriado) await audit(db, req, "professional.created_with_staff", { meta: { professionalId: out.professionalId, userId: req.params.userId } });
    await audit(db, req, "staff.accesses_changed", { meta: { userId: req.params.userId, accesses: out.list } });
    return res.json({ ok: true, accesses: out.list, professionalId: out.professionalId, professionalCreated: out.professionalCreated, role: out.role });
  });

  // ------------------------------------------------------------------ Funcionários (dono e gestão)

  /** Pode mexer nesta pessoa? Ninguém mexe no dono nem em si mesmo por aqui; só o dono mexe em quem é da gestão. */
  async function podeMexer(req, userId, h = db) {
    const nega = (status, error, code) => ({ erro: { status, body: { error, code } } });
    if (!hasAccess(req)) return nega(403, "Só a gestão cuida dos funcionários.", "ROLE_FORBIDDEN");
    // Dentro de uma tx (h != db) a linha do membro fica travada ate o fim (D20).
    const m = await h.one(`SELECT role FROM clinic_members WHERE user_id = ? AND clinic_id = ?${h === db ? "" : forUpdate(h)}`, [userId, req.clinic.id]);
    if (!m) return nega(404, "Pessoa não encontrada na equipe.", "NOT_FOUND");
    if (userId === req.user.id) return nega(400, "Para a sua própria conta, use o seu perfil.", "SELF");
    if (m.role === "owner") return nega(403, "O dono da clínica não pode ser alterado por aqui.", "ROLE_FORBIDDEN");
    if (m.role === "admin" && req.clinicRole !== "owner") return nega(403, "Só o dono da clínica mexe em quem é da gestão.", "ROLE_FORBIDDEN");
    return { m };
  }

  const SENHA_MIN = 10;
  const senhaOk = (s) => typeof s === "string" && s.length >= SENHA_MIN && s.length <= 256;

  // Cadastrar funcionário: nome, e-mail, senha inicial e equipes.
  router.post("/acessos", async (req, res) => {
    if (!hasAccess(req)) return deny(res, "Só a gestão cadastra funcionários.");
    const bloqueio = await bloqueioEmailNaoVerificado(db, req.clinic);
    if (bloqueio) return res.status(bloqueio[0]).json(bloqueio[1]);
    const name = String(req.body?.name || "").trim().slice(0, 120);
    const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
    const password = req.body?.password;
    const list = (Array.isArray(req.body?.accesses) ? req.body.accesses : []).filter((a) => ACCESSES.includes(a));
    if (!name) return res.status(400).json({ error: "Informe o nome.", code: "INVALID_NAME" });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "E-mail inválido.", code: "INVALID_EMAIL" });
    if (!list.length) return res.status(400).json({ error: "Escolha ao menos uma equipe.", code: "EMPTY" });
    if (list.includes("gestao") && req.clinicRole !== "owner") return deny(res, "Só o dono da clínica cadastra alguém na gestão.");
    // Hash so depois das validacoes de entrada e fora da tx (se o e-mail ja existir, e descartado).
    const senhaHash = senhaOk(password) ? hashPassword(password) : null;
    const role = list.includes("gestao") ? "admin" : "atendente";
    // Leitura do e-mail, vinculo e cadastro na mesma transacao: dois cadastros do mesmo e-mail nao passam (D20).
    const out = await db.tx(async (tx) => {
      // Trava o e-mail (usuario novo) e os limites do plano (M7-T3), todas consultivas e em ordem
      // canonica, antes da linha da conta que ja existe (D20, M2-T5).
      const acc = req.clinic.account_id;
      await lockResources(tx, [
        ["usuario-email", email],
        ...(acc ? [chaveLimite(acc, "members"), chaveLimite(acc, "professionals")] : []),
      ]);
      let user = await tx.one(`SELECT id, active FROM users WHERE email = ?${forNoKeyUpdate(tx)}`, [email]);
      if (user && await tx.one("SELECT 1 FROM clinic_members WHERE user_id = ? AND clinic_id = ?", [user.id, req.clinic.id])) {
        return { status: 409, body: { error: "Essa pessoa já faz parte da equipe.", code: "ALREADY_MEMBER" } };
      }
      // Revisao M11 (C1): no SaaS o e-mail pode ser de qualquer conta (ou de um admin da
      // plataforma). So entra quem e membro apenas de clinicas desta conta; antes do INACTIVE,
      // para nao dizer nada sobre a conta de fora.
      if (user && isSaasMode() && !(await usuarioSoDestaConta(tx, user.id, acc))) {
        return { status: 409, body: { ...EMAIL_INDISPONIVEL } };
      }
      if (user && !user.active) {
        return { status: 409, body: { error: "Esse e-mail é de uma conta desativada. Use outro e-mail.", code: "INACTIVE" } };
      }
      if (!user && !senhaOk(password)) {
        return { status: 400, body: { error: `A senha inicial precisa de pelo menos ${SENHA_MIN} caracteres.`, code: "WEAK_PASSWORD" } };
      }
      // Consultório: liga a um cadastro da agenda ou cria um novo, com o nome da pessoa.
      let professionalId = null;
      let professionalCreated = false;
      if (list.includes("profissional") || req.body?.professionalId) {
        if (!list.includes("profissional") && req.body.professionalId === "new") {
          return { status: 400, body: { error: "Só quem é do Consultório ganha cadastro novo na agenda.", code: "INVALID_PROFESSIONAL" } };
        }
        const lig = await ligarProfissional(req, { ...(req.body || {}), name }, tx);
        if (lig.error) return { status: 400, body: { error: lig.error, code: lig.code } };
        professionalId = lig.id;
        professionalCreated = lig.created;
      }
      // Limite de pessoas do plano (M7-T3): quem ja e de outra clinica da conta nao conta de novo.
      await assertLimit(tx, req.clinic.account_id, "members", { userId: user?.id || null });
      // Conta que já existe (trabalha em outra clínica): só entra nesta, a senha continua a dela.
      if (!user) {
        const id = makeId("usr");
        await tx.run(`
          INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        `, [id, name, email, senhaHash, role, req.clinic.id, nowIso()]);
        user = { id, active: 1 };
      }
      await tx.run(`
        INSERT INTO clinic_members (user_id, clinic_id, role, accesses, professional_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `, [user.id, req.clinic.id, role, list.join(","), professionalId, nowIso()]);
      return { status: 201, userId: user.id, professionalId, professionalCreated };
    });
    if (out.status !== 201) return res.status(out.status).json(out.body);
    if (out.professionalCreated) await audit(db, req, "professional.created_with_staff", { meta: { professionalId: out.professionalId, userId: null } });
    await audit(db, req, "staff.created", { meta: { userId: out.userId, accesses: list } });
    return res.status(201).json({ ok: true, id: out.userId, professionalId: out.professionalId, professionalCreated: out.professionalCreated });
  });

  // Trocar a senha de um funcionário. Derruba as sessões abertas dele.
  router.put("/acessos/:userId/senha", async (req, res) => {
    const senhaValida = senhaOk(req.body?.password);
    // scrypt antes da tx (nao segura a conexao/trava durante o hash), e so para quem e da
    // gestao e mandou senha valida; as demais checagens seguem dentro da tx, na mesma ordem.
    const novoHash = senhaValida && hasAccess(req) ? hashPassword(req.body.password) : null;
    // Permissao, regra "outras clinicas" e troca na mesma transacao (D20).
    const out = await db.tx(async (tx) => {
      const pm = await podeMexer(req, req.params.userId, tx);
      if (pm.erro) return pm.erro;
      if (!senhaValida) return { status: 400, body: { error: `A senha precisa de pelo menos ${SENHA_MIN} caracteres.`, code: "WEAK_PASSWORD" } };
      // Quem também trabalha em outra clínica é dono da própria senha: trocar daqui tomaria a conta dele lá.
      const outras = (await tx.one("SELECT COUNT(*) AS n FROM clinic_members WHERE user_id = ? AND clinic_id != ?", [req.params.userId, req.clinic.id])).n;
      if (outras > 0) return { status: 403, body: { error: "Essa pessoa também trabalha em outra clínica. Só ela pode trocar a própria senha.", code: "ROLE_FORBIDDEN" } };
      // Revisao M11 (C1): nem admin da plataforma nem dono de outra conta, mesmo sem outra clinica.
      if (!(await usuarioSoDestaConta(tx, req.params.userId, req.clinic.account_id))) {
        return { status: 403, body: { error: "Essa pessoa tem acesso fora desta conta. Só ela pode trocar a própria senha.", code: "ROLE_FORBIDDEN" } };
      }
      await tx.run("UPDATE users SET password_hash = ? WHERE id = ?", [novoHash, req.params.userId]);
      await tx.run("DELETE FROM sessions WHERE user_id = ?", [req.params.userId]);
      await invalidarLinksDeRedefinicao(tx, req.params.userId); // revisao M11, contas menor 4
      return { status: 200 };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    await audit(db, req, "staff.password_reset", { meta: { userId: req.params.userId } });
    return res.json({ ok: true });
  });

  // [upstream-seg] Funcionario perdeu o celular e os codigos de recuperacao: a gestao desliga o
  // 2FA dele, com as mesmas regras da troca de senha (so quem e so desta clinica e desta conta).
  // Ele sai de todos os aparelhos e liga de novo no proprio perfil.
  router.post("/acessos/:userId/desligar-2fa", async (req, res) => {
    const out = await db.tx(async (tx) => {
      const pm = await podeMexer(req, req.params.userId, tx);
      if (pm.erro) return pm.erro;
      const outras = (await tx.one("SELECT COUNT(*) AS n FROM clinic_members WHERE user_id = ? AND clinic_id != ?", [req.params.userId, req.clinic.id])).n;
      if (outras > 0 || !(await usuarioSoDestaConta(tx, req.params.userId, req.clinic.account_id))) {
        return { status: 403, body: { error: "Essa pessoa tem acesso fora desta clínica. Só ela (ou o suporte) desliga a verificação.", code: "ROLE_FORBIDDEN" } };
      }
      const r = await tx.run(
        "UPDATE users SET totp_enabled = 0, totp_secret_enc = '', totp_verified_at = NULL, totp_last_step = NULL, totp_recovery_hashes_json = '[]' WHERE id = ? AND totp_enabled = 1",
        [req.params.userId],
      );
      if (r.changes !== 1) return { status: 409, body: { error: "A verificação em duas etapas dessa pessoa já está desligada.", code: "TOTP_NOT_ENABLED" } };
      await tx.run("DELETE FROM sessions WHERE user_id = ?", [req.params.userId]);
      return { status: 200 };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    await audit(db, req, "staff.totp_reset", { meta: { userId: req.params.userId } });
    return res.json({ ok: true });
  });

  // Apagar funcionário: sai desta clínica e é desconectado. Se não trabalha em outra, a conta é desativada.
  router.delete("/acessos/:userId", async (req, res) => {
    const uid = req.params.userId;
    // Permissao, saida da clinica, contagem das outras e desativacao: uma transacao so (D20).
    const out = await db.tx(async (tx) => {
      const pm = await podeMexer(req, uid, tx);
      if (pm.erro) return pm.erro;
      // Conta travada: a contagem das outras clinicas e a desativacao nao correm com outra saida (D20).
      await tx.one(`SELECT id FROM users WHERE id = ?${forNoKeyUpdate(tx)}`, [uid]);
      await tx.run("DELETE FROM clinic_members WHERE clinic_id = ? AND user_id = ?", [req.clinic.id, uid]);
      try {
        // Savepoint: se as tabelas do WhatsApp nao existirem, so isto e desfeito.
        await tx.tx(async (sp) => {
          await sp.run("DELETE FROM wa_department_members WHERE user_id = ? AND department_id IN (SELECT id FROM wa_departments WHERE clinic_id = ?)", [uid, req.clinic.id]);
          await sp.run("UPDATE wa_contacts SET assigned_user_id = NULL WHERE clinic_id = ? AND assigned_user_id = ?", [req.clinic.id, uid]);
        });
      } catch {}
      const n = (await tx.one("SELECT COUNT(*) AS n FROM clinic_members WHERE user_id = ?", [uid])).n;
      // Revisao M11 (C1): sessao e conta so caem quando a pessoa fica sem nenhuma clinica, e
      // nunca as de um admin da plataforma ou do dono de outra conta. Quem segue em outra
      // clinica perde so esta (o acesso e conferido a cada pedido).
      const desativar = !n && (await usuarioSoDestaConta(tx, uid, req.clinic.account_id, { exigirVinculo: false }));
      if (desativar) {
        await tx.run("UPDATE users SET active = 0 WHERE id = ?", [uid]);
        await tx.run("DELETE FROM sessions WHERE user_id = ?", [uid]);
      }
      return { status: 200, desativado: desativar };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    await audit(db, req, "staff.removed", { meta: { userId: uid, deactivated: out.desativado } });
    return res.json({ ok: true, deactivated: out.desativado });
  });

  return router;
}
