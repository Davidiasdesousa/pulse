import { audit } from "./security.mjs";
import { caminhoDoSite, publicOriginFor } from "./origens.mjs";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createActiveClinicMiddleware, createRequireAuth, hasClinicalAccess, listClinicsForSession } from "./auth.mjs";
import { CLINICAL_PATIENT_BODY_FIELDS } from "./fila.mjs";
import {
  makeId,
  makeToken,
  normalizePhoneDigits,
  safeJsonParse,
} from "./db.mjs";
import { generatePixQr } from "./pix.mjs";
import { PATIENT_STAGES, STAGE_KEYS, STAGE_ORDER, appendStageHistory, promotePatientStage } from "./funil.mjs";
import {
  addDaysToDateStr,
  getSaoPauloTodayDateStr,
  toSaoPauloIso,
} from "./routes-public.mjs";
import { dispatchWebhookEvent } from "./webhooks.mjs";
import { openSusDatabase, openSusDatabaseReadOnly, resolveSusDbPath } from "./datasus.mjs";
import { countClinicSusAlerts } from "./sus-clinica.mjs";
import { touchProblemFromNote } from "./problemas.mjs";
import { parseSpecialtyData, sanitizeSpecialtyData, sanitizeSpecialtyKey } from "./especialidades.mjs"; // [upstream-esp]
import { forNoKeyUpdate, forUpdate, lockResource, lockResources } from "./data/locks.mjs";
// [upstream-pront] evolucao com status/emenda, prescricao estruturada e identificacao do paciente
import { ErroClinico, auditarPrescricao, camposDaEvolucao, clinicalEncounter, evolucaoEditavel, extrasDaFicha, sanitizeCiap2Code, sanitizeCiap2Label, sanitizePrescriptionItems } from "./prontuario.mjs";
import { RESPOSTA_DOCUMENTO_REPETIDO, documentoRepetido, formatAddressOneLine, identificacaoDaLinha, lerIdentificacao, travasDeDocumento } from "./identidade-paciente.mjs";
import { contratoPadraoDoPaciente } from "./prefeituras.mjs"; // [upstream-sus]
import { validateNoteSigtapCbo } from "./cbo.mjs"; // [integracao] SIGTAP x CBO na evolucao
import { filtroEscopoConsultas, filtroEscopoPacientes, negacaoDaConsulta, negacaoDoEscopo } from "./escopo-profissional.mjs"; // [upstream-seg]

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "..", "data");
const DEFAULT_SUS_DB_PATH = path.join(DATA_DIR, "sus.sqlite");
const DATASUS_PACKAGES_DIR = path.join(DATA_DIR, "datasus");

// Etapas do funil e promocao: server/funil.mjs (o aceite publico de proposta usa a mesma regra).
export { PATIENT_STAGES };

const APPOINTMENT_STATUSES = new Set([
  "scheduled",
  "confirmed",
  "waiting",
  "called",
  "in_progress",
  "completed",
  "no_show",
  "cancelled",
  "blocked",
]);

const APPOINTMENT_KINDS = new Set(["consultation", "return", "fit_in", "block"]);

const NOTE_TYPES = new Set([
  "evolution",
  "anamnesis",
  "prescription",
  "certificate",
  "exam_request",
]);

const PROPOSAL_STATUSES = new Set([
  "draft",
  "sent",
  "viewed",
  "accepted",
  "declined",
  "expired",
]);

function formatMoneyBr(cents) {
  const value = Number(cents || 0) / 100;
  return value.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

function formatDateBrShort(dateStr) {
  if (!dateStr || typeof dateStr !== "string") return "";
  const parts = dateStr.slice(0, 10).split("-");
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}`;
}

function formatTimeFromIso(isoStr) {
  const sp = toSaoPauloIso(isoStr);
  if (!sp) return "";
  return sp.slice(11, 16);
}

function formatDateFromIso(isoStr) {
  const sp = toSaoPauloIso(isoStr);
  if (!sp) return "";
  return sp.slice(0, 10);
}

function buildWhatsAppUrl(phone, message) {
  const digits = normalizePhoneDigits(phone);
  if (!digits) return "";
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

/** Origem dos links do paciente da clinica ativa (M8-T4: o site da clinica, com a raiz). */
const getBaseOrigin = (db, req) => publicOriginFor(db, req.clinic, { req });

function sanitizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = String(item || "").trim().slice(0, 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

const BODY_MARK_KINDS = new Set(["dor", "lesao", "procedimento", "observacao"]);

/** Marcas do mapa corporal: regiao do corpo + tipo + intensidade (0-10, so para dor). */
function sanitizeBodyMarks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((m) => {
      const intensity = Number(m?.intensity);
      return {
        // Região: id do desenho ("ombro_d") ou da peça do corpo 3D ("long_head_of_left_biceps_brachii").
        region: String(m?.region || "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80),
        label: String(m?.label || "").trim().slice(0, 90),
        view: m?.view === "back" ? "back" : "front",
        kind: BODY_MARK_KINDS.has(m?.kind) ? m.kind : "observacao",
        intensity: m?.kind === "dor" && Number.isFinite(intensity) ? Math.max(0, Math.min(10, Math.round(intensity))) : null,
        note: String(m?.note || "").trim().slice(0, 240),
      };
    })
    .filter((m) => m.region.length >= 2 && m.label)
    .slice(0, 30);
}

function formatClinicBrief(clinic) {
  if (!clinic) return null;
  return {
    id: clinic.id,
    slug: clinic.slug,
    name: clinic.name,
    logoUrl: clinic.logo_url || "",
    specialty: clinic.specialty,
    tagline: clinic.tagline,
    palette: clinic.palette,
    primaryColor: clinic.primary_color,
    phone: clinic.phone,
    whatsapp: clinic.whatsapp,
    email: clinic.email,
    address: clinic.address,
    city: clinic.city,
    state: clinic.state,
    avgTicketCents: clinic.avg_ticket_cents,
    depositRequired: Boolean(clinic.deposit_required),
    depositPolicy: clinic.deposit_policy,
    pixConfigured: Boolean(clinic.pix_key && clinic.pix_key.trim()),
    keyType: clinic.pix_key_type,
    isDemo: Boolean(clinic.is_demo),
    // [upstream-seg] politica de seguranca e escopo do profissional
    professionalScope: clinic.professional_scope === "own" ? "own" : "clinic",
    clinicalIdleTimeoutMin: Number(clinic.clinical_idle_timeout_min ?? 15),
    require2faClinical: Boolean(Number(clinic.require_2fa_clinical || 0)),
  };
}

function formatProfessional(prof) {
  if (!prof) return null;
  return {
    id: prof.id,
    clinicId: prof.clinic_id,
    name: prof.name,
    role: prof.role,
    // [upstream-sus] CBO e a ficha do prontuário que ele abre.
    cboCode: prof.cbo_code || "",
    specialtyKey: prof.specialty_key || "",
    registry: prof.registry,
    bio: prof.bio,
    avatarUrl: prof.avatar_url,
    roomName: prof.room_name,
    commissionPct: prof.commission_pct,
    slotIntervalMin: prof.slot_interval_min,
    schedule: safeJsonParse(prof.schedule_json, {}),
    active: Boolean(prof.active),
  };
}

function formatService(srv) {
  if (!srv) return null;
  return {
    id: srv.id,
    clinicId: srv.clinic_id,
    name: srv.name,
    category: srv.category,
    description: srv.description,
    durationMin: srv.duration_min,
    priceCents: srv.price_cents,
    depositCents: srv.deposit_cents,
    returnCycleDays: srv.return_cycle_days,
    featured: Boolean(srv.featured),
    active: Boolean(srv.active),
    sortOrder: srv.sort_order,
  };
}

function formatClinicalNote(row) {
  return {
    id: row.id,
    clinicId: row.clinic_id,
    patientId: row.patient_id,
    appointmentId: row.appointment_id || null,
    professionalId: row.professional_id || null,
    professionalName: row.professional_name || row.author_name || "",
    professionalRole: row.professional_role || "",
    professionalRegistry: row.professional_registry || "",
    authorName: row.author_name || "",
    noteType: row.note_type,
    title: row.title,
    subjective: row.subjective,
    objective: row.objective,
    assessment: row.assessment,
    plan: row.plan,
    content: row.content,
    cidCode: row.cid_code || "",
    cidLabel: row.cid_label || "",
    sigtapCode: row.sigtap_code || "",
    sigtapLabel: row.sigtap_label || "",
    prescription: safeJsonParse(row.prescription_json, []),
    bodyMarks: safeJsonParse(row.body_marks_json, []),
    ...camposDaEvolucao(row), // [upstream-pront] status, emenda, atendimento e CIAP-2
    specialtyKey: sanitizeSpecialtyKey(row.specialty_key), // [upstream-esp]
    specialtyData: parseSpecialtyData(row.specialty_data_json), // [upstream-esp]
    createdAt: row.created_at,
  };
}

function formatProposal(row, baseOrigin = "") {
  const items = safeJsonParse(row.items_json, []).map((it) => ({
    name: it.name || "",
    description: it.description || "",
    qty: Number(it.qty || 1),
    unitCents: Number(it.unit_cents ?? it.unitCents ?? 0),
  }));
  const publicPath = `/p/${row.token}`;
  const publicUrl = baseOrigin ? `${baseOrigin}${publicPath}` : publicPath;
  const patientName = row.patient_name || "";
  const patientPhone = row.patient_phone || "";
  const firstName = patientName.split(/\s+/)[0] || "ola";
  const whatsappShareUrl = patientPhone
    ? buildWhatsAppUrl(
        patientPhone,
        `Ola ${firstName}! Preparei sua proposta de tratamento (${row.title}) no valor de ${formatMoneyBr(row.final_cents)}. Voce pode revisar todos os detalhes e aprovar online por aqui: ${publicUrl}`,
      )
    : "";

  return {
    id: row.id,
    clinicId: row.clinic_id,
    patientId: row.patient_id,
    patientName,
    patientPhone,
    professionalId: row.professional_id || null,
    professionalName: row.professional_name || "",
    token: row.token,
    publicPath,
    publicUrl,
    whatsappShareUrl,
    title: row.title,
    summary: row.summary,
    items,
    totalCents: row.total_cents,
    discountCents: row.discount_cents,
    finalCents: row.final_cents,
    depositCents: row.deposit_cents,
    installmentsLabel: row.installments_label,
    guaranteeText: row.guarantee_text,
    status: row.status,
    pixTxid: row.pix_txid || "",
    pixPayload: row.pix_payload || "",
    validUntil: row.valid_until || null,
    sentAt: row.sent_at || null,
    viewedAt: row.viewed_at || null,
    acceptedAt: row.accepted_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatAppointmentRow(row, baseOrigin = "", clinicName = "") {
  const confirmPath = row.confirm_token ? `/confirmar/${row.confirm_token}` : null;
  const triagePath = row.triage_token ? `/triagem/${row.triage_token}` : null;
  const icsPath = row.confirm_token ? `/api/public/appointment/${row.confirm_token}/ics` : null;
  const confirmUrl = confirmPath && baseOrigin ? `${baseOrigin}${confirmPath}` : confirmPath;
  const triageUrl = triagePath && baseOrigin ? `${baseOrigin}${triagePath}` : triagePath;

  const firstName = String(row.patient_name || "").split(/\s+/)[0] || "paciente";
  const dateLabel = formatDateBrShort(formatDateFromIso(row.starts_at));
  const timeLabel = formatTimeFromIso(row.starts_at);
  const serviceLabel = row.service_name || row.title || "consulta";

  let whatsappMessage = `Ola ${firstName}! Aqui e da ${clinicName || "clinica"}. Passando para confirmar seu horario de ${serviceLabel} em ${dateLabel} as ${timeLabel}.`;
  if (confirmUrl) {
    whatsappMessage += ` Confirme em 1 clique aqui: ${confirmUrl}`;
  }
  if (row.deposit_cents > 0 && row.deposit_status === "pending") {
    whatsappMessage += ` (sinal de ${formatMoneyBr(row.deposit_cents)} abatido integralmente no atendimento).`;
  }

  return {
    id: row.id,
    clinicId: row.clinic_id,
    patientId: row.patient_id || null,
    professionalId: row.professional_id,
    serviceId: row.service_id || null,
    contractId: row.contract_id || null,
    susAutorizacao: row.sus_autorizacao || "", // [upstream-sus]
    kind: row.kind,
    title: row.title,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    date: formatDateFromIso(row.starts_at),
    time: formatTimeFromIso(row.starts_at),
    durationMin: row.duration_min,
    status: row.status,
    priceCents: row.price_cents,
    depositCents: row.deposit_cents,
    depositStatus: row.deposit_status,
    depositPaidAt: row.deposit_paid_at || null,
    pixTxid: row.pix_txid || "",
    pixPayload: row.pix_payload || "",
    confirmToken: row.confirm_token || null,
    triageToken: row.triage_token || null,
    confirmPath,
    triagePath,
    confirmUrl,
    triageUrl,
    icsPath,
    triageCompletedAt: row.triage_completed_at || null,
    confirmedAt: row.confirmed_at || null,
    checkedInAt: row.checked_in_at || null,
    calledAt: row.called_at || null,
    calledRoom: row.called_room || "",
    chiefComplaint: row.chief_complaint || "",
    // Revisao M11 (publico I-1): pre-triagem do link publico, guardada na consulta (o redator clinico esvazia).
    triage: safeJsonParse(row.triage_json || "{}", {}),
    // Revisao M11 (publico I-1): o que foi digitado no agendamento pelo site (nao entra na ficha
    // de quem ja era paciente; a recepcao confere aqui).
    booking: safeJsonParse(row.booking_json || "{}", {}),
    risk: row.risk || "",
    escuta: safeJsonParse(row.escuta_json || "{}", {}),
    desfecho: safeJsonParse(row.desfecho_json || "{}", {}),
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    channel: row.channel || "admin",
    notes: row.notes || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    patient: row.patient_id
      ? {
          id: row.patient_id,
          name: row.patient_name || "",
          phone: row.patient_phone || "",
          email: row.patient_email || "",
          stage: row.patient_stage || "",
          allergies: row.patient_allergies || "",
        }
      : null,
    professional: {
      id: row.professional_id,
      name: row.professional_name || "",
      role: row.professional_role || "",
      roomName: row.professional_room_name || "",
      avatarUrl: row.professional_avatar_url || "",
    },
    service: row.service_id
      ? {
          id: row.service_id,
          name: row.service_name || "",
          category: row.service_category || "",
          durationMin: row.service_duration_min ?? row.duration_min,
          priceCents: row.service_price_cents ?? row.price_cents,
          depositCents: row.service_deposit_cents ?? row.deposit_cents,
        }
      : null,
    whatsappConfirmUrl: row.patient_phone
      ? buildWhatsAppUrl(row.patient_phone, whatsappMessage)
      : "",
  };
}


async function findAppointmentConflict(
  db,
  clinicId,
  professionalId,
  startsIso,
  endsIso,
  excludeId = null,
) {
  const startMs = new Date(startsIso).getTime();
  const endMs = new Date(endsIso).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    return { invalid: true };
  }

  const dayStr = formatDateFromIso(startsIso);
  const rangeStart = `${addDaysToDateStr(dayStr, -1)}T00:00:00`;
  const rangeEnd = `${addDaysToDateStr(dayStr, 1)}T23:59:59`;

  const candidates = await db.all(`
      SELECT a.id, a.kind, a.title, a.starts_at, a.ends_at, a.status, p.name AS patient_name
      FROM appointments a
      LEFT JOIN patients p ON p.id = a.patient_id
      WHERE a.clinic_id = ?
        AND a.professional_id = ?
        AND a.status NOT IN ('cancelled', 'no_show')
        AND a.starts_at >= ?
        AND a.starts_at <= ?
    `, [clinicId, professionalId, rangeStart, rangeEnd]);

  for (const item of candidates) {
    if (excludeId && item.id === excludeId) continue;
    const cStart = new Date(item.starts_at).getTime();
    const cEnd = new Date(item.ends_at).getTime();
    if (Number.isNaN(cStart) || Number.isNaN(cEnd)) continue;
    if (startMs < cEnd && cStart < endMs) {
      return { conflict: item };
    }
  }
  return { conflict: null };
}

function readSusOverviewSummary() {
  let localPackages = [];
  try {
    if (fs.existsSync(DATASUS_PACKAGES_DIR)) {
      localPackages = fs
        .readdirSync(DATASUS_PACKAGES_DIR)
        .filter((f) => /^BDSIA\d{6}[a-z0-9]*\.exe$/i.test(f))
        .sort()
        .reverse();
    }
  } catch {
    localPackages = [];
  }

  const susDbPath = process.env.PULSO_SUS_DB_PATH || DEFAULT_SUS_DB_PATH;
  if (!fs.existsSync(susDbPath)) {
    return {
      indexed: false,
      latestCompetencia: null,
      previousCompetencia: null,
      totalProcedimentos: 0,
      newCount: 0,
      revokedCount: 0,
      priceChangesCount: 0,
      localPackagesCount: localPackages.length,
      localPackages,
      syncedAt: null,
      highlights: [],
      statusNote:
        localPackages.length > 0
          ? `${localPackages.length} pacote(s) oficial(is) BDSIA prontos em data/datasus/ para indexacao.`
          : "Nenhuma base DATASUS indexada ainda. Sincronize em Radar SUS & Prefeituras.",
    };
  }

  let susDb = null;
  try {
    susDb = openSusDatabaseReadOnly(susDbPath);
    const tables = new Set(
      susDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    );
    if (!tables.has("sus_procedimentos")) {
      return {
        indexed: false,
        latestCompetencia: null,
        previousCompetencia: null,
        totalProcedimentos: 0,
        newCount: 0,
        revokedCount: 0,
        priceChangesCount: 0,
        localPackagesCount: localPackages.length,
        localPackages,
        syncedAt: null,
        highlights: [],
        statusNote: "Base DATASUS inicializada, aguardando primeira carga.",
      };
    }

    const comps = susDb
      .prepare("SELECT DISTINCT competencia FROM sus_procedimentos ORDER BY competencia DESC LIMIT 2")
      .all()
      .map((r) => r.competencia);

    const latest = comps[0] || null;
    const prev = comps[1] || null;
    const totalProcedimentos = latest
      ? susDb
          .prepare("SELECT COUNT(*) AS total FROM sus_procedimentos WHERE competencia = ?")
          .get(latest)?.total || 0
      : 0;

    let newCount = 0;
    let revokedCount = 0;
    let priceChangesCount = 0;
    let highlights = [];

    if (latest && prev) {
      newCount =
        susDb
          .prepare(`
            SELECT COUNT(*) AS total
            FROM sus_procedimentos n
            LEFT JOIN sus_procedimentos o
              ON o.codigo = n.codigo AND o.competencia = ?
            WHERE n.competencia = ? AND o.codigo IS NULL
          `)
          .get(prev, latest)?.total || 0;

      revokedCount =
        susDb
          .prepare(`
            SELECT COUNT(*) AS total
            FROM sus_procedimentos o
            LEFT JOIN sus_procedimentos n
              ON n.codigo = o.codigo AND n.competencia = ?
            WHERE o.competencia = ? AND n.codigo IS NULL
          `)
          .get(latest, prev)?.total || 0;

      const priceRows = susDb
        .prepare(`
          SELECT
            n.codigo,
            n.descricao,
            o.valor_amb_cents AS old_cents,
            n.valor_amb_cents AS new_cents,
            (n.valor_amb_cents - o.valor_amb_cents) AS diff_cents
          FROM sus_procedimentos n
          JOIN sus_procedimentos o
            ON o.codigo = n.codigo AND o.competencia = ?
          WHERE n.competencia = ?
            AND n.valor_amb_cents != o.valor_amb_cents
          ORDER BY ABS(n.valor_amb_cents - o.valor_amb_cents) DESC
          LIMIT 5
        `)
        .all(prev, latest);

      priceChangesCount =
        susDb
          .prepare(`
            SELECT COUNT(*) AS total
            FROM sus_procedimentos n
            JOIN sus_procedimentos o
              ON o.codigo = n.codigo AND o.competencia = ?
            WHERE n.competencia = ?
              AND n.valor_amb_cents != o.valor_amb_cents
          `)
          .get(prev, latest)?.total || 0;

      highlights = priceRows.map((r) => ({
        codigo: r.codigo,
        descricao: r.descricao,
        oldCents: r.old_cents,
        newCents: r.new_cents,
        diffCents: r.diff_cents,
      }));
    }

    let syncedAt = null;
    if (tables.has("sus_packages")) {
      const pkg = susDb
        .prepare("SELECT imported_at FROM sus_packages ORDER BY imported_at DESC LIMIT 1")
        .get();
      syncedAt = pkg?.imported_at || null;
    }

    let municipiosCount = 0;
    if (tables.has("sus_municipios")) {
      municipiosCount =
        susDb.prepare("SELECT COUNT(*) AS total FROM sus_municipios").get()?.total || 0;
    }

    return {
      indexed: Boolean(latest),
      latestCompetencia: latest,
      previousCompetencia: prev,
      totalProcedimentos,
      newCount,
      revokedCount,
      priceChangesCount,
      municipiosCount,
      localPackagesCount: localPackages.length,
      localPackages,
      syncedAt,
      highlights,
      statusNote: latest
        ? `Competencia ${latest} ativa (${totalProcedimentos} procedimentos SIGTAP).`
        : "Base DATASUS sem competencias carregadas.",
    };
  } catch {
    return {
      indexed: false,
      latestCompetencia: null,
      previousCompetencia: null,
      totalProcedimentos: 0,
      newCount: 0,
      revokedCount: 0,
      priceChangesCount: 0,
      localPackagesCount: localPackages.length,
      localPackages,
      syncedAt: null,
      highlights: [],
      statusNote: "Nao foi possivel ler a base DATASUS agora.",
    };
  } finally {
    if (susDb) {
      try {
        susDb.close();
      } catch {
        // ignora
      }
    }
  }
}

export function createAdminRouter(db) {
  const router = express.Router();
  const requireAuth = createRequireAuth(db);

  router.use(requireAuth);

  // Clinica ativa: somente clinicas em que o usuario logado e membro.
  router.use(createActiveClinicMiddleware(db));

  /**
   * GET /api/admin/context
   * Retorna contexto completo da clinica ativa, lista de clinicas, equipe e servicos.
   */
  router.get("/context", async (req, res) => {
    const clinic = req.clinic;
    const clinics = await listClinicsForSession(db, req);

    const professionals = (await db.all("SELECT * FROM professionals WHERE clinic_id = ? ORDER BY active DESC, created_at ASC", [clinic.id]))
      .map(formatProfessional);

    const services = (await db.all("SELECT * FROM services WHERE clinic_id = ? ORDER BY active DESC, sort_order ASC, created_at ASC", [clinic.id]))
      .map(formatService);

    return res.json({
      user: req.user,
      clinic: formatClinicBrief(clinic),
      clinics,
      professionals,
      services,
      stages: PATIENT_STAGES,
    });
  });

  /**
   * GET /api/admin/overview
   * Raio-X Hormozi: caixa garantido, dinheiro em risco, no-show evitado,
   * serie real de 14 dias, funil CRM, fila de acao imediata e resumo SUS.
   */
  router.get("/overview", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const daysParam = Math.min(90, Math.max(7, Number(req.query.days || 14)));
    const todayStr = getSaoPauloTodayDateStr();
    const startSeriesDate = addDaysToDateStr(todayStr, -(daysParam - 1));
    const start30dDate = addDaysToDateStr(todayStr, -29);
    const next7dDate = addDaysToDateStr(todayStr, 7);
    const nowMs = Date.now();
    const next48hMs = nowMs + 48 * 60 * 60 * 1000;
    const threeDaysAgoMs = nowMs - 3 * 24 * 60 * 60 * 1000;

    // 1. Receitas pagas ultimos 30 dias
    const received30dCents =
      (await db.one(`
          SELECT COALESCE(SUM(amount_cents), 0) AS total
          FROM transactions
          WHERE clinic_id = ?
            AND type = 'income'
            AND status = 'paid'
            AND due_date >= ?
        `, [clinic.id, start30dDate]))?.total || 0;

    const depositsPaid30dCents =
      (await db.one(`
          SELECT COALESCE(SUM(amount_cents), 0) AS total
          FROM transactions
          WHERE clinic_id = ?
            AND type = 'income'
            AND category = 'sinal_pix'
            AND status = 'paid'
            AND due_date >= ?
        `, [clinic.id, start30dDate]))?.total || 0;

    const pendingDepositsCents =
      (await db.one(`
          SELECT COALESCE(SUM(amount_cents), 0) AS total
          FROM transactions
          WHERE clinic_id = ?
            AND type = 'income'
            AND category = 'sinal_pix'
            AND status = 'pending'
        `, [clinic.id]))?.total || 0;

    // 2. Consultas futuras e recentes com joins
    const allRecentAndFutureAppts = await db.all(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.clinic_id = ?
          AND a.starts_at >= ?
        ORDER BY a.starts_at ASC
      `, [clinic.id, `${start30dDate}T00:00:00`]);

    let futureConfirmedRemainingCents = 0;
    let futureConfirmedCount = 0;
    let unconfirmedAppointmentsCents = 0;
    let unconfirmedAppointmentsCount = 0;
    let protectedAppointmentsCount = 0;
    let protectedValueCents = 0;
    let actualNoShowCount = 0;
    let actualNoShowLossCents = 0;
    let completed30dCount = 0;

    const todayAppointments = [];
    const immediateActions = [];

    for (const row of allRecentAndFutureAppts) {
      if (row.kind === "block") continue;
      const dateStr = formatDateFromIso(row.starts_at);
      const startMs = new Date(row.starts_at).getTime();
      const priceCents = Number(row.price_cents || 0);
      const depositCents = Number(row.deposit_cents || 0);

      if (dateStr === todayStr) {
        todayAppointments.push(formatAppointmentRow(row, baseOrigin, clinic.name));
      }

      if (row.status === "no_show") {
        actualNoShowCount += 1;
        actualNoShowLossCents += priceCents;
      }
      if (row.status === "completed") {
        completed30dCount += 1;
      }

      if (row.deposit_status === "paid" && row.status !== "cancelled" && row.status !== "no_show") {
        protectedAppointmentsCount += 1;
        protectedValueCents += priceCents;
      }

      // Consultas futuras / de hoje ativas
      if (
        dateStr >= todayStr &&
        !["cancelled", "no_show", "completed"].includes(row.status)
      ) {
        if (
          row.deposit_status === "paid" ||
          ["confirmed", "waiting", "called", "in_progress"].includes(row.status)
        ) {
          futureConfirmedCount += 1;
          const alreadyPaidDeposit = row.deposit_status === "paid" ? depositCents : 0;
          futureConfirmedRemainingCents += Math.max(0, priceCents - alreadyPaidDeposit);
        }

        // Em risco: proximos 7 dias ainda 'scheduled' ou com sinal Pix pendente
        if (
          dateStr <= next7dDate &&
          (row.status === "scheduled" || (depositCents > 0 && row.deposit_status === "pending"))
        ) {
          unconfirmedAppointmentsCount += 1;
          unconfirmedAppointmentsCents += priceCents;

          if (startMs <= next48hMs && row.patient_id) {
            const formatted = formatAppointmentRow(row, baseOrigin, clinic.name);
            immediateActions.push({
              id: `act_appt_${row.id}`,
              kind: row.deposit_status === "pending" && depositCents > 0 ? "pending_deposit" : "unconfirmed_24h",
              priority: "high",
              title:
                row.deposit_status === "pending" && depositCents > 0
                  ? `Sinal Pix pendente · ${row.patient_name || "Paciente"}`
                  : `Confirmar horario · ${row.patient_name || "Paciente"}`,
              subtitle: `${row.service_name || row.title || "Consulta"} em ${formatDateBrShort(dateStr)} as ${formatTimeFromIso(row.starts_at)} com ${row.professional_name || "equipe"}`,
              valueCents: priceCents,
              depositCents,
              patientId: row.patient_id,
              patientName: row.patient_name || "",
              patientPhone: row.patient_phone || "",
              appointmentId: row.id,
              proposalId: null,
              actionLabel:
                row.deposit_status === "pending" && depositCents > 0
                  ? "Cobrar sinal no WhatsApp"
                  : "Confirmar no WhatsApp",
              whatsappUrl: formatted.whatsappConfirmUrl,
              linkPath: "/admin/agenda",
            });
          }
        }

        // Sala de espera aguardando chamada na TV
        if (row.status === "waiting" && dateStr === todayStr && row.patient_id) {
          immediateActions.push({
            id: `act_wait_${row.id}`,
            kind: "waiting_room",
            priority: "high",
            title: `Na recepcao aguardando · ${row.patient_name || "Paciente"}`,
            subtitle: `Check-in feito · ${row.service_name || row.title || "Consulta"} (${row.professional_room_name || "Consultorio"})`,
            valueCents: priceCents,
            depositCents,
            patientId: row.patient_id,
            patientName: row.patient_name || "",
            patientPhone: row.patient_phone || "",
            appointmentId: row.id,
            proposalId: null,
            actionLabel: "Chamar na TV",
            whatsappUrl: "",
            linkPath: "/admin/agenda",
          });
        }
      }
    }

    // 3. Propostas abertas / paradas (> 3 dias sem aceite)
    const openProposals = await db.all(`
        SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone
        FROM proposals pr
        JOIN patients p ON p.id = pr.patient_id
        WHERE pr.clinic_id = ?
          AND pr.status IN ('sent', 'viewed')
        ORDER BY pr.final_cents DESC, pr.created_at ASC
      `, [clinic.id]);

    let stalledProposalsCount = 0;
    let stalledProposalsCents = 0;

    for (const prop of openProposals) {
      const refTime = new Date(prop.sent_at || prop.created_at).getTime();
      const isStalled = !Number.isNaN(refTime) && refTime <= threeDaysAgoMs;
      stalledProposalsCount += 1;
      stalledProposalsCents += Number(prop.final_cents || 0);

      if (isStalled || prop.status === "viewed") {
        const formattedProp = formatProposal(prop, baseOrigin);
        const daysWaiting = Math.max(
          1,
          Math.floor((nowMs - (Number.isNaN(refTime) ? nowMs : refTime)) / (24 * 60 * 60 * 1000)),
        );
        immediateActions.push({
          id: `act_prop_${prop.id}`,
          kind: "stalled_proposal",
          priority: daysWaiting >= 3 ? "high" : "medium",
          title: `Orcamento parado ha ${daysWaiting}d · ${prop.patient_name}`,
          subtitle: `${prop.title} (${prop.status === "viewed" ? "visualizou e nao fechou" : "aguardando resposta"})`,
          valueCents: Number(prop.final_cents || 0),
          depositCents: Number(prop.deposit_cents || 0),
          patientId: prop.patient_id,
          patientName: prop.patient_name,
          patientPhone: prop.patient_phone,
          appointmentId: null,
          proposalId: prop.id,
          actionLabel: "Resgatar no WhatsApp",
          whatsappUrl: buildWhatsAppUrl(
            prop.patient_phone,
            `Ola ${prop.patient_name.split(/\s+/)[0]}! Vi que voce recebeu a proposta de ${prop.title} (${formatMoneyBr(prop.final_cents)}). Ficou alguma duvida sobre o protocolo ou condicao no Pix? Posso reservar seu horario esta semana: ${formattedProp.publicUrl}`,
          ),
          linkPath: `/admin/pacientes?id=${prop.patient_id}`,
        });
      }
    }

    // 4. Retornos vencidos (pacientes com ultima visita > 150 dias sem consulta futura)
    const defaultCycleDays = 150;
    const overdueCutoffIso = `${addDaysToDateStr(todayStr, -defaultCycleDays)}T23:59:59`;
    const overduePatients = await db.all(`
        SELECT p.*
        FROM patients p
        WHERE p.clinic_id = ?
          AND p.last_visit_at IS NOT NULL
          AND p.last_visit_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM appointments a
            WHERE a.patient_id = p.id
              AND a.starts_at >= ?
              AND a.status NOT IN ('cancelled', 'no_show')
          )
        ORDER BY p.last_visit_at ASC
      `, [clinic.id, overdueCutoffIso, `${todayStr}T00:00:00`]);

    let overdueReturnsCount = 0;
    let overdueReturnsCents = 0;

    for (const pat of overduePatients) {
      const estValue = Math.max(Number(pat.estimated_value_cents || 0), Number(clinic.avg_ticket_cents || 35000));
      overdueReturnsCount += 1;
      overdueReturnsCents += estValue;

      const lastMs = new Date(pat.last_visit_at).getTime();
      const daysSince = Number.isNaN(lastMs)
        ? defaultCycleDays
        : Math.max(defaultCycleDays, Math.floor((nowMs - lastMs) / (24 * 60 * 60 * 1000)));

      if (immediateActions.length < 18) {
        immediateActions.push({
          id: `act_ret_${pat.id}`,
          kind: "overdue_return",
          priority: "medium",
          title: `Retorno vencido (${daysSince}d) · ${pat.name}`,
          subtitle: `Ultima visita em ${formatDateBrShort(formatDateFromIso(pat.last_visit_at))} · potencial de reativacao`,
          valueCents: estValue,
          depositCents: 0,
          patientId: pat.id,
          patientName: pat.name,
          patientPhone: pat.phone,
          appointmentId: null,
          proposalId: null,
          actionLabel: "Chamar para retorno",
          whatsappUrl: buildWhatsAppUrl(
            pat.phone,
            `Ola ${pat.name.split(/\s+/)[0]}! Ja faz cerca de ${Math.round(daysSince / 30)} meses desde seu ultimo acompanhamento na ${clinic.name}. Que tal garantir sua revisao desta semana? Link direto da agenda: ${baseOrigin}${caminhoDoSite(clinic)}`,
          ),
          linkPath: `/admin/pacientes?id=${pat.id}`,
        });
      }
    }

    // 5. No-show evitado & recuperacoes registradas
    const totalCompletedAndNoShow = completed30dCount + actualNoShowCount;
    const noShowRatePct =
      totalCompletedAndNoShow > 0
        ? Number(((actualNoShowCount / totalCompletedAndNoShow) * 100).toFixed(1))
        : 0;
    const noShowAvoidedCents = Math.round(protectedValueCents * 0.28);
    const totalEligibleConsults = allRecentAndFutureAppts.filter(
      (a) => a.kind !== "block" && a.status !== "cancelled",
    ).length;
    const depositProtectionRatePct =
      totalEligibleConsults > 0
        ? Number(((protectedAppointmentsCount / totalEligibleConsults) * 100).toFixed(1))
        : 0;

    const recoveredTotalCents =
      (await db.one("SELECT COALESCE(SUM(recovered_cents), 0) AS total FROM recovery_actions WHERE clinic_id = ?", [clinic.id]))?.total || 0;

    const guaranteedCashCents = received30dCents + futureConfirmedRemainingCents;
    const moneyAtRiskCents =
      unconfirmedAppointmentsCents + stalledProposalsCents + overdueReturnsCents;

    // 6. Serie real dos ultimos N dias (padrao 14 dias)
    const seriesMap = new Map();
    for (let i = 0; i < daysParam; i++) {
      const dateStr = addDaysToDateStr(startSeriesDate, i);
      seriesMap.set(dateStr, {
        date: dateStr,
        label: formatDateBrShort(dateStr),
        total: 0,
        completed: 0,
        confirmed: 0,
        scheduled: 0,
        noShow: 0,
        revenuePaidCents: 0,
        bookedValueCents: 0,
        confirmedCents: 0,
        depositsPaidCents: 0,
        noShowAvoidedCents: 0,
        noShowLostCents: 0,
      });
    }

    for (const row of allRecentAndFutureAppts) {
      if (row.kind === "block" || row.status === "cancelled") continue;
      const d = formatDateFromIso(row.starts_at);
      const bucket = seriesMap.get(d);
      if (!bucket) continue;
      const priceCents = Number(row.price_cents || 0);
      bucket.total += 1;
      bucket.bookedValueCents += priceCents;
      if (row.status === "completed") {
        bucket.completed += 1;
        bucket.confirmedCents += priceCents;
      } else if (row.status === "no_show") {
        bucket.noShow += 1;
        bucket.noShowLostCents += priceCents;
      } else if (row.status === "scheduled") {
        bucket.scheduled += 1;
      } else {
        bucket.confirmed += 1;
        bucket.confirmedCents += priceCents;
      }
      if (row.deposit_status === "paid" && row.status !== "no_show") {
        bucket.noShowAvoidedCents += Math.round(priceCents * 0.28);
      }
    }

    const txSeriesRows = await db.all(`
        SELECT due_date, category, status, amount_cents
        FROM transactions
        WHERE clinic_id = ?
          AND type = 'income'
          AND status = 'paid'
          AND due_date >= ?
          AND due_date <= ?
      `, [clinic.id, startSeriesDate, todayStr]);

    for (const tx of txSeriesRows) {
      const bucket = seriesMap.get(String(tx.due_date || "").slice(0, 10));
      if (!bucket) continue;
      bucket.revenuePaidCents += Number(tx.amount_cents || 0);
      if (tx.category === "sinal_pix") {
        bucket.depositsPaidCents += Number(tx.amount_cents || 0);
      }
    }

    const series14d = Array.from(seriesMap.values()).map((bucket) => ({
      ...bucket,
      confirmedCents: Math.max(bucket.confirmedCents, bucket.revenuePaidCents),
    }));

    // 7. Funil CRM real por etapa
    const funnelRows = await db.all(`
        SELECT stage, COUNT(*) AS count, COALESCE(SUM(estimated_value_cents), 0) AS total_cents
        FROM patients
        WHERE clinic_id = ?
        GROUP BY stage
      `, [clinic.id]);
    const funnelMap = new Map(funnelRows.map((r) => [r.stage, r]));
    const funnel = PATIENT_STAGES.map((st) => ({
      key: st.key,
      label: st.label,
      count: funnelMap.get(st.key)?.count || 0,
      estimatedValueCents: funnelMap.get(st.key)?.total_cents || 0,
    }));

    // 8. Resumo do dia
    const todaySummary = {
      date: todayStr,
      total: todayAppointments.length,
      confirmed: todayAppointments.filter((a) =>
        ["confirmed", "waiting", "called", "in_progress"].includes(a.status),
      ).length,
      waiting: todayAppointments.filter((a) => a.status === "waiting").length,
      called: todayAppointments.filter((a) => a.status === "called").length,
      completed: todayAppointments.filter((a) => a.status === "completed").length,
      scheduled: todayAppointments.filter((a) => a.status === "scheduled").length,
      noShow: todayAppointments.filter((a) => a.status === "no_show").length,
      expectedRevenueCents: todayAppointments
        .filter((a) => !["cancelled", "no_show"].includes(a.status))
        .reduce((acc, a) => acc + Number(a.priceCents || 0), 0),
      guaranteedCents: todayAppointments
        .filter(
          (a) =>
            !["cancelled", "no_show"].includes(a.status) &&
            (a.depositStatus === "paid" || ["confirmed", "waiting", "called", "completed"].includes(a.status)),
        )
        .reduce((acc, a) => acc + Number(a.priceCents || 0), 0),
      appointments: todayAppointments,
    };

    immediateActions.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority === "high" ? -1 : 1;
      return Number(b.valueCents || 0) - Number(a.valueCents || 0);
    });

    return res.json({
      clinic: formatClinicBrief(clinic),
      generatedAt: new Date().toISOString(),
      kpis: {
        guaranteedCashCents,
        received30dCents,
        futureConfirmedCents: futureConfirmedRemainingCents,
        futureConfirmedCount,
        depositsPaid30dCents,
        pendingDepositsCents,
        moneyAtRiskCents,
        moneyAtRiskBreakdown: {
          unconfirmedAppointments: {
            count: unconfirmedAppointmentsCount,
            cents: unconfirmedAppointmentsCents,
          },
          stalledProposals: {
            count: stalledProposalsCount,
            cents: stalledProposalsCents,
          },
          overdueReturns: {
            count: overdueReturnsCount,
            cents: overdueReturnsCents,
          },
        },
        noShowAvoidedCents,
        protectedAppointmentsCount,
        protectedValueCents,
        depositProtectionRatePct,
        actualNoShowCount,
        actualNoShowLossCents,
        noShowRatePct,
        recoveredTotalCents,
      },
      today: todaySummary,
      series14d,
      funnel,
      immediateActions: immediateActions.slice(0, 12),
      susSummary: readSusOverviewSummary(),
      // Selo do Radar SUS: só o que pede ação nos serviços e contratos desta clínica.
      susClinicAlerts: fs.existsSync(resolveSusDbPath()) ? await countClinicSusAlerts(db, openSusDatabase(resolveSusDbPath(), { readOnly: true }), clinic.id) : 0,
    });
  });

  // =========================================================================
  // AGENDA BLINDADA (CRUD + CHECK-IN + CHAMAR NA TV + CONFIRMAR SINAL PIX)
  // =========================================================================

  /**
   * GET /api/admin/appointments
   */
  router.get("/appointments", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const todayStr = getSaoPauloTodayDateStr();

    const singleDate = String(req.query.date || "").trim();
    const fromParam = singleDate || String(req.query.from || addDaysToDateStr(todayStr, -1)).trim();
    const toParam = singleDate || String(req.query.to || addDaysToDateStr(todayStr, 14)).trim();
    const professionalId = String(req.query.professionalId || "").trim();
    const statusFilter = String(req.query.status || "").trim();
    const kindFilter = String(req.query.kind || "").trim();
    const search = String(req.query.search || "").trim().toLowerCase();

    const fromIso = fromParam.includes("T") ? fromParam : `${fromParam}T00:00:00`;
    const toIso = toParam.includes("T") ? toParam : `${toParam}T23:59:59`;

    const conditions = ["a.clinic_id = ?", "a.starts_at >= ?", "a.starts_at <= ?"];
    const params = [clinic.id, fromIso, toIso];

    // [upstream-seg] profissional preso a carteira: so a propria agenda (mais quebra de vidro).
    const escopo = await filtroEscopoConsultas(db, req);
    if (escopo) {
      conditions.push(escopo.sql);
      params.push(...escopo.params);
    } else if (professionalId) {
      conditions.push("a.professional_id = ?");
      params.push(professionalId);
    }
    if (statusFilter && statusFilter !== "all") {
      conditions.push("a.status = ?");
      params.push(statusFilter);
    }
    if (kindFilter && kindFilter !== "all") {
      conditions.push("a.kind = ?");
      params.push(kindFilter);
    }

    const rows = await db.all(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY a.starts_at ASC
      `, [...params]);

    let appointments = rows.map((r) => formatAppointmentRow(r, baseOrigin, clinic.name));
    if (search) {
      // Revisao M7a (I4): sem acesso clinico (recepcao e suporte), a busca nao olha as notas da
      // consulta, senao vira oraculo do texto que o redator esconde. O suporte tambem nao busca
      // no titulo, que ele recebe vazio.
      const clinico = hasClinicalAccess(req);
      const suporte = Boolean(req.impersonation);
      appointments = appointments.filter((a) => {
        const hay = [
          suporte ? "" : a.title,
          a.patient?.name,
          a.patient?.phone,
          a.professional?.name,
          a.service?.name,
          clinico ? a.notes : "",
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(search);
      });
    }

    const professionals = (await db.all("SELECT * FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY created_at ASC", [clinic.id]))
      .map(formatProfessional);

    const services = (await db.all("SELECT * FROM services WHERE clinic_id = ? AND active = 1 ORDER BY sort_order ASC, created_at ASC", [clinic.id]))
      .map(formatService);

    const counts = {
      total: appointments.length,
      scheduled: appointments.filter((a) => a.status === "scheduled").length,
      confirmed: appointments.filter((a) => a.status === "confirmed").length,
      waiting: appointments.filter((a) => a.status === "waiting").length,
      called: appointments.filter((a) => a.status === "called").length,
      completed: appointments.filter((a) => a.status === "completed").length,
      noShow: appointments.filter((a) => a.status === "no_show").length,
      blocked: appointments.filter((a) => a.kind === "block" || a.status === "blocked").length,
      pendingDeposit: appointments.filter(
        (a) => a.depositCents > 0 && a.depositStatus === "pending" && a.status !== "cancelled",
      ).length,
    };

    return res.json({
      range: { from: fromParam, to: toParam },
      counts,
      appointments,
      professionals,
      services,
    });
  });

  /**
   * GET /api/admin/appointments/:id
   */
  router.get("/appointments/:id", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const row = await db.one(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ? AND a.clinic_id = ?
        LIMIT 1
      `, [req.params.id, clinic.id]);

    if (!row) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }
    const foraDoEscopo = await negacaoDaConsulta(db, req, row); // [upstream-seg]
    if (foraDoEscopo) return res.status(foraDoEscopo.status).json(foraDoEscopo.body);
    return res.json({ appointment: formatAppointmentRow(row, baseOrigin, clinic.name) });
  });

  /**
   * POST /api/admin/appointments
   * Cria consulta, retorno, encaixe ou bloqueio na agenda.
   */
  router.post("/appointments", async (req, res, next) => {
    try {
      const clinic = req.clinic;
      const baseOrigin = await getBaseOrigin(db, req);
      const body = req.body || {};

      const kind = APPOINTMENT_KINDS.has(body.kind) ? body.kind : "consultation";
      const professionalId = String(body.professionalId || "").trim();
      const allowOverlap = Boolean(body.allowOverlap);

      if (!professionalId) {
        return res.status(400).json({
          error: "Selecione o profissional responsavel.",
          code: "MISSING_PROFESSIONAL",
        });
      }

      const professional = await db.one("SELECT * FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1", [professionalId, clinic.id]);
      if (!professional) {
        return res.status(404).json({
          error: "Profissional nao encontrado nesta clinica.",
          code: "PROFESSIONAL_NOT_FOUND",
        });
      }

      let rawStarts = body.startsAt;
      if (!rawStarts && body.date && body.time) {
        rawStarts = `${String(body.date).trim()}T${String(body.time).trim()}:00-03:00`;
      }
      const startsIso = toSaoPauloIso(rawStarts);
      if (!startsIso) {
        return res.status(400).json({
          error: "Informe data e horario validos (startsAt).",
          code: "INVALID_START_TIME",
        });
      }

      let service = null;
      if (body.serviceId && kind !== "block") {
        service = await db.one("SELECT * FROM services WHERE id = ? AND clinic_id = ? LIMIT 1", [String(body.serviceId).trim(), clinic.id]);
        if (!service) {
          return res.status(404).json({
            error: "Servico nao encontrado nesta clinica.",
            code: "SERVICE_NOT_FOUND",
          });
        }
      }

      const durationMin = Math.min(
        480,
        Math.max(10, Number(body.durationMin || service?.duration_min || (kind === "block" ? 60 : 45))),
      );
      const endsIso = body.endsAt
        ? toSaoPauloIso(body.endsAt)
        : toSaoPauloIso(new Date(new Date(startsIso).getTime() + durationMin * 60 * 1000));

      if (!endsIso || new Date(endsIso).getTime() <= new Date(startsIso).getTime()) {
        return res.status(400).json({
          error: "Horario final deve ser posterior ao horario inicial.",
          code: "INVALID_END_TIME",
        });
      }

      if (!allowOverlap) {
        const check = await findAppointmentConflict(db, clinic.id, professional.id, startsIso, endsIso);
        if (check.conflict) {
          return res.status(409).json({
            error: `Conflito de horario com "${check.conflict.title || check.conflict.patient_name || "outro agendamento"}" (${formatTimeFromIso(check.conflict.starts_at)} - ${formatTimeFromIso(check.conflict.ends_at)}). Use allowOverlap para forcar encaixe.`,
            code: "SLOT_CONFLICT",
            conflict: check.conflict,
          });
        }
      }

      const nowIso = new Date().toISOString();
      const apptId = makeId("apt");

      if (kind === "block") {
        const title = String(body.title || "Bloqueio de agenda").trim().slice(0, 140);
        const notes = String(body.notes || "").trim().slice(0, 500);
        // Rechecagem de conflito na mesma transacao da escrita (D20): duas requisicoes simultaneas.
        const conflito = await db.tx(async (tx) => {
          // Trava a agenda do profissional antes de reler o conflito (D20, Postgres).
          await lockResource(tx, "agenda", professional.id);
          if (!allowOverlap) {
            const recheck = await findAppointmentConflict(tx, clinic.id, professional.id, startsIso, endsIso);
            if (recheck.conflict) return recheck.conflict;
          }
          await tx.run(`
            INSERT INTO appointments (
              id, clinic_id, patient_id, professional_id, service_id,
              kind, title, starts_at, ends_at, duration_min, status,
              price_cents, deposit_cents, deposit_status, channel, notes,
              created_at, updated_at
            ) VALUES (?, ?, NULL, ?, NULL, 'block', ?, ?, ?, ?, 'blocked', 0, 0, 'none', 'admin', ?, ?, ?)
          `, [apptId, clinic.id, professional.id, title, startsIso, endsIso, durationMin, notes, nowIso, nowIso]);
          return null;
        });
        if (conflito) {
          return res.status(409).json({
            error: `Conflito de horario com "${conflito.title || conflito.patient_name || "outro agendamento"}" (${formatTimeFromIso(conflito.starts_at)} - ${formatTimeFromIso(conflito.ends_at)}). Use allowOverlap para forcar encaixe.`,
            code: "SLOT_CONFLICT",
            conflict: conflito,
          });
        }

        const created = await db.one(`
            SELECT a.*, pr.name AS professional_name, pr.role AS professional_role,
              pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url
            FROM appointments a
            LEFT JOIN professionals pr ON pr.id = a.professional_id
            WHERE a.id = ?
          `, [apptId]);

        return res.status(201).json({
          appointment: formatAppointmentRow(created, baseOrigin, clinic.name),
        });
      }

      let patient = null;
      let novoPaciente = null; // find-or-create acontece dentro da tx, depois da rechecagem
      if (body.patientId) {
        patient = await db.one("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [String(body.patientId).trim(), clinic.id]);
        if (!patient) {
          return res.status(404).json({
            error: "Paciente nao encontrado nesta clinica.",
            code: "PATIENT_NOT_FOUND",
          });
        }
      } else {
        const pName = String(body.patientName || "").trim();
        const pPhone = normalizePhoneDigits(body.patientPhone || "");
        const pEmail = String(body.patientEmail || "").trim().toLowerCase();
        if (pName.length < 2 || pPhone.length < 10) {
          return res.status(400).json({
            error: "Selecione um paciente existente ou informe patientName e patientPhone.",
            code: "MISSING_PATIENT",
          });
        }

        novoPaciente = { pName, pPhone, pEmail };
      }

      const priceCents = Math.max(0, Number(body.priceCents ?? service?.price_cents ?? clinic.avg_ticket_cents ?? 0));
      const depositCents = Math.max(
        0,
        Number(
          body.depositCents ??
            (clinic.deposit_required ? service?.deposit_cents ?? 0 : 0),
        ),
      );
      const depositPaid = Boolean(body.depositPaid);
      const depositStatus =
        depositCents <= 0 ? "none" : depositPaid ? "paid" : "pending";
      const requestedStatus = APPOINTMENT_STATUSES.has(body.status)
        ? body.status
        : depositPaid
          ? "confirmed"
          : "scheduled";

      const title = String(body.title || service?.name || "Consulta").trim().slice(0, 140);
      const chiefComplaint = String(body.chiefComplaint || "").trim().slice(0, 400);
      const notes = String(body.notes || "").trim().slice(0, 1000);
      const channel = String(body.channel || "admin").trim().slice(0, 40);
      const confirmToken = `cnf_${makeToken(12)}`;
      const triageToken = `trg_${makeToken(12)}`;

      let pixTxid = "";
      let pixPayload = "";
      let pixQrDataUrl = null;
      if (depositCents > 0 && clinic.pix_key && clinic.pix_key.trim()) {
        const pix = await generatePixQr({
          key: clinic.pix_key,
          keyType: clinic.pix_key_type,
          merchantName: clinic.pix_merchant_name || clinic.name,
          merchantCity: clinic.pix_merchant_city || clinic.city || "Sao Paulo",
          amountCents: depositCents,
          description: `Sinal ${title}`.slice(0, 45),
        });
        pixTxid = pix.txid;
        pixPayload = pix.payload;
        pixQrDataUrl = pix.qrDataUrl;
      }

      // Rechecagem de conflito na mesma transacao da escrita (D20): duas requisicoes simultaneas.
      const conflito = await db.tx(async (tx) => {
        // Travas antes das releituras (D20, Postgres): agenda do profissional e, no paciente
        // novo, o telefone na clinica. lockResources ordena (agenda < paciente-tel).
        await lockResources(tx, [
          ["agenda", professional.id],
          ...(novoPaciente ? [["paciente-tel", `${clinic.id}:${novoPaciente.pPhone}`]] : []),
        ]);
        if (!allowOverlap) {
          const recheck = await findAppointmentConflict(tx, clinic.id, professional.id, startsIso, endsIso);
          if (recheck.conflict) return recheck.conflict;
        }
        if (novoPaciente) {
          const { pName, pPhone, pEmail } = novoPaciente;
          const existing = await tx.one("SELECT * FROM patients WHERE clinic_id = ? AND phone = ? LIMIT 1", [clinic.id, pPhone]);
          if (existing) {
            patient = existing;
          } else {
            const newPatId = makeId("pat");
            const initialHistory = JSON.stringify([
              {
                from: null,
                stage: "agendado",
                at: nowIso,
                note: "Criado via agenda interna",
                by: req.user?.name || "admin",
              },
            ]);
            await tx.run(`
              INSERT INTO patients (
                id, clinic_id, name, phone, email, stage, estimated_value_cents,
                source, stage_history_json, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, 'agendado', ?, 'recepcao', ?, ?, ?)
            `, [newPatId,
              clinic.id,
              pName.slice(0, 140),
              pPhone,
              pEmail.slice(0, 140),
              Number(body.priceCents ?? service?.price_cents ?? clinic.avg_ticket_cents ?? 0),
              initialHistory,
              nowIso,
              nowIso,]);
            patient = await tx.one("SELECT * FROM patients WHERE id = ?", [newPatId]);
          }
        }
        await tx.run(`
          INSERT INTO appointments (
            id, clinic_id, patient_id, professional_id, service_id,
            kind, title, starts_at, ends_at, duration_min, status,
            price_cents, deposit_cents, deposit_status, deposit_paid_at,
            pix_txid, pix_payload, confirm_token, triage_token,
            confirmed_at, chief_complaint, channel, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [apptId,
          clinic.id,
          patient.id,
          professional.id,
          service?.id || null,
          kind,
          title,
          startsIso,
          endsIso,
          durationMin,
          requestedStatus,
          priceCents,
          depositCents,
          depositStatus,
          depositPaid ? nowIso : null,
          pixTxid,
          pixPayload,
          confirmToken,
          triageToken,
          requestedStatus === "confirmed" ? nowIso : null,
          chiefComplaint,
          channel,
          notes,
          nowIso,
          nowIso,]);

        // [upstream-sus] Quem paga: o convênio escolhido ou, sem escolha, a prefeitura padrão do
        // paciente (paciente encaminhado pela prefeitura já entra no BPA dela). A recepção troca
        // em "Pago por". Convênio de outra clínica, inativo ou fora da vigência fica de fora.
        {
          const dia = String(startsIso).slice(0, 10);
          let pagador = null;
          if (body.contractId) {
            const c = await tx.one("SELECT id, starts_on, ends_on FROM contracts WHERE id = ? AND clinic_id = ? AND kind = 'convenio' AND status = 'ativo'", [String(body.contractId), clinic.id]);
            if (c && !(c.starts_on && dia < c.starts_on) && !(c.ends_on && dia > c.ends_on)) pagador = c.id;
          } else if (body.contractId === undefined && patient.contract_id) {
            pagador = await contratoPadraoDoPaciente(tx, clinic.id, patient.id, dia);
          }
          if (pagador) await tx.run("UPDATE appointments SET contract_id = ? WHERE id = ? AND clinic_id = ?", [pagador, apptId, clinic.id]);
        }

        if (depositCents > 0) {
          await tx.run(`
            INSERT INTO transactions (
              id, clinic_id, patient_id, appointment_id, professional_id,
              type, category, description, amount_cents, method, status,
              pix_txid, pix_payload, due_date, paid_at, created_at
            ) VALUES (?, ?, ?, ?, ?, 'income', 'sinal_pix', ?, ?, 'pix', ?, ?, ?, ?, ?, ?)
          `, [makeId("tx"),
            clinic.id,
            patient.id,
            apptId,
            professional.id,
            `Sinal Pix · ${title} · ${patient.name}`,
            depositCents,
            depositPaid ? "paid" : "pending",
            pixTxid,
            pixPayload,
            formatDateFromIso(startsIso),
            depositPaid ? nowIso : null,
            nowIso,]);
        }

        await promotePatientStage(
          tx,
          patient.id,
          requestedStatus === "confirmed" ? "confirmado" : "agendado",
          `Agendamento criado (${title})`,
          req.user?.name || "admin",
        );
        return null;
      });
      if (conflito) {
        return res.status(409).json({
          error: `Conflito de horario com "${conflito.title || conflito.patient_name || "outro agendamento"}" (${formatTimeFromIso(conflito.starts_at)} - ${formatTimeFromIso(conflito.ends_at)}). Use allowOverlap para forcar encaixe.`,
          code: "SLOT_CONFLICT",
          conflict: conflito,
        });
      }

      const createdRow = await db.one(`
          SELECT
            a.*,
            p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
            p.stage AS patient_stage, p.allergies AS patient_allergies,
            pr.name AS professional_name, pr.role AS professional_role,
            pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
            s.name AS service_name, s.category AS service_category,
            s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
            s.deposit_cents AS service_deposit_cents
          FROM appointments a
          LEFT JOIN patients p ON p.id = a.patient_id
          LEFT JOIN professionals pr ON pr.id = a.professional_id
          LEFT JOIN services s ON s.id = a.service_id
          WHERE a.id = ?
        `, [apptId]);

      const formatted = formatAppointmentRow(createdRow, baseOrigin, clinic.name);

      void dispatchWebhookEvent(db, clinic.id, "appointment.created", {
        appointmentId: formatted.id,
        patientId: patient.id,
        patientName: patient.name,
        professionalId: professional.id,
        startsAt: formatted.startsAt,
        status: formatted.status,
        depositCents,
        depositStatus,
      });

      return res.status(201).json({
        appointment: formatted,
        pix: pixPayload ? { txid: pixTxid, payload: pixPayload, qrDataUrl: pixQrDataUrl } : null,
      });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * PATCH /api/admin/appointments/:id
   */
  router.patch("/appointments/:id", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const body = req.body || {};

    const current = await db.one("SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
    if (!current) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }

    const nextProfessionalId = body.professionalId
      ? String(body.professionalId).trim()
      : current.professional_id;
    const prof = await db.one("SELECT * FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1", [nextProfessionalId, clinic.id]);
    if (!prof) {
      return res.status(404).json({ error: "Profissional nao encontrado.", code: "PROFESSIONAL_NOT_FOUND" });
    }

    let nextStartsIso = current.starts_at;
    let bodyStartsIso = null; // so o que o corpo trouxe; o resto vem da linha relida na tx
    if (body.startsAt || (body.date && body.time)) {
      const rawStarts = body.startsAt || `${String(body.date).trim()}T${String(body.time).trim()}:00-03:00`;
      const parsed = toSaoPauloIso(rawStarts);
      if (!parsed) {
        return res.status(400).json({ error: "Horario inicial invalido.", code: "INVALID_START_TIME" });
      }
      nextStartsIso = parsed;
      bodyStartsIso = parsed;
    }

    const bodyDurationMin =
      body.durationMin !== undefined ? Math.min(480, Math.max(10, Number(body.durationMin))) : null;
    const nextDurationMin = bodyDurationMin !== null ? bodyDurationMin : current.duration_min;
    const nextEndsIso =
      body.endsAt !== undefined
        ? toSaoPauloIso(body.endsAt)
        : toSaoPauloIso(new Date(new Date(nextStartsIso).getTime() + nextDurationMin * 60 * 1000));

    if (!nextEndsIso || new Date(nextEndsIso).getTime() <= new Date(nextStartsIso).getTime()) {
      return res.status(400).json({ error: "Horario final invalido.", code: "INVALID_END_TIME" });
    }

    const timeChanged =
      nextStartsIso !== current.starts_at ||
      nextEndsIso !== current.ends_at ||
      nextProfessionalId !== current.professional_id;

    if (timeChanged && !body.allowOverlap) {
      const check = await findAppointmentConflict(
        db,
        clinic.id,
        nextProfessionalId,
        nextStartsIso,
        nextEndsIso,
        current.id,
      );
      if (check.conflict) {
        return res.status(409).json({
          error: `Conflito de horario com "${check.conflict.title || check.conflict.patient_name || "outro agendamento"}".`,
          code: "SLOT_CONFLICT",
          conflict: check.conflict,
        });
      }
    }

    if (body.status !== undefined && !APPOINTMENT_STATUSES.has(body.status)) {
      return res.status(400).json({ error: "Status de agendamento invalido.", code: "INVALID_STATUS" });
    }

    const nowIso = new Date().toISOString();
    let fimInvalido = false;
    let statusAntes = current.status;
    let statusDepois = current.status;
    // Rechecagem de conflito na mesma transacao da escrita (D20).
    const REPETIR = new Error("PATCH /appointments: repetir a tx com mais agendas travadas");
    const agendasExtras = [];
    let conflito = null;
    for (let tentativa = 0; ; tentativa += 1) {
      fimInvalido = false;
      try {
        conflito = await db.tx(async (tx) => {
          // Todo campo que o corpo nao definiu sai da leitura DENTRO da tx (ex.: cancelamento ou
          // remarcacao publica concorrente nao e desfeita por uma edicao de duracao/notas).
          // Cada campo de horario e resolvido sozinho: corpo ?? linha relida.
          // Travas (D20, Postgres): agenda do profissional atual e do novo (ordem canonica), depois
          // a linha da consulta.
          const travadas = new Set([current.professional_id, nextProfessionalId, ...agendasExtras]);
          await lockResources(tx, [...travadas].map((id) => ["agenda", id]));
          const fresh = (await tx.one(`SELECT * FROM appointments WHERE id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [current.id, clinic.id])) || current;
          const nextStatus = body.status !== undefined ? body.status : fresh.status;
          statusAntes = fresh.status;
          statusDepois = nextStatus;
          const nextTitle = body.title !== undefined ? String(body.title).trim().slice(0, 140) : fresh.title;
          const nextNotes = body.notes !== undefined ? String(body.notes).trim().slice(0, 1000) : fresh.notes;
          const nextComplaint =
            body.chiefComplaint !== undefined
              ? String(body.chiefComplaint).trim().slice(0, 400)
              : fresh.chief_complaint;
          const nextPriceCents =
            body.priceCents !== undefined ? Math.max(0, Number(body.priceCents)) : fresh.price_cents;
          const nextDepositCents =
            body.depositCents !== undefined ? Math.max(0, Number(body.depositCents)) : fresh.deposit_cents;
          const nextCalledRoom =
            body.calledRoom !== undefined ? String(body.calledRoom).trim().slice(0, 80) : fresh.called_room;
          const confirmedAt =
            nextStatus === "confirmed" && !fresh.confirmed_at ? nowIso : fresh.confirmed_at;
          const checkedInAt =
            nextStatus === "waiting" && !fresh.checked_in_at ? nowIso : fresh.checked_in_at;
          const calledAt = nextStatus === "called" && !fresh.called_at ? nowIso : fresh.called_at;
          const profId = body.professionalId ? String(body.professionalId).trim() : fresh.professional_id;
          // Profissional trocado por outra edicao no meio-tempo: a agenda dele nao esta travada. Trava
          // consultiva depois da trava de linha quebraria a ordem fixa; desfaz e repete a tx com o
          // conjunto maior (depois de 3 voltas, trava assim mesmo).
          if (!travadas.has(profId)) {
            if (tentativa < 3) {
              agendasExtras.push(profId);
              throw REPETIR;
            }
            await lockResource(tx, "agenda", profId);
          }
          const startsIso = bodyStartsIso ?? fresh.starts_at;
          const durMin = bodyDurationMin ?? fresh.duration_min;
          // Fim: endsAt do corpo; senao inicio + duracao quando o corpo mexeu em um dos dois; senao o fim atual.
          const endsIso =
            body.endsAt !== undefined
              ? toSaoPauloIso(body.endsAt)
              : bodyStartsIso !== null || bodyDurationMin !== null
                ? toSaoPauloIso(new Date(new Date(startsIso).getTime() + durMin * 60 * 1000))
                : fresh.ends_at;
          if (!endsIso || new Date(endsIso).getTime() <= new Date(startsIso).getTime()) {
            fimInvalido = true;
            return null;
          }
          const timeChangedFresh =
            startsIso !== fresh.starts_at || endsIso !== fresh.ends_at || profId !== fresh.professional_id;
          if (timeChangedFresh && !body.allowOverlap) {
            const recheck = await findAppointmentConflict(
              tx,
              clinic.id,
              profId,
              startsIso,
              endsIso,
              current.id,
            );
            if (recheck.conflict) return recheck.conflict;
          }
          await tx.run(`
            UPDATE appointments
            SET
              professional_id = ?,
              title = ?,
              starts_at = ?,
              ends_at = ?,
              duration_min = ?,
              status = ?,
              price_cents = ?,
              deposit_cents = ?,
              confirmed_at = ?,
              checked_in_at = ?,
              called_at = ?,
              called_room = ?,
              chief_complaint = ?,
              notes = ?,
              updated_at = ?
            WHERE id = ? AND clinic_id = ?
          `, [profId,
            nextTitle,
            startsIso,
            endsIso,
            durMin,
            nextStatus,
            nextPriceCents,
            nextDepositCents,
            confirmedAt,
            checkedInAt,
            calledAt,
            nextCalledRoom,
            nextComplaint,
            nextNotes,
            nowIso,
            current.id,
            clinic.id,]);

          if (current.patient_id) {
            if (nextStatus === "completed") {
              await tx.run("UPDATE patients SET last_visit_at = ?, updated_at = ? WHERE id = ?", [startsIso,
                nowIso,
                current.patient_id,]);
              await promotePatientStage(
                tx,
                current.patient_id,
                "avaliado",
                `Atendimento concluido (${nextTitle})`,
                req.user?.name || "admin",
              );
            } else if (nextStatus === "confirmed") {
              await promotePatientStage(
                tx,
                current.patient_id,
                "confirmado",
                "Consulta confirmada na agenda",
                req.user?.name || "admin",
              );
            }
          }
          return null;
        });
        break;
      } catch (e) {
        if (e !== REPETIR) throw e;
      }
    }
    if (fimInvalido) {
      return res.status(400).json({ error: "Horario final invalido.", code: "INVALID_END_TIME" });
    }
    if (conflito) {
      return res.status(409).json({
        error: `Conflito de horario com "${conflito.title || conflito.patient_name || "outro agendamento"}".`,
        code: "SLOT_CONFLICT",
        conflict: conflito,
      });
    }

    const updatedRow = await db.one(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `, [current.id]);

    const formatted = formatAppointmentRow(updatedRow, baseOrigin, clinic.name);

    const eventName =
      statusDepois !== statusAntes && ["completed", "cancelled", "no_show"].includes(statusDepois)
        ? `appointment.${statusDepois}`
        : "appointment.updated";
    void dispatchWebhookEvent(db, clinic.id, eventName, {
      appointmentId: formatted.id,
      status: formatted.status,
      startsAt: formatted.startsAt,
    });

    return res.json({ appointment: formatted });
  });

  /**
   * DELETE /api/admin/appointments/:id
   */
  router.delete("/appointments/:id", async (req, res) => {
    const clinic = req.clinic;
    const current = await db.one("SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
    if (!current) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }

    const hard = req.query.hard === "1" || req.query.hard === "true" || current.kind === "block";
    if (hard) {
      await db.run("DELETE FROM appointments WHERE id = ? AND clinic_id = ?", [current.id, clinic.id]);
      return res.json({ ok: true, deleted: true, id: current.id });
    }

    const nowIso = new Date().toISOString();
    await db.run("UPDATE appointments SET status = 'cancelled', updated_at = ? WHERE id = ?", [nowIso,
      current.id,]);
    void dispatchWebhookEvent(db, clinic.id, "appointment.cancelled", {
      appointmentId: current.id,
      patientId: current.patient_id,
    });
    return res.json({ ok: true, cancelled: true, id: current.id });
  });

  /**
   * POST /api/admin/appointments/:id/status
   */
  router.post("/appointments/:id/status", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const status = String(req.body?.status || "").trim();
    if (!APPOINTMENT_STATUSES.has(status)) {
      return res.status(400).json({ error: "Status invalido.", code: "INVALID_STATUS" });
    }

    const nowIso = new Date().toISOString();
    // Releitura travada e escritas numa tx (D20): os campos que nao mudam saem da linha atual,
    // nao de uma leitura velha (ex.: remarcacao ou cancelamento no meio-tempo).
    const out = await db.tx(async (tx) => {
      const current = await tx.one(`SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1${forNoKeyUpdate(tx)}`, [req.params.id, clinic.id]);
      if (!current) return null;
      const prof = await tx.one("SELECT room_name FROM professionals WHERE id = ?", [current.professional_id]);

      const confirmedAt = status === "confirmed" ? current.confirmed_at || nowIso : current.confirmed_at;
      const checkedInAt = status === "waiting" ? current.checked_in_at || nowIso : current.checked_in_at;
      const calledAt = status === "called" ? nowIso : current.called_at;
      const calledRoom =
        status === "called"
          ? String(req.body?.roomName || current.called_room || prof?.room_name || "Consultorio 01").slice(0, 80)
          : current.called_room;

      await tx.run(`
        UPDATE appointments
        SET status = ?, confirmed_at = ?, checked_in_at = ?, called_at = ?, called_room = ?, updated_at = ?
        WHERE id = ?
      `, [status, confirmedAt, checkedInAt, calledAt, calledRoom, nowIso, current.id]);

      if (current.patient_id) {
        if (status === "completed") {
          await tx.run("UPDATE patients SET last_visit_at = ?, updated_at = ? WHERE id = ?", [current.starts_at,
            nowIso,
            current.patient_id,]);
          await promotePatientStage(tx, current.patient_id, "avaliado", "Consulta concluida", req.user?.name || "admin");
        } else if (status === "confirmed") {
          await promotePatientStage(tx, current.patient_id, "confirmado", "Consulta confirmada", req.user?.name || "admin");
        }
      }
      return { current, calledRoom };
    });
    if (!out) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }
    const { current, calledRoom } = out;

    const updatedRow = await db.one(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `, [current.id]);

    void dispatchWebhookEvent(db, clinic.id, `appointment.${status}`, {
      appointmentId: current.id,
      status,
      calledRoom,
    });

    return res.json({ appointment: formatAppointmentRow(updatedRow, baseOrigin, clinic.name) });
  });

  /**
   * POST /api/admin/appointments/:id/checkin
   */
  router.post("/appointments/:id/checkin", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const nowIso = new Date().toISOString();
    // Releitura travada, checagens e escritas numa tx (D20).
    const out = await db.tx(async (tx) => {
      const current = await tx.one(`SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1${forNoKeyUpdate(tx)}`, [req.params.id, clinic.id]);
      if (!current) return { erro: [404, { error: "Agendamento nao encontrado.", code: "NOT_FOUND" }] };
      if (current.kind === "block") return { erro: [400, { error: "Bloqueios nao possuem check-in.", code: "IS_BLOCK" }] };
      await tx.run(`
        UPDATE appointments
        SET status = 'waiting', checked_in_at = ?, confirmed_at = COALESCE(confirmed_at, ?), updated_at = ?
        WHERE id = ?
      `, [nowIso, nowIso, nowIso, current.id]);
      if (current.patient_id) {
        await promotePatientStage(tx, current.patient_id, "confirmado", "Check-in na recepcao", req.user?.name || "admin");
      }
      return { current };
    });
    if (out.erro) return res.status(out.erro[0]).json(out.erro[1]);
    const { current } = out;

    const updatedRow = await db.one(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `, [current.id]);

    void dispatchWebhookEvent(db, clinic.id, "appointment.checked_in", {
      appointmentId: current.id,
      patientId: current.patient_id,
      checkedInAt: nowIso,
    });

    return res.json({ appointment: formatAppointmentRow(updatedRow, baseOrigin, clinic.name) });
  });

  /**
   * POST /api/admin/appointments/:id/call-tv
   */
  router.post("/appointments/:id/call-tv", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const nowIso = new Date().toISOString();
    // Releitura travada, checagens e escrita numa tx (D20).
    const out = await db.tx(async (tx) => {
      const current = await tx.one(`SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1${forNoKeyUpdate(tx)}`, [req.params.id, clinic.id]);
      if (!current) return { erro: [404, { error: "Agendamento nao encontrado.", code: "NOT_FOUND" }] };
      if (current.kind === "block") return { erro: [400, { error: "Bloqueios nao podem ser chamados na TV.", code: "IS_BLOCK" }] };
      const prof = await tx.one("SELECT name, room_name FROM professionals WHERE id = ?", [current.professional_id]);
      const roomName = String(req.body?.roomName || prof?.room_name || current.called_room || "Consultorio 01")
        .trim()
        .slice(0, 80);
      await tx.run(`
        UPDATE appointments
        SET
          status = 'called',
          called_at = ?,
          called_room = ?,
          checked_in_at = COALESCE(checked_in_at, ?),
          updated_at = ?
        WHERE id = ?
      `, [nowIso, roomName, nowIso, nowIso, current.id]);
      return { current, prof, roomName };
    });
    if (out.erro) return res.status(out.erro[0]).json(out.erro[1]);
    const { current, prof, roomName } = out;

    const updatedRow = await db.one(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `, [current.id]);

    const formatted = formatAppointmentRow(updatedRow, baseOrigin, clinic.name);

    void dispatchWebhookEvent(db, clinic.id, "tv.patient_called", {
      appointmentId: current.id,
      patientName: formatted.patient?.name || "Paciente",
      roomName,
      professionalName: prof?.name || "",
      calledAt: nowIso,
    });

    return res.json({
      appointment: formatted,
      tvCall: {
        appointmentId: current.id,
        roomName,
        professionalName: prof?.name || "",
        calledAt: nowIso,
      },
    });
  });

  /**
   * POST /api/admin/appointments/:id/confirm-deposit
   */
  router.post("/appointments/:id/confirm-deposit", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const current = await db.one("SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
    if (!current) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }
    if (current.kind === "block") {
      return res.status(400).json({ error: "Bloqueios nao possuem sinal Pix.", code: "IS_BLOCK" });
    }

    const nowIso = new Date().toISOString();
    const amountCents = Math.max(
      0,
      Number(req.body?.amountCents ?? current.deposit_cents ?? 0),
    );

    // Leitura do status, da transacao existente e escrita dependente na mesma transacao (D20).
    await db.tx(async (tx) => {
      const fresh = (await tx.one(`SELECT status FROM appointments WHERE id = ?${forNoKeyUpdate(tx)}`, [current.id])) || current;
      const nextStatus = fresh.status === "scheduled" ? "confirmed" : fresh.status;
      await tx.run(`
        UPDATE appointments
        SET
          deposit_cents = ?,
          deposit_status = 'paid',
          deposit_paid_at = ?,
          status = ?,
          confirmed_at = COALESCE(confirmed_at, ?),
          updated_at = ?
        WHERE id = ?
      `, [amountCents, nowIso, nextStatus, nowIso, nowIso, current.id]);

      const existingTx = await tx.one(`
          SELECT id FROM transactions
          WHERE appointment_id = ? AND clinic_id = ? AND category = 'sinal_pix'
          ORDER BY created_at DESC LIMIT 1
        `, [current.id, clinic.id]);

      if (existingTx) {
        await tx.run(`
          UPDATE transactions
          SET amount_cents = ?, status = 'paid', paid_at = ?
          WHERE id = ?
        `, [amountCents, nowIso, existingTx.id]);
      } else if (amountCents > 0) {
        const pat = current.patient_id
          ? await tx.one("SELECT name FROM patients WHERE id = ?", [current.patient_id])
          : null;
        await tx.run(`
          INSERT INTO transactions (
            id, clinic_id, patient_id, appointment_id, professional_id,
            type, category, description, amount_cents, method, status,
            pix_txid, pix_payload, due_date, paid_at, created_at
          ) VALUES (?, ?, ?, ?, ?, 'income', 'sinal_pix', ?, ?, 'pix', 'paid', ?, ?, ?, ?, ?)
        `, [makeId("tx"),
          clinic.id,
          current.patient_id,
          current.id,
          current.professional_id,
          `Sinal Pix · ${current.title || "Consulta"} · ${pat?.name || "Paciente"}`,
          amountCents,
          current.pix_txid || "",
          current.pix_payload || "",
          getSaoPauloTodayDateStr(),
          nowIso,
          nowIso,]);
      }

      if (current.patient_id) {
        await promotePatientStage(
          tx,
          current.patient_id,
          "confirmado",
          `Sinal Pix confirmado (${formatMoneyBr(amountCents)})`,
          req.user?.name || "admin",
        );
      }
    });

    const updatedRow = await db.one(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `, [current.id]);

    const formatted = formatAppointmentRow(updatedRow, baseOrigin, clinic.name);

    void dispatchWebhookEvent(db, clinic.id, "deposit.paid", {
      appointmentId: current.id,
      patientId: current.patient_id,
      amountCents,
      paidAt: nowIso,
    });

    return res.json({ appointment: formatted });
  });

  // =========================================================================
  // CRM PACIENTES + KANBAN + FICHA 360 + PRONTUARIO + PROPOSTAS
  // =========================================================================

  /**
   * GET /api/admin/patients
   */
  router.get("/patients", async (req, res) => {
    const clinic = req.clinic;
    const stageFilter = String(req.query.stage || "").trim();
    const sourceFilter = String(req.query.source || "").trim().toLowerCase();
    const tagFilter = String(req.query.tag || "").trim().toLowerCase();
    const search = String(req.query.search || "").trim().toLowerCase();
    const sort = String(req.query.sort || "updated").trim();
    const escopo = await filtroEscopoPacientes(db, req); // [upstream-seg] carteira do profissional

    const rows = await db.all(`
        SELECT
          p.*,
          (SELECT COUNT(*) FROM appointments a WHERE a.patient_id = p.id AND a.status != 'cancelled') AS appointments_count,
          (SELECT MIN(a.starts_at) FROM appointments a WHERE a.patient_id = p.id AND a.starts_at >= ? AND a.status NOT IN ('cancelled', 'no_show')) AS next_appointment_at,
          (SELECT COUNT(*) FROM clinical_notes n WHERE n.patient_id = p.id) AS notes_count,
          (SELECT COUNT(*) FROM proposals pr WHERE pr.patient_id = p.id AND pr.status IN ('sent', 'viewed')) AS open_proposals_count,
          (SELECT COALESCE(SUM(pr.final_cents), 0) FROM proposals pr WHERE pr.patient_id = p.id AND pr.status IN ('sent', 'viewed')) AS open_proposals_cents,
          (SELECT COALESCE(SUM(tx.amount_cents), 0) FROM transactions tx WHERE tx.patient_id = p.id AND tx.type = 'income' AND tx.status = 'paid') AS total_paid_cents,
          (SELECT w.id FROM wa_contacts w WHERE w.patient_id = p.id AND w.clinic_id = p.clinic_id ORDER BY w.last_message_at DESC NULLS LAST LIMIT 1) AS wa_contact_id,
          (SELECT MAX(w.last_message_at) FROM wa_contacts w WHERE w.patient_id = p.id AND w.clinic_id = p.clinic_id) AS wa_last_message_at
        FROM patients p
        WHERE p.clinic_id = ? AND p.archived_at IS NULL${escopo ? ` AND ${escopo.sql}` : ""}
        ORDER BY p.updated_at DESC
      `, [`${getSaoPauloTodayDateStr()}T00:00:00`, clinic.id, ...(escopo?.params || [])]);

    // Atendente nao ve dado clinico (alergia, remedio, queixa, observacoes).
    const hideClinical = !hasClinicalAccess(req);
    const allFormatted = rows.map((r) => {
      const tags = safeJsonParse(r.tags_json, []);
      if (hideClinical) {
        r.allergies = null;
        r.medications = null;
        r.blood_type = null;
        r.chief_complaint = null;
        r.notes = null;
        r.cpf = null;
      }
      const firstName = String(r.name || "").split(/\s+/)[0] || "ola";
      return {
        id: r.id,
        clinicId: r.clinic_id,
        name: r.name,
        phone: r.phone,
        email: r.email,
        cpf: r.cpf,
        birthDate: r.birth_date,
        stage: r.stage,
        estimatedValueCents: r.estimated_value_cents,
        source: r.source,
        utmSource: r.utm_source,
        utmCampaign: r.utm_campaign,
        allergies: r.allergies,
        medications: r.medications,
        bloodType: r.blood_type,
        chiefComplaint: r.chief_complaint,
        tags,
        notes: r.notes,
        lastVisitAt: r.last_visit_at || null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        appointmentsCount: r.appointments_count || 0,
        nextAppointmentAt: r.next_appointment_at || null,
        notesCount: r.notes_count || 0,
        openProposalsCount: r.open_proposals_count || 0,
        openProposalsCents: r.open_proposals_cents || 0,
        totalPaidCents: r.total_paid_cents || 0,
        waContactId: r.wa_contact_id || null,
        waLastMessageAt: r.wa_last_message_at || null,
        whatsappUrl: buildWhatsAppUrl(
          r.phone,
          `Ola ${firstName}! Aqui e da equipe ${clinic.name}. Tudo bem?`,
        ),
      };
    });

    let filteredForBoard = allFormatted;
    if (search) {
      filteredForBoard = filteredForBoard.filter((p) => {
        const hay = [p.name, p.phone, p.email, p.cpf, p.chiefComplaint, p.notes, ...(p.tags || [])]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(search);
      });
    }
    if (sourceFilter && sourceFilter !== "all") {
      filteredForBoard = filteredForBoard.filter((p) => String(p.source || "").toLowerCase() === sourceFilter);
    }
    if (tagFilter) {
      filteredForBoard = filteredForBoard.filter((p) =>
        (p.tags || []).some((t) => String(t).toLowerCase() === tagFilter),
      );
    }

    const stages = PATIENT_STAGES.map((st) => {
      const items = filteredForBoard.filter((p) => p.stage === st.key);
      return {
        key: st.key,
        label: st.label,
        order: st.order,
        count: items.length,
        estimatedValueCents: items.reduce(
          (acc, p) => acc + Math.max(Number(p.estimatedValueCents || 0), Number(p.openProposalsCents || 0)),
          0,
        ),
      };
    });

    let patients = filteredForBoard;
    if (stageFilter && stageFilter !== "all") {
      patients = patients.filter((p) => p.stage === stageFilter);
    }

    if (sort === "value") {
      patients.sort((a, b) => b.estimatedValueCents - a.estimatedValueCents);
    } else if (sort === "name") {
      patients.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
    } else if (sort === "last_visit") {
      patients.sort((a, b) => String(b.lastVisitAt || "").localeCompare(String(a.lastVisitAt || "")));
    }

    return res.json({
      total: patients.length,
      stages,
      patients,
    });
  });

  /**
   * POST /api/admin/patients
   */
  router.post("/patients", async (req, res) => {
    const clinic = req.clinic;
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const phone = normalizePhoneDigits(body.phone || "");

    if (name.length < 2) {
      return res.status(400).json({ error: "Informe o nome do paciente.", code: "INVALID_NAME" });
    }
    if (phone.length < 10) {
      return res.status(400).json({
        error: "Informe um WhatsApp/telefone valido com DDD.",
        code: "INVALID_PHONE",
      });
    }

    const stage = STAGE_KEYS.has(body.stage) ? body.stage : "lead_site";
    const nowIso = new Date().toISOString();
    const patientId = makeId("pat");
    const tags = sanitizeTags(body.tags);
    const stageHistory = JSON.stringify([
      {
        from: null,
        stage,
        at: nowIso,
        note: String(body.stageNote || "Cadastro no CRM").slice(0, 200),
        by: req.user?.name || "admin",
      },
    ]);

    // [upstream-pront] identificacao (CNS, sexo, mae, nome social, raca/cor, endereco, contato).
    const ident = lerIdentificacao(body);
    if (ident.error) return res.status(400).json({ error: ident.error, code: ident.code });
    const cpfDigits = String(body.cpf || "").replace(/\D/g, "").slice(0, 14);
    // Checagem de duplicidade e insercao na mesma transacao (D20).
    const duplicate = await db.tx(async (tx) => {
      // Trava o telefone (e o CPF/CNS) na clinica antes da releitura (D20, Postgres).
      await lockResources(tx, [["paciente-tel", `${clinic.id}:${phone}`], ...travasDeDocumento(clinic.id, { cpf: cpfDigits, cns: ident.set.cns })]);
      const dup = await tx.one("SELECT id, name, phone, stage FROM patients WHERE clinic_id = ? AND phone = ? LIMIT 1", [clinic.id, phone]);
      if (dup) return dup;
      const doc = await documentoRepetido(tx, { clinicId: clinic.id, cpf: cpfDigits, cns: ident.set.cns });
      if (doc) return { documento: doc };
      await tx.run(`
        INSERT INTO patients (
          id, clinic_id, name, phone, email, cpf, birth_date, stage,
          estimated_value_cents, source, utm_source, utm_campaign,
          allergies, medications, blood_type, chief_complaint,
          tags_json, stage_history_json, notes, created_at, updated_at,
          cns, sex, mother_name, social_name, race_color, nationality, address_json, emergency_contact_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [patientId,
        clinic.id,
        name.slice(0, 140),
        phone,
        String(body.email || "").trim().toLowerCase().slice(0, 140),
        cpfDigits,
        String(body.birthDate || "").trim().slice(0, 20),
        stage,
        Math.max(0, Number(body.estimatedValueCents ?? clinic.avg_ticket_cents ?? 0)),
        String(body.source || "manual").trim().slice(0, 60),
        String(body.utmSource || "").trim().slice(0, 80),
        String(body.utmCampaign || "").trim().slice(0, 80),
        String(body.allergies || "").trim().slice(0, 400),
        String(body.medications || "").trim().slice(0, 400),
        String(body.bloodType || "").trim().slice(0, 10),
        String(body.chiefComplaint || "").trim().slice(0, 500),
        JSON.stringify(tags),
        stageHistory,
        String(body.notes || "").trim().slice(0, 2000),
        nowIso,
        nowIso,
        ident.set.cns, ident.set.sex, ident.set.mother_name, ident.set.social_name,
        ident.set.race_color, ident.set.nationality, ident.set.address_json, ident.set.emergency_contact_json,]);
      return null;
    });
    if (duplicate?.documento) return res.status(409).json(RESPOSTA_DOCUMENTO_REPETIDO(duplicate.documento));
    if (duplicate) {
      return res.status(409).json({
        error: `Ja existe um paciente cadastrado com este telefone (${duplicate.name}).`,
        code: "DUPLICATE_PATIENT",
        existingPatient: duplicate,
      });
    }

    const row = await db.one("SELECT * FROM patients WHERE id = ?", [patientId]);

    void dispatchWebhookEvent(db, clinic.id, "patient.created", {
      patientId,
      name: row.name,
      phone: row.phone,
      stage: row.stage,
    });

    return res.status(201).json({
      patient: {
        id: row.id,
        clinicId: row.clinic_id,
        name: row.name,
        phone: row.phone,
        email: row.email,
        cpf: row.cpf,
        birthDate: row.birth_date,
        ...identificacaoDaLinha(row), // [upstream-pront]
        stage: row.stage,
        estimatedValueCents: row.estimated_value_cents,
        source: row.source,
        allergies: row.allergies,
        medications: row.medications,
        bloodType: row.blood_type,
        chiefComplaint: row.chief_complaint,
        tags: safeJsonParse(row.tags_json, []),
        stageHistory: safeJsonParse(row.stage_history_json, []),
        notes: row.notes,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    });
  });

  /**
   * GET /api/admin/patients/:id
   * Ficha 360 completa.
   */
  router.get("/patients/:id", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const pat = await db.one("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);

    if (!pat) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }
    const foraDoEscopo = await negacaoDoEscopo(db, req, pat.id); // [upstream-seg]
    if (foraDoEscopo) return res.status(foraDoEscopo.status).json(foraDoEscopo.body);

    const appointments = (await db.all(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.clinic_id = ? AND a.patient_id = ?
        ORDER BY a.starts_at DESC
      `, [clinic.id, pat.id]))
      .map((r) => formatAppointmentRow(r, baseOrigin, clinic.name));

    const clinicalNotes = (await db.all(`
        SELECT n.*, pr.name AS professional_name, pr.role AS professional_role, pr.registry AS professional_registry
        FROM clinical_notes n
        LEFT JOIN professionals pr ON pr.id = n.professional_id
        WHERE n.clinic_id = ? AND n.patient_id = ?
        ORDER BY n.created_at DESC
      `, [clinic.id, pat.id]))
      .map(formatClinicalNote);

    // Suporte (revisao M7a, I3): sem propostas (o token abre o aceite publico) e sem lancamentos.
    // O redator do suporte tambem esvazia as chaves; aqui nem se consulta.
    const semFinanceiro = Boolean(req.impersonation);
    const proposals = semFinanceiro ? [] : (await db.all(`
        SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone, prof.name AS professional_name
        FROM proposals pr
        JOIN patients p ON p.id = pr.patient_id
        LEFT JOIN professionals prof ON prof.id = pr.professional_id
        WHERE pr.clinic_id = ? AND pr.patient_id = ?
        ORDER BY pr.created_at DESC
      `, [clinic.id, pat.id]))
      .map((r) => formatProposal(r, baseOrigin));

    const transactions = semFinanceiro ? [] : (await db.all(`
        SELECT * FROM transactions
        WHERE clinic_id = ? AND patient_id = ?
        ORDER BY due_date DESC, created_at DESC
      `, [clinic.id, pat.id]))
      .map((tx) => ({
        id: tx.id,
        type: tx.type,
        category: tx.category,
        description: tx.description,
        amountCents: tx.amount_cents,
        method: tx.method,
        status: tx.status,
        pixTxid: tx.pix_txid,
        pixPayload: tx.pix_payload,
        dueDate: tx.due_date,
        paidAt: tx.paid_at,
        createdAt: tx.created_at,
      }));

    const recoveryActions = (await db.all(`
        SELECT * FROM recovery_actions
        WHERE clinic_id = ? AND patient_id = ?
        ORDER BY created_at DESC
      `, [clinic.id, pat.id]))
      .map((ra) => ({
        id: ra.id,
        queueType: ra.queue_type,
        status: ra.status,
        potentialCents: ra.potential_cents,
        recoveredCents: ra.recovered_cents,
        channel: ra.channel,
        notes: ra.notes,
        createdAt: ra.created_at,
        resolvedAt: ra.resolved_at,
      }));

    const totalPaidCents = transactions
      .filter((t) => t.type === "income" && t.status === "paid")
      .reduce((acc, t) => acc + Number(t.amountCents || 0), 0);
    const totalPendingCents = transactions
      .filter((t) => t.type === "income" && t.status === "pending")
      .reduce((acc, t) => acc + Number(t.amountCents || 0), 0);
    const openProposalsCents = proposals
      .filter((p) => ["sent", "viewed"].includes(p.status))
      .reduce((acc, p) => acc + Number(p.finalCents || 0), 0);

    const firstName = String(pat.name || "").split(/\s+/)[0] || "ola";
    // [upstream-pront] alergias e remedios estruturados e acesso de emergencia vigente.
    const extras = await extrasDaFicha(db, req, pat.id);

    return res.json({
      clinic: formatClinicBrief(clinic),
      breakGlass: extras.breakGlass,
      patient: {
        id: pat.id,
        clinicId: pat.clinic_id,
        name: pat.name,
        phone: pat.phone,
        email: pat.email,
        cpf: pat.cpf,
        birthDate: pat.birth_date,
        ...identificacaoDaLinha(pat), // [upstream-pront]
        contractId: pat.contract_id || null, // [upstream-sus] prefeitura padrão
        stage: pat.stage,
        estimatedValueCents: pat.estimated_value_cents,
        source: pat.source,
        utmSource: pat.utm_source,
        utmCampaign: pat.utm_campaign,
        allergies: pat.allergies,
        medications: pat.medications,
        bloodType: pat.blood_type,
        chiefComplaint: pat.chief_complaint,
        triage: safeJsonParse(pat.triage_json, {}),
        tags: safeJsonParse(pat.tags_json, []),
        stageHistory: safeJsonParse(pat.stage_history_json, []),
        notes: pat.notes,
        lastVisitAt: pat.last_visit_at || null,
        createdAt: pat.created_at,
        updatedAt: pat.updated_at,
        whatsappUrl: buildWhatsAppUrl(
          pat.phone,
          `Ola ${firstName}! Aqui e da ${clinic.name}.`,
        ),
      },
      summary: {
        totalPaidCents,
        totalPendingCents,
        openProposalsCents,
        appointmentsCount: appointments.filter((a) => a.status !== "cancelled").length,
        completedCount: appointments.filter((a) => a.status === "completed").length,
        noShowCount: appointments.filter((a) => a.status === "no_show").length,
        notesCount: clinicalNotes.length,
        proposalsCount: proposals.length,
      },
      appointments,
      clinicalNotes,
      structuredAllergies: extras.structuredAllergies, // [upstream-pront]
      structuredMedications: extras.structuredMedications, // [upstream-pront]
      proposals,
      transactions,
      recoveryActions,
    });
  });

  /**
   * PATCH /api/admin/patients/:id
   */
  router.patch("/patients/:id", async (req, res) => {
    const clinic = req.clinic;
    const body = { ...(req.body || {}) };
    // Recepcao atualiza cadastro, nunca campo clinico.
    if (!hasClinicalAccess(req)) for (const k of CLINICAL_PATIENT_BODY_FIELDS) delete body[k];
    const current = await db.one("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
    if (!current) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }

    const nextName =
      body.name !== undefined ? String(body.name).trim().slice(0, 140) : current.name;
    if (nextName.length < 2) {
      return res.status(400).json({ error: "Nome do paciente invalido.", code: "INVALID_NAME" });
    }

    const nextPhone =
      body.phone !== undefined ? normalizePhoneDigits(body.phone) : current.phone;
    if (nextPhone.length < 10) {
      return res.status(400).json({ error: "Telefone do paciente invalido.", code: "INVALID_PHONE" });
    }

    if (nextPhone !== current.phone) {
      const clash = await db.one("SELECT id, name FROM patients WHERE clinic_id = ? AND phone = ? AND id != ? LIMIT 1", [clinic.id, nextPhone, current.id]);
      if (clash) {
        return res.status(409).json({
          error: `Este telefone ja pertence ao paciente ${clash.name}.`,
          code: "DUPLICATE_PHONE",
        });
      }
    }

    // Etapa fora do funil so e recusada quando muda de fato: devolver a etapa atual continua
    // valido (ex.: 'scheduled' e 'contacted', que o agendamento pelo site ainda grava; o
    // 'active_patient' do aceite publico de proposta saiu na Q31, migracao 7002). A decisao final
    // usa a leitura dentro da tx.
    if (body.stage !== undefined && body.stage !== current.stage && !STAGE_KEYS.has(body.stage)) {
      return res.status(400).json({ error: "Etapa do funil invalida.", code: "INVALID_STAGE" });
    }

    const nextTagsJson =
      body.tags !== undefined ? JSON.stringify(sanitizeTags(body.tags)) : current.tags_json;
    const nowIso = new Date().toISOString();
    // [upstream-pront] identificacao: so o que veio no corpo; CPF/CNS novos nao repetem na clinica.
    const ident = lerIdentificacao(body, { parcial: true });
    if (ident.error) return res.status(400).json({ error: ident.error, code: ident.code });
    const cpfNovo = body.cpf !== undefined ? String(body.cpf).replace(/\D/g, "").slice(0, 14) : "";
    const docsNovos = { cpf: cpfNovo, cns: ident.set.cns || "" };

    // Rechecagem do telefone na mesma transacao do UPDATE (D20): dois PATCH simultaneos.
    const clash = await db.tx(async (tx) => {
      // Todo campo que o corpo nao definiu sai da leitura DENTRO da tx: uma escrita concorrente
      // (POST /patients/:id/stage, triagem publica) nao e sobrescrita por um PATCH que nao a pediu.
      // Travas (D20, Postgres): o telefone novo (e o CPF/CNS novos) na clinica, depois a linha do paciente.
      await lockResources(tx, [
        ...(body.phone !== undefined ? [["paciente-tel", `${clinic.id}:${nextPhone}`]] : []),
        ...travasDeDocumento(clinic.id, docsNovos),
      ]);
      const fresco = (await tx.one(`SELECT * FROM patients WHERE id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [current.id, clinic.id])) || current;
      const phoneFinal = body.phone !== undefined ? nextPhone : fresco.phone;
      // [upstream-sus] Prefeitura/convênio padrão do paciente (contrato ativo da clínica): as
      // consultas novas nascem com esse "Pago por" e as evoluções sem consulta entram no BPA dela.
      const nextContractId = body.contractId !== undefined ? (body.contractId ? String(body.contractId).slice(0, 80) : null) : undefined;
      if (nextContractId && !(await tx.one(`SELECT id FROM contracts WHERE id = ? AND clinic_id = ? AND kind = 'convenio' AND status = 'ativo'${forNoKeyUpdate(tx)}`, [nextContractId, clinic.id]))) {
        return { invalidPayer: true };
      }
      if (phoneFinal !== fresco.phone) {
        const c = await tx.one("SELECT id, name FROM patients WHERE clinic_id = ? AND phone = ? AND id != ? LIMIT 1", [clinic.id, phoneFinal, current.id]);
        if (c) return c;
      }
      // Documento so e conferido quando muda (cadastros antigos repetidos ficam como estao).
      const doc = await documentoRepetido(tx, {
        clinicId: clinic.id,
        cpf: cpfNovo && cpfNovo !== fresco.cpf ? cpfNovo : "",
        cns: docsNovos.cns && docsNovos.cns !== fresco.cns ? docsNovos.cns : "",
        excetoId: current.id,
      });
      if (doc) return { documento: doc };
      // [upstream-sus] grava a prefeitura padrao so depois das recusas (o retorno nao desfaz a tx).
      if (nextContractId !== undefined) await tx.run("UPDATE patients SET contract_id = ? WHERE id = ? AND clinic_id = ?", [nextContractId, current.id, clinic.id]);
      let nextStage = fresco.stage;
      let nextStageHistory = fresco.stage_history_json;
      if (body.stage !== undefined && body.stage !== fresco.stage) {
        if (!STAGE_KEYS.has(body.stage)) return { invalidStage: true };
        nextStage = body.stage;
        nextStageHistory = appendStageHistory(fresco.stage_history_json, {
          from: fresco.stage,
          stage: nextStage,
          note: body.stageNote || "Atualizado na ficha do paciente",
          by: req.user?.name || "admin",
        });
      }
      await tx.run(`
        UPDATE patients
        SET
          name = ?,
          phone = ?,
          email = ?,
          cpf = ?,
          birth_date = ?,
          stage = ?,
          estimated_value_cents = ?,
          source = ?,
          allergies = ?,
          medications = ?,
          blood_type = ?,
          chief_complaint = ?,
          tags_json = ?,
          stage_history_json = ?,
          notes = ?,
          updated_at = ?
        WHERE id = ? AND clinic_id = ?
      `, [body.name !== undefined ? nextName : fresco.name,
        phoneFinal,
        body.email !== undefined ? String(body.email).trim().toLowerCase().slice(0, 140) : fresco.email,
        body.cpf !== undefined ? String(body.cpf).replace(/\D/g, "").slice(0, 14) : fresco.cpf,
        body.birthDate !== undefined ? String(body.birthDate).trim().slice(0, 20) : fresco.birth_date,
        nextStage,
        body.estimatedValueCents !== undefined
          ? Math.max(0, Number(body.estimatedValueCents))
          : fresco.estimated_value_cents,
        body.source !== undefined ? String(body.source).trim().slice(0, 60) : fresco.source,
        body.allergies !== undefined ? String(body.allergies).trim().slice(0, 400) : fresco.allergies,
        body.medications !== undefined ? String(body.medications).trim().slice(0, 400) : fresco.medications,
        body.bloodType !== undefined ? String(body.bloodType).trim().slice(0, 10) : fresco.blood_type,
        body.chiefComplaint !== undefined
          ? String(body.chiefComplaint).trim().slice(0, 500)
          : fresco.chief_complaint,
        body.tags !== undefined ? nextTagsJson : fresco.tags_json,
        nextStageHistory,
        body.notes !== undefined ? String(body.notes).trim().slice(0, 2000) : fresco.notes,
        nowIso,
        current.id,
        clinic.id,]);
      // [upstream-pront] identificacao: so as colunas que vieram no corpo.
      const cols = Object.keys(ident.set);
      if (cols.length) {
        await tx.run(`UPDATE patients SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ? AND clinic_id = ?`, [...cols.map((c) => ident.set[c]), current.id, clinic.id]);
      }
      return null;
    });
    if (clash?.documento) return res.status(409).json(RESPOSTA_DOCUMENTO_REPETIDO(clash.documento));
    if (clash?.invalidStage) {
      return res.status(400).json({ error: "Etapa do funil invalida.", code: "INVALID_STAGE" });
    }
    if (clash?.invalidPayer) return res.status(404).json({ error: "Convênio ou prefeitura não encontrado (precisa de contrato ativo).", code: "INVALID_PAYER" }); // [upstream-sus]
    if (clash) {
      return res.status(409).json({
        error: `Este telefone ja pertence ao paciente ${clash.name}.`,
        code: "DUPLICATE_PHONE",
      });
    }

    const updated = await db.one("SELECT * FROM patients WHERE id = ?", [current.id]);
    return res.json({
      patient: {
        id: updated.id,
        clinicId: updated.clinic_id,
        name: updated.name,
        phone: updated.phone,
        email: updated.email,
        cpf: updated.cpf,
        birthDate: updated.birth_date,
        ...identificacaoDaLinha(updated), // [upstream-pront]
        stage: updated.stage,
        estimatedValueCents: updated.estimated_value_cents,
        source: updated.source,
        allergies: updated.allergies,
        medications: updated.medications,
        bloodType: updated.blood_type,
        chiefComplaint: updated.chief_complaint,
        tags: safeJsonParse(updated.tags_json, []),
        stageHistory: safeJsonParse(updated.stage_history_json, []),
        notes: updated.notes,
        contractId: updated.contract_id || null, // [upstream-sus]
        lastVisitAt: updated.last_visit_at || null,
        createdAt: updated.created_at,
        updatedAt: updated.updated_at,
      },
    });
  });

  /**
   * DELETE /api/admin/patients/:id
   */
  /**
   * DELETE /api/admin/patients/:id (só gestão)
   * LGPD + Lei 13.787/2018: prontuário se guarda por 20 anos. Se o paciente tem atendimento,
   * prontuário, exame, anexo ou problema registrado, a ficha é ARQUIVADA: some das listas e do
   * CRM, perde os dados de marketing, e o prontuário fica guardado. Se é só um contato (nunca foi
   * atendido), os dados são apagados de verdade. As duas coisas ficam no registro de auditoria.
   */
  router.delete("/patients/:id", async (req, res) => {
    const clinic = req.clinic;
    if (!req.clinicAccesses?.has("gestao")) {
      return res.status(403).json({ error: "Só a gestão remove paciente.", code: "FORBIDDEN" });
    }
    const current = await db.one("SELECT id, archived_at FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
    if (!current) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }
    const now = new Date().toISOString();
    // Contagem e escrita dependente (arquivar ou apagar) na mesma transacao (D20).
    const temProntuario = await db.tx(async (tx) => {
      // Sem try/catch: no Postgres um erro de SQL aborta a transação inteira. Todas as tabelas vêm da baseline.
      // Linha do paciente travada (D20): um registro clinico novo (FK) espera a decisao.
      await tx.one(`SELECT id FROM patients WHERE id = ? AND clinic_id = ?${forUpdate(tx)}`, [current.id, clinic.id]);
      const conta = async (sql) => Number((await tx.one(sql, [current.id])).n) || 0;
      const tem =
        (await conta("SELECT COUNT(*) AS n FROM clinical_notes WHERE patient_id = ?")) +
          (await conta("SELECT COUNT(*) AS n FROM exames WHERE patient_id = ?")) +
          (await conta("SELECT COUNT(*) AS n FROM anexos WHERE patient_id = ?")) +
          (await conta("SELECT COUNT(*) AS n FROM patient_problems WHERE patient_id = ?")) +
          (await conta("SELECT COUNT(*) AS n FROM appointments WHERE patient_id = ? AND (status IN ('completed', 'in_progress', 'waiting') OR checked_in_at IS NOT NULL)")) >
        0;
      if (tem) {
        await tx.run(`
        UPDATE patients SET archived_at = COALESCE(archived_at, ?), utm_source = '', utm_campaign = '', tags_json = '[]',
          estimated_value_cents = 0, stage_history_json = '[]', updated_at = ?
        WHERE id = ? AND clinic_id = ?
      `, [now, now, current.id, clinic.id]);
        return true;
      }
      await tx.run("UPDATE wa_contacts SET patient_id = NULL WHERE patient_id = ? AND clinic_id = ?", [current.id, clinic.id]);
      await tx.run("DELETE FROM patients WHERE id = ? AND clinic_id = ?", [current.id, clinic.id]);
      return false;
    });
    if (temProntuario) {
      await audit(db, req, "patient.archive", { userId: req.user.id, clinicId: clinic.id, status: 200, meta: { patientId: current.id } });
      return res.json({ ok: true, id: current.id, archived: true, message: "Paciente arquivado. O prontuário fica guardado por 20 anos, como manda a lei." });
    }
    await audit(db, req, "patient.delete", { userId: req.user.id, clinicId: clinic.id, status: 200, meta: { patientId: current.id } });
    return res.json({ ok: true, id: current.id, archived: false, message: "Dados do paciente apagados." });
  });

  /**
   * GET /api/admin/patients/:id/export (só gestão)
   * Direito de acesso e portabilidade (LGPD art. 18): tudo o que a clínica guarda do paciente, num arquivo.
   */
  router.get("/patients/:id/export", async (req, res) => {
    const clinic = req.clinic;
    if (!req.clinicAccesses?.has("gestao")) {
      return res.status(403).json({ error: "Só a gestão exporta os dados do paciente.", code: "FORBIDDEN" });
    }
    const patient = await db.one("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
    if (!patient) return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    const limpa = (row) => {
      const o = { ...row };
      for (const k of Object.keys(o)) if (/token|secret|hash/i.test(k)) delete o[k];
      return o;
    };
    const todos = async (sql, ...args) => {
      try {
        return (await db.all(sql, [...args])).map(limpa);
      } catch {
        return [];
      }
    };
    const contatos = await todos("SELECT * FROM wa_contacts WHERE patient_id = ? AND clinic_id = ?", patient.id, clinic.id);
    const dados = {
      geradoEm: new Date().toISOString(),
      clinica: { nome: clinic.name, slug: clinic.slug },
      aviso: "Cópia dos dados pessoais que a clínica guarda sobre você (LGPD, art. 18). Arquivos anexados (exames, imagens) são listados; peça a cópia deles à clínica.",
      paciente: limpa(patient),
      consultas: await todos("SELECT * FROM appointments WHERE patient_id = ? AND clinic_id = ? ORDER BY starts_at", patient.id, clinic.id),
      prontuario: await todos("SELECT * FROM clinical_notes WHERE patient_id = ? ORDER BY created_at", patient.id),
      problemas: await todos("SELECT * FROM patient_problems WHERE patient_id = ?", patient.id),
      exames: (await todos("SELECT * FROM exames WHERE patient_id = ? AND clinic_id = ?", patient.id, clinic.id)).map(({ file_path, ...resto }) => resto),
      anexos: (await todos("SELECT * FROM anexos WHERE patient_id = ?", patient.id)).map(({ file_path, ...resto }) => resto),
      // [upstream-pront] lista clinica estruturada, consentimentos e documentos emitidos (sem a chave do certificado).
      alergias_estruturadas: await todos("SELECT * FROM patient_allergies WHERE patient_id = ? AND clinic_id = ?", patient.id, clinic.id),
      medicamentos_estruturados: await todos("SELECT * FROM patient_medications WHERE patient_id = ? AND clinic_id = ?", patient.id, clinic.id),
      consentimentos: await todos("SELECT * FROM patient_consents WHERE patient_id = ? AND clinic_id = ? ORDER BY recorded_at DESC", patient.id, clinic.id),
      documentos: await todos("SELECT id, note_id, kind, verify_code, sha256, signer_name, signer_registry, icp_status, issued_at, signed_at FROM clinical_documents WHERE patient_id = ? AND clinic_id = ?", patient.id, clinic.id),
      propostas: await todos("SELECT * FROM proposals WHERE patient_id = ?", patient.id),
      pagamentos: await todos("SELECT * FROM transactions WHERE patient_id = ? AND clinic_id = ?", patient.id, clinic.id),
      whatsapp: [],
    };
    for (const c of contatos) {
      dados.whatsapp.push({
        contato: c,
        mensagens: await todos(`SELECT direction, author, body, created_at FROM wa_messages WHERE contact_id = ? AND clinic_id = ? ORDER BY created_at, seq`, c.id, clinic.id),
      });
    }
    await audit(db, req, "patient.export", { userId: req.user.id, clinicId: clinic.id, status: 200, meta: { patientId: patient.id } });
    const nome = String(patient.name || "paciente").normalize("NFD").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "paciente";
    res.setHeader("Content-Disposition", `attachment; filename="dados-${nome}.json"`);
    res.setHeader("Cache-Control", "no-store");
    return res.type("application/json").send(JSON.stringify(dados, null, 2));
  });

  /**
   * POST /api/admin/patients/:id/stage
   */
  router.post("/patients/:id/stage", async (req, res) => {
    const clinic = req.clinic;
    const stage = String(req.body?.stage || "").trim();
    const note = String(req.body?.note || "").trim().slice(0, 240);

    if (!STAGE_KEYS.has(stage)) {
      return res.status(400).json({
        error: `Etapa invalida. Use uma de: ${Array.from(STAGE_KEYS).join(", ")}.`,
        code: "INVALID_STAGE",
      });
    }

    const current = await db.one("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
    if (!current) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }

    const nowIso = new Date().toISOString();
    // Leitura do historico e UPDATE na mesma transacao (D20).
    const nextHistory = await db.tx(async (tx) => {
      const fresh = (await tx.one(`SELECT stage, stage_history_json FROM patients WHERE id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [current.id, clinic.id])) || current;
      const history = appendStageHistory(fresh.stage_history_json, {
        from: fresh.stage,
        stage,
        note: note || `Movido de ${fresh.stage} para ${stage}`,
        by: req.user?.name || "admin",
      });
      await tx.run(`
        UPDATE patients
        SET stage = ?, stage_history_json = ?, updated_at = ?
        WHERE id = ? AND clinic_id = ?
      `, [stage, history, nowIso, current.id, clinic.id]);
      return history;
    });

    void dispatchWebhookEvent(db, clinic.id, "patient.stage_changed", {
      patientId: current.id,
      patientName: current.name,
      fromStage: current.stage,
      toStage: stage,
      note,
    });

    return res.json({
      ok: true,
      patientId: current.id,
      previousStage: current.stage,
      stage,
      stageHistory: safeJsonParse(nextHistory, []),
      updatedAt: nowIso,
    });
  });

  /**
   * POST /api/admin/patients/:id/notes
   * Evolucao clinica SOAP, anamnese, receita A4 ou atestado com CID-10 e SIGTAP.
   */
  router.post("/patients/:id/notes", async (req, res) => {
    const clinic = req.clinic;
    const body = req.body || {};
    const patient = await db.one("SELECT id, name, address_json FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
    if (!patient) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }
    const foraDoEscopo = await negacaoDoEscopo(db, req, patient.id); // [upstream-seg]
    if (foraDoEscopo) return res.status(foraDoEscopo.status).json(foraDoEscopo.body);

    // [upstream-pront] Autoria (CFM): o profissional do registro e o da sessao, nunca um do corpo.
    const actorProfessionalId = req.professionalId || null;
    if (body.professionalId && String(body.professionalId).trim() !== (actorProfessionalId || "")) {
      return res.status(403).json({ error: "O profissional do registro deve ser o profissional vinculado à sua sessão.", code: "NOTE_AUTHOR_MISMATCH" });
    }

    const noteType = NOTE_TYPES.has(body.noteType) ? body.noteType : "evolution";
    const title = String(body.title || "").trim().slice(0, 180);
    const subjective = String(body.subjective || "").trim().slice(0, 4000);
    const objective = String(body.objective || "").trim().slice(0, 4000);
    const assessment = String(body.assessment || "").trim().slice(0, 4000);
    const plan = String(body.plan || "").trim().slice(0, 4000);
    const content = String(body.content || "").trim().slice(0, 8000);
    const cidCode = String(body.cidCode || "").trim().toUpperCase().slice(0, 16);
    const cidLabel = String(body.cidLabel || "").trim().slice(0, 200);
    const ciap2Code = sanitizeCiap2Code(body.ciap2Code);
    const ciap2Label = sanitizeCiap2Label(body.ciap2Label);
    const sigtapCode = String(body.sigtapCode || "").replace(/\D/g, "").slice(0, 16);
    const sigtapLabel = String(body.sigtapLabel || "").trim().slice(0, 240);
    const prescription = sanitizePrescriptionItems(body.prescription);
    const bodyMarks = sanitizeBodyMarks(body.bodyMarks);
    const specialtyKey = sanitizeSpecialtyKey(body.specialtyKey); // [upstream-esp]
    const specialtyData = sanitizeSpecialtyData(body.specialtyData); // [upstream-esp]
    const hasSpecialtyData = Object.keys(specialtyData).length > 0; // [upstream-esp]

    if (!title && !subjective && !objective && !assessment && !plan && !content && prescription.length === 0 && bodyMarks.length === 0 && !hasSpecialtyData) {
      return res.status(400).json({
        error: "Preencha ao menos um campo clinico (SOAP, conteudo ou prescricao).",
        code: "EMPTY_NOTE",
      });
    }
    // [upstream-pront] Rascunho (editavel) ou finalizada (imutavel; o legado 'signed' vale como finalizada).
    const noteStatus = body.status === "draft" ? "draft" : "finalized";
    let encounter;
    try {
      encounter = clinicalEncounter(body);
    } catch (err) {
      if (err instanceof ErroClinico) return res.status(err.status).json({ error: err.message, code: err.code });
      throw err;
    }

    const actorProfessional = actorProfessionalId
      ? await db.one("SELECT id, name, registry, cbo_code FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1", [actorProfessionalId, clinic.id])
      : null;
    const professionalId = actorProfessional?.id || null;
    const authorName = String(actorProfessional?.name || req.user?.name || "").trim().slice(0, 120);
    // [integracao] SIGTAP x CBO (sem base SUS ou sem CBO no cadastro, nao valida).
    const cboFailure = validateNoteSigtapCbo(sigtapCode, actorProfessional);
    if (cboFailure) return res.status(cboFailure.status).json(cboFailure.body);

    let appointmentId = null;
    if (body.appointmentId) {
      // A consulta precisa ser da clinica e deste paciente.
      const appt = await db.one("SELECT id FROM appointments WHERE id = ? AND clinic_id = ? AND patient_id = ? LIMIT 1", [String(body.appointmentId).trim(), clinic.id, patient.id]);
      if (!appt) return res.status(404).json({ error: "Agendamento não encontrado para este paciente.", code: "INVALID_NOTE_APPOINTMENT" });
      appointmentId = appt.id;
    }

    const noteId = makeId("note");
    const nowIso = new Date().toISOString();
    const finalTitle =
      title ||
      (noteType === "prescription"
        ? "Receituario Medico"
        : noteType === "certificate"
          ? "Atestado Clinico"
          : noteType === "exam_request"
            ? "Solicitacao de Exames"
            : "Evolucao Clinica");

    await db.run(`
      INSERT INTO clinical_notes (
        id, clinic_id, patient_id, appointment_id, professional_id,
        author_name, note_type, title, subjective, objective,
        assessment, plan, content, cid_code, cid_label,
        sigtap_code, sigtap_label, prescription_json, body_marks_json, created_at,
        ciap2_code, ciap2_label, status, finalized_at, finalized_by_user_id,
        encounter_at, encounter_modality, telemedicine_acknowledged_at,
        specialty_key, specialty_data_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [noteId,
      clinic.id,
      patient.id,
      appointmentId,
      professionalId,
      authorName,
      noteType,
      finalTitle,
      subjective,
      objective,
      assessment,
      plan,
      content,
      cidCode,
      cidLabel,
      sigtapCode,
      sigtapLabel,
      JSON.stringify(prescription),
      JSON.stringify(bodyMarks),
      nowIso,
      ciap2Code,
      ciap2Label,
      noteStatus,
      noteStatus === "finalized" ? nowIso : null,
      noteStatus === "finalized" ? req.user?.id || null : null,
      encounter.at,
      encounter.modality,
      encounter.acknowledgedAt,
      specialtyKey, // [upstream-esp]
      JSON.stringify(specialtyData),]);

    await db.run("UPDATE patients SET updated_at = ? WHERE id = ? AND clinic_id = ?", [nowIso, patient.id, clinic.id]);
    try {
      await touchProblemFromNote(db, { clinicId: clinic.id, patientId: patient.id, cidCode, cidLabel, by: authorName, at: nowIso });
    } catch {
      /* lista de problemas e um extra: nao derruba a evolucao */
    }
    // [upstream-pront] trilha de alerta CDS ignorado e de receita controlada.
    const regulatory = await auditarPrescricao(db, req, {
      noteId,
      patientId: patient.id,
      prescription,
      patientAddress: String(body.patientAddress || "").trim() || formatAddressOneLine(safeJsonParse(patient.address_json, {})),
      signerRegistry: actorProfessional?.registry || "",
    });

    const created = await db.one(`
        SELECT n.*, pr.name AS professional_name, pr.role AS professional_role, pr.registry AS professional_registry
        FROM clinical_notes n
        LEFT JOIN professionals pr ON pr.id = n.professional_id
        WHERE n.id = ?
      `, [noteId]);

    return res.status(201).json({ note: formatClinicalNote(created), regulatory });
  });

  /**
   * PATCH /api/admin/patients/:id/notes/:noteId
   * [upstream-pront] So rascunho e editavel; finalizada e imutavel (registre um adendo).
   */
  router.patch("/patients/:id/notes/:noteId", async (req, res) => {
    const clinic = req.clinic;
    const body = req.body || {};
    // [upstream-seg] carteira do profissional (so quando a evolucao existe nesta clinica: senao, 404 abaixo).
    const existe = await db.one("SELECT patient_id FROM clinical_notes WHERE id = ? AND patient_id = ? AND clinic_id = ? LIMIT 1", [req.params.noteId, req.params.id, clinic.id]);
    const foraDoEscopo = existe ? await negacaoDoEscopo(db, req, existe.patient_id) : null;
    if (foraDoEscopo) return res.status(foraDoEscopo.status).json(foraDoEscopo.body);
    const out = await db.tx(async (tx) => {
      // Releitura travada (D20): duas edicoes (ou edicao e finalizacao) nao se atropelam.
      const current = await tx.one(`SELECT * FROM clinical_notes WHERE id = ? AND patient_id = ? AND clinic_id = ? LIMIT 1${forNoKeyUpdate(tx)}`, [req.params.noteId, req.params.id, clinic.id]);
      if (!current) return { status: 404, body: { error: "Registro clinico nao encontrado.", code: "NOT_FOUND" } };
      if (!evolucaoEditavel(current)) {
        return { status: 409, body: { error: "Registro clínico finalizado é imutável. Registre um adendo ou retificação.", code: "NOTE_SIGNED_IMMUTABLE" } };
      }
      if (current.professional_id && current.professional_id !== (req.professionalId || "")) {
        return { status: 403, body: { error: "Só o autor edita o rascunho.", code: "NOTE_AUTHOR_MISMATCH" } };
      }
      let encounter;
      try {
        encounter = clinicalEncounter(body, current);
      } catch (err) {
        if (err instanceof ErroClinico) return { status: err.status, body: { error: err.message, code: err.code } };
        throw err;
      }
      // [integracao] SIGTAP x CBO do autor do rascunho (sem base SUS ou sem CBO, nao valida).
      if (body.sigtapCode !== undefined && current.professional_id) {
        const autor = await tx.one("SELECT id, cbo_code FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1", [current.professional_id, clinic.id]);
        const cboFailure = validateNoteSigtapCbo(String(body.sigtapCode).replace(/\D/g, "").slice(0, 16), autor);
        if (cboFailure) return cboFailure;
      }
      const nextPrescriptionJson =
        body.prescription !== undefined
          ? JSON.stringify(sanitizePrescriptionItems(body.prescription))
          : current.prescription_json;
      const finalizar = body.status !== "draft";
      const nowIso = new Date().toISOString();

      await tx.run(`
        UPDATE clinical_notes
        SET
          note_type = ?,
          title = ?,
          subjective = ?,
          objective = ?,
          assessment = ?,
          plan = ?,
          content = ?,
          cid_code = ?,
          cid_label = ?,
          sigtap_code = ?,
          sigtap_label = ?,
          prescription_json = ?,
          body_marks_json = ?,
          ciap2_code = ?,
          ciap2_label = ?,
          status = ?,
          finalized_at = ?,
          finalized_by_user_id = ?,
          encounter_at = ?,
          encounter_modality = ?,
          telemedicine_acknowledged_at = ?,
          specialty_key = ?,
          specialty_data_json = ?
        WHERE id = ? AND clinic_id = ?
      `, [NOTE_TYPES.has(body.noteType) ? body.noteType : current.note_type,
        body.title !== undefined ? String(body.title).trim().slice(0, 180) : current.title,
        body.subjective !== undefined ? String(body.subjective).trim().slice(0, 4000) : current.subjective,
        body.objective !== undefined ? String(body.objective).trim().slice(0, 4000) : current.objective,
        body.assessment !== undefined ? String(body.assessment).trim().slice(0, 4000) : current.assessment,
        body.plan !== undefined ? String(body.plan).trim().slice(0, 4000) : current.plan,
        body.content !== undefined ? String(body.content).trim().slice(0, 8000) : current.content,
        body.cidCode !== undefined ? String(body.cidCode).trim().toUpperCase().slice(0, 16) : current.cid_code,
        body.cidLabel !== undefined ? String(body.cidLabel).trim().slice(0, 200) : current.cid_label,
        body.sigtapCode !== undefined ? String(body.sigtapCode).replace(/\D/g, "").slice(0, 16) : current.sigtap_code,
        body.sigtapLabel !== undefined ? String(body.sigtapLabel).trim().slice(0, 240) : current.sigtap_label,
        nextPrescriptionJson,
        body.bodyMarks !== undefined ? JSON.stringify(sanitizeBodyMarks(body.bodyMarks)) : current.body_marks_json,
        body.ciap2Code !== undefined ? sanitizeCiap2Code(body.ciap2Code) : current.ciap2_code || "",
        body.ciap2Label !== undefined ? sanitizeCiap2Label(body.ciap2Label) : current.ciap2_label || "",
        finalizar ? "finalized" : "draft",
        finalizar ? nowIso : null,
        finalizar ? req.user?.id || null : null,
        encounter.at,
        encounter.modality,
        encounter.acknowledgedAt,
        // [upstream-esp] ficha da especialidade: troca o que veio, preserva o resto
        body.specialtyKey !== undefined ? sanitizeSpecialtyKey(body.specialtyKey) : current.specialty_key || "geral",
        body.specialtyData !== undefined ? JSON.stringify(sanitizeSpecialtyData(body.specialtyData)) : current.specialty_data_json || "{}",
        current.id,
        clinic.id,]);
      return { status: 200, id: current.id, finalizar, prescription: safeJsonParse(nextPrescriptionJson, []), patientId: current.patient_id };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);

    const updated = await db.one(`
        SELECT n.*, pr.name AS professional_name, pr.role AS professional_role, pr.registry AS professional_registry
        FROM clinical_notes n
        LEFT JOIN professionals pr ON pr.id = n.professional_id
        WHERE n.id = ?
      `, [out.id]);
    const regulatory = out.finalizar
      ? await auditarPrescricao(db, req, { noteId: out.id, patientId: out.patientId, prescription: out.prescription, signerRegistry: updated?.professional_registry || "" })
      : null;

    return res.json({ note: formatClinicalNote(updated), regulatory });
  });

  /**
   * DELETE /api/admin/patients/:id/notes/:noteId
   * [upstream-pront] So rascunho sai; finalizada fica no prontuario (registre um adendo).
   */
  router.delete("/patients/:id/notes/:noteId", async (req, res) => {
    const clinic = req.clinic;
    const out = await db.tx(async (tx) => {
      const current = await tx.one(`SELECT id, status, professional_id FROM clinical_notes WHERE id = ? AND patient_id = ? AND clinic_id = ? LIMIT 1${forUpdate(tx)}`, [req.params.noteId, req.params.id, clinic.id]);
      if (!current) return { status: 404, body: { error: "Registro clinico nao encontrado.", code: "NOT_FOUND" } };
      if (!evolucaoEditavel(current)) {
        return { status: 409, body: { error: "Registro clínico finalizado não pode ser apagado. Registre um adendo.", code: "NOTE_SIGNED_IMMUTABLE" } };
      }
      if (current.professional_id && current.professional_id !== (req.professionalId || "")) {
        return { status: 403, body: { error: "Só o autor apaga o rascunho.", code: "NOTE_AUTHOR_MISMATCH" } };
      }
      await tx.run("DELETE FROM clinical_notes WHERE id = ? AND clinic_id = ?", [current.id, clinic.id]);
      return { status: 200, body: { ok: true, id: current.id } };
    });
    return res.status(out.status).json(out.body);
  });

  /**
   * GET /api/admin/proposals
   */
  router.get("/proposals", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const statusFilter = String(req.query.status || "").trim();
    const patientId = String(req.query.patientId || "").trim();

    const conditions = ["pr.clinic_id = ?"];
    const params = [clinic.id];
    if (statusFilter && statusFilter !== "all") {
      conditions.push("pr.status = ?");
      params.push(statusFilter);
    }
    if (patientId) {
      conditions.push("pr.patient_id = ?");
      params.push(patientId);
    }

    const rows = await db.all(`
        SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone, prof.name AS professional_name
        FROM proposals pr
        JOIN patients p ON p.id = pr.patient_id
        LEFT JOIN professionals prof ON prof.id = pr.professional_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY pr.created_at DESC
      `, [...params]);

    return res.json({
      proposals: rows.map((r) => formatProposal(r, baseOrigin)),
    });
  });

  /**
   * POST /api/admin/patients/:id/proposals
   */
  router.post("/patients/:id/proposals", async (req, res, next) => {
    try {
      const clinic = req.clinic;
      const baseOrigin = await getBaseOrigin(db, req);
      const body = req.body || {};

      const patient = await db.one("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
      if (!patient) {
        return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
      }

      const title = String(body.title || "").trim();
      if (title.length < 3) {
        return res.status(400).json({
          error: "Informe o titulo da proposta de tratamento.",
          code: "INVALID_TITLE",
        });
      }

      const rawItems = Array.isArray(body.items) ? body.items : [];
      const items = rawItems
        .map((it) => ({
          name: String(it?.name || "").trim().slice(0, 160),
          description: String(it?.description || "").trim().slice(0, 300),
          qty: Math.max(1, Number(it?.qty || 1)),
          unit_cents: Math.max(0, Number(it?.unitCents ?? it?.unit_cents ?? 0)),
        }))
        .filter((it) => it.name.length > 0);

      const itemsSumCents = items.reduce((acc, it) => acc + it.qty * it.unit_cents, 0);
      const totalCents = Math.max(0, Number(body.totalCents ?? itemsSumCents));
      const discountCents = Math.min(totalCents, Math.max(0, Number(body.discountCents ?? 0)));
      const finalCents = Math.max(0, totalCents - discountCents);

      if (finalCents <= 0) {
        return res.status(400).json({
          error: "A proposta precisa ter valor final maior que R$ 0,00.",
          code: "INVALID_AMOUNT",
        });
      }

      const depositCents =
        body.depositCents !== undefined
          ? Math.min(finalCents, Math.max(0, Number(body.depositCents)))
          : clinic.deposit_required
            ? Math.round(finalCents * 0.2)
            : 0;

      let professionalId = null;
      if (body.professionalId) {
        const prof = await db.one("SELECT id FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1", [String(body.professionalId).trim(), clinic.id]);
        if (prof) professionalId = prof.id;
      }

      const status = PROPOSAL_STATUSES.has(body.status) ? body.status : "sent";
      const validDays = Math.min(90, Math.max(1, Number(body.validDays || 10)));
      const validUntil = body.validUntil
        ? String(body.validUntil).trim().slice(0, 10)
        : addDaysToDateStr(getSaoPauloTodayDateStr(), validDays);

      const proposalId = makeId("prop");
      const token = `prop_${makeToken(10)}`;
      const nowIso = new Date().toISOString();

      let pixTxid = "";
      let pixPayload = "";
      let pixQrDataUrl = null;
      if (depositCents > 0 && clinic.pix_key && clinic.pix_key.trim()) {
        const pix = await generatePixQr({
          key: clinic.pix_key,
          keyType: clinic.pix_key_type,
          merchantName: clinic.pix_merchant_name || clinic.name,
          merchantCity: clinic.pix_merchant_city || clinic.city || "Sao Paulo",
          amountCents: depositCents,
          description: `Sinal ${title}`.slice(0, 45),
        });
        pixTxid = pix.txid;
        pixPayload = pix.payload;
        pixQrDataUrl = pix.qrDataUrl;
      }

      // Proposta, valor estimado e etapa do paciente juntos (D20).
      await db.tx(async (tx) => {
        await tx.run(`
          INSERT INTO proposals (
            id, clinic_id, patient_id, professional_id, token, title, summary,
            items_json, total_cents, discount_cents, final_cents, deposit_cents,
            installments_label, guarantee_text, status, pix_txid, pix_payload,
            valid_until, sent_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [proposalId,
          clinic.id,
          patient.id,
          professionalId,
          token,
          title.slice(0, 180),
          String(body.summary || "").trim().slice(0, 1000),
          JSON.stringify(items),
          totalCents,
          discountCents,
          finalCents,
          depositCents,
          String(body.installmentsLabel || "Ate 6x sem juros ou 10% a vista no Pix").trim().slice(0, 180),
          String(body.guaranteeText || "Acompanhamento de retorno incluso por 90 dias.").trim().slice(0, 400),
          status,
          pixTxid,
          pixPayload,
          validUntil,
          status === "sent" ? nowIso : null,
          nowIso,
          nowIso,]);

        // Maior valor estimado decidido no proprio UPDATE (D20): sem ler-e-gravar com valor velho.
        await tx.run(
          "UPDATE patients SET estimated_value_cents = CASE WHEN COALESCE(estimated_value_cents, 0) >= ? THEN estimated_value_cents ELSE ? END, updated_at = ? WHERE id = ?",
          [finalCents, finalCents, nowIso, patient.id],
        );
        await promotePatientStage(
          tx,
          patient.id,
          "avaliado",
          `Proposta criada: ${title} (${formatMoneyBr(finalCents)})`,
          req.user?.name || "admin",
        );
      });

      const createdRow = await db.one(`
          SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone, prof.name AS professional_name
          FROM proposals pr
          JOIN patients p ON p.id = pr.patient_id
          LEFT JOIN professionals prof ON prof.id = pr.professional_id
          WHERE pr.id = ?
        `, [proposalId]);

      const formatted = formatProposal(createdRow, baseOrigin);

      void dispatchWebhookEvent(db, clinic.id, "proposal.created", {
        proposalId: formatted.id,
        patientId: patient.id,
        patientName: patient.name,
        title: formatted.title,
        finalCents: formatted.finalCents,
        publicUrl: formatted.publicUrl,
      });

      return res.status(201).json({
        proposal: formatted,
        pix: pixPayload ? { txid: pixTxid, payload: pixPayload, qrDataUrl: pixQrDataUrl } : null,
      });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * PATCH /api/admin/proposals/:id
   */
  router.patch("/proposals/:id", async (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = await getBaseOrigin(db, req);
    const body = req.body || {};

    const current = await db.one("SELECT * FROM proposals WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, clinic.id]);
    if (!current) {
      return res.status(404).json({ error: "Proposta nao encontrada.", code: "NOT_FOUND" });
    }

    if (body.status !== undefined && !PROPOSAL_STATUSES.has(body.status)) {
      return res.status(400).json({ error: "Status de proposta invalido.", code: "INVALID_STATUS" });
    }

    const nowIso = new Date().toISOString();

    // Estado relido dentro da tx: so quem muda de fato para "accepted" dispara o webhook.
    const aceitoAgora = await db.tx(async (tx) => {
      // Campos que o corpo nao definiu vem da leitura dentro da tx (aceite publico concorrente).
      const fresh = (await tx.one(`SELECT * FROM proposals WHERE id = ?${forNoKeyUpdate(tx)}`, [current.id])) || current;
      const nextStatus = body.status !== undefined ? body.status : fresh.status;
      const sentAt = nextStatus === "sent" && !fresh.sent_at ? nowIso : fresh.sent_at;
      const acceptedAt = nextStatus === "accepted" && !fresh.accepted_at ? nowIso : fresh.accepted_at;
      const virouAceita = nextStatus === "accepted" && fresh.status !== "accepted";
      await tx.run(`
        UPDATE proposals
        SET
          title = ?,
          summary = ?,
          status = ?,
          sent_at = ?,
          accepted_at = ?,
          valid_until = ?,
          updated_at = ?
        WHERE id = ?
      `, [body.title !== undefined ? String(body.title).trim().slice(0, 180) : fresh.title,
        body.summary !== undefined ? String(body.summary).trim().slice(0, 1000) : fresh.summary,
        nextStatus,
        sentAt,
        acceptedAt,
        body.validUntil !== undefined ? String(body.validUntil).trim().slice(0, 10) : fresh.valid_until,
        nowIso,
        current.id,]);

      if (virouAceita) {
        await promotePatientStage(
          tx,
          current.patient_id,
          "em_tratamento",
          `Proposta aceita: ${current.title}`,
          req.user?.name || "admin",
        );

        const existingTx = await tx.one("SELECT id FROM transactions WHERE proposal_id = ? AND clinic_id = ? LIMIT 1", [current.id, clinic.id]);
        if (!existingTx) {
          await tx.run(`
            INSERT INTO transactions (
              id, clinic_id, patient_id, proposal_id, professional_id,
              type, category, description, amount_cents, method, status,
              pix_txid, pix_payload, due_date, created_at
            ) VALUES (?, ?, ?, ?, ?, 'income', 'plano', ?, ?, 'pix', 'pending', ?, ?, ?, ?)
          `, [makeId("tx"),
            clinic.id,
            current.patient_id,
            current.id,
            current.professional_id,
            `Plano · ${current.title}`,
            current.deposit_cents > 0 ? current.deposit_cents : current.final_cents,
            current.pix_txid || "",
            current.pix_payload || "",
            getSaoPauloTodayDateStr(),
            nowIso,]);
        }
      }
      return virouAceita;
    });

    if (aceitoAgora) {
      void dispatchWebhookEvent(db, clinic.id, "proposal.accepted", {
        proposalId: current.id,
        patientId: current.patient_id,
        finalCents: current.final_cents,
      });
    }

    const updated = await db.one(`
        SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone, prof.name AS professional_name
        FROM proposals pr
        JOIN patients p ON p.id = pr.patient_id
        LEFT JOIN professionals prof ON prof.id = pr.professional_id
        WHERE pr.id = ?
      `, [current.id]);

    return res.json({ proposal: formatProposal(updated, baseOrigin) });
  });

  return router;
}
