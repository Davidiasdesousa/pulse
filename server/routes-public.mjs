import crypto from "node:crypto";
import { publicOriginFor } from "./origens.mjs";
import { ehRaizDaPlataforma, sitePlataforma } from "./site-plataforma.mjs";
import { tvChaveDe } from "./fila.mjs";
import express from "express";
import {
  makeId,
  makeToken,
  normalizePhoneDigits,
  safeJsonParse,
} from "./db.mjs";
import { generateAppointmentIcs } from "./ics.mjs";
import { generatePixQr } from "./pix.mjs";
import { dispatchWebhookEvent } from "./webhooks.mjs";
import { CODIGO_VALIDO, TERMO_VERSAO, formatVerificacaoPublica } from "./prontuario.mjs"; // [upstream-pront]
import { forNoKeyUpdate, lockResource, lockResources } from "./data/locks.mjs";
import { createLimitePublico } from "./limite-publico.mjs";
import { promotePatientStage } from "./funil.mjs";

const TZ_OFFSET = "-03:00";
const SAO_PAULO_OFFSET_MS = -3 * 60 * 60 * 1000;

export function getSaoPauloTodayDateStr(now = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(now);
}

export function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

export function getDayOfWeekFromDateStr(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay();
}

export function toSaoPauloIso(dateInput) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return null;
  const shifted = new Date(date.getTime() + SAO_PAULO_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:00${TZ_OFFSET}`
  );
}

function parseTimeToMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== "string") return null;
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

function minutesToTimeStr(totalMinutes) {
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function makeIsoFromDateAndMinutes(dateStr, totalMinutes) {
  return `${dateStr}T${minutesToTimeStr(totalMinutes)}:00${TZ_OFFSET}`;
}

function intervalsOverlap(startA, endA, startB, endB) {
  return startA < endB && startB < endA;
}

function formatLgpdName(fullName) {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Paciente";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[1][0].toUpperCase()}.`;
}

function buildWhatsAppLink(phoneDigits, message) {
  const digits = normalizePhoneDigits(phoneDigits);
  if (!digits) return "";
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

function formatClinicPublic(clinic) {
  return {
    id: clinic.id,
    slug: clinic.slug,
    name: clinic.name,
    specialty: clinic.specialty,
    tagline: clinic.tagline,
    heroHeadline: clinic.hero_headline,
    heroSubheadline: clinic.hero_subheadline,
    palette: clinic.palette,
    primaryColor: clinic.primary_color,
    phone: clinic.phone,
    whatsapp: clinic.whatsapp,
    email: clinic.email,
    address: clinic.address,
    city: clinic.city,
    state: clinic.state,
    mapsUrl: clinic.maps_url,
    googleRating: clinic.google_rating,
    googleReviewsCount: clinic.google_reviews_count,
    depositPolicy: clinic.deposit_policy,
    depositRequired: Boolean(clinic.deposit_required),
    payAtClinic: clinic.pay_at_clinic == null ? true : Boolean(clinic.pay_at_clinic),
    avgTicketCents: clinic.avg_ticket_cents,
    openingHours: safeJsonParse(clinic.opening_hours_json, {}),
    openingHoursLabel: clinic.opening_hours_label,
    heroImage: clinic.hero_image,
    logoUrl: clinic.logo_url || "",
    gallery: safeJsonParse(clinic.gallery_json, []),
    testimonials: safeJsonParse(clinic.testimonials_json, []),
    faqs: safeJsonParse(clinic.faqs_json, []),
    tvNotice: clinic.tv_notice,
    pixConfigured: Boolean(clinic.pix_key && clinic.pix_key.trim()),
    isDemo: Boolean(clinic.is_demo),
  };
}

function formatProfessionalPublic(prof) {
  return {
    id: prof.id,
    clinicId: prof.clinic_id,
    name: prof.name,
    role: prof.role,
    registry: prof.registry,
    bio: prof.bio,
    avatarUrl: prof.avatar_url,
    roomName: prof.room_name,
    slotIntervalMin: prof.slot_interval_min,
    schedule: safeJsonParse(prof.schedule_json, {}),
  };
}

function formatServicePublic(srv) {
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
    sortOrder: srv.sort_order,
  };
}

/**
 * Clinica de uma rota publica. Com `req` (M8-T5): no host de uma clinica (`<slug>.<raiz>` ou
 * dominio proprio) so a propria clinica responde (sem slug = ela; slug de outra = null, 404); com
 * a raiz configurada, fora do host da clinica nao ha "clinica padrao". Sem a raiz, como sempre.
 */
export async function findClinicBySlugOrDefault(db, slug, req = null) {
  const daRota = slug && slug !== "default" ? String(slug) : "";
  const doHost = req?.hostInfo?.clinic;
  if (doHost) {
    if (daRota && daRota !== doHost.slug && daRota !== doHost.id) return null;
    return await db.one("SELECT * FROM clinics WHERE id = ? LIMIT 1", [doHost.id]);
  }
  if (daRota) {
    return await db.one("SELECT * FROM clinics WHERE slug = ? OR id = ? LIMIT 1", [daRota, daRota]);
  }
  // Sem "clinica padrao" com a raiz (M8) nem no SaaS: a padrao seria a clinica mais antiga, ou
  // seja, o site do primeiro cliente servido como se fosse da plataforma (deploy no InstaCloud,
  // sem dominio proprio). No SaaS o site de cada clinica so abre pelo slug ou pelo host dela.
  if (req?.hostCfg || process.env.PULSO_SAAS === "1") return null;
  return await db.one("SELECT * FROM clinics ORDER BY is_demo DESC, created_at ASC LIMIT 1");
}

function getDayRule(professional, clinic, dateStr) {
  const dow = String(getDayOfWeekFromDateStr(dateStr));
  const profSchedule = safeJsonParse(professional.schedule_json, null);
  const clinicHours = safeJsonParse(clinic.opening_hours_json, {});
  const source =
    profSchedule && typeof profSchedule === "object" && Object.keys(profSchedule).length > 0
      ? profSchedule
      : clinicHours;
  const rule = source[dow] || source[Number(dow)];
  if (!rule || !rule.enabled) return null;

  const startMin = parseTimeToMinutes(rule.start);
  const endMin = parseTimeToMinutes(rule.end);
  if (startMin == null || endMin == null || endMin <= startMin) return null;

  const lunchStartMin = parseTimeToMinutes(rule.lunchStart);
  const lunchEndMin = parseTimeToMinutes(rule.lunchEnd);
  const hasLunch = lunchStartMin != null && lunchEndMin != null && lunchEndMin > lunchStartMin;

  return { startMin, endMin, lunchStartMin, lunchEndMin, hasLunch };
}

/**
 * Verifica se um profissional esta livre para o intervalo [startsAt, endsAt),
 * respeitando expediente, almoco e agendamentos/bloqueios existentes.
 */
export async function isProfessionalSlotFree(
  db,
  clinic,
  professional,
  startsAtIso,
  durationMin,
  { excludeAppointmentId = null, allowPast = false, now = new Date() } = {},
) {
  const normalizedStart = toSaoPauloIso(startsAtIso);
  if (!normalizedStart) return { ok: false, reason: "Horario invalido." };

  const startDate = new Date(normalizedStart);
  const endDate = new Date(startDate.getTime() + durationMin * 60_000);
  const normalizedEnd = toSaoPauloIso(endDate);

  if (!allowPast && startDate.getTime() < now.getTime() + 10 * 60_000) {
    return { ok: false, reason: "Este horario ja passou ou esta muito proximo." };
  }

  const dateStr = normalizedStart.slice(0, 10);
  const endDateStr = normalizedEnd.slice(0, 10);
  if (dateStr !== endDateStr) {
    return { ok: false, reason: "Horario ultrapassa o fim do expediente." };
  }

  const rule = getDayRule(professional, clinic, dateStr);
  if (!rule) {
    return { ok: false, reason: "Profissional nao atende neste dia." };
  }

  const slotStartMin = parseTimeToMinutes(normalizedStart.slice(11, 16));
  const slotEndMin = slotStartMin + durationMin;

  if (slotStartMin < rule.startMin || slotEndMin > rule.endMin) {
    return { ok: false, reason: "Horario fora do expediente de atendimento." };
  }
  if (rule.hasLunch && intervalsOverlap(slotStartMin, slotEndMin, rule.lunchStartMin, rule.lunchEndMin)) {
    return { ok: false, reason: "Horario coincide com o intervalo de almoco." };
  }

  const dayStartIso = `${dateStr}T00:00:00${TZ_OFFSET}`;
  const dayEndIso = `${dateStr}T23:59:59${TZ_OFFSET}`;
  const existing = await db.all(`
      SELECT id, starts_at, ends_at, status, kind
      FROM appointments
      WHERE professional_id = ?
        AND starts_at >= ?
        AND starts_at <= ?
        AND status NOT IN ('cancelled', 'no_show')
    `, [professional.id, dayStartIso, dayEndIso]);

  const startMs = startDate.getTime();
  const endMs = endDate.getTime();

  for (const apt of existing) {
    if (excludeAppointmentId && apt.id === excludeAppointmentId) continue;
    const aptStart = new Date(apt.starts_at).getTime();
    const aptEnd = new Date(apt.ends_at).getTime();
    if (intervalsOverlap(startMs, endMs, aptStart, aptEnd)) {
      return { ok: false, reason: "Horario acabou de ser preenchido por outro agendamento." };
    }
  }

  return {
    ok: true,
    startsAt: normalizedStart,
    endsAt: normalizedEnd,
  };
}

/**
 * Calcula todos os slots livres reais (sem conflito) para 1 ou mais dias.
 */
export async function computeAvailableSlots(
  db,
  clinic,
  {
    date = getSaoPauloTodayDateStr(),
    days = 1,
    durationMin = 45,
    professionalId = null,
    now = new Date(),
  } = {},
) {
  const safeDays = Math.min(14, Math.max(1, Number(days) || 1));
  const safeDuration = Math.min(240, Math.max(15, Number(durationMin) || 45));

  const professionals = professionalId
    ? await db.all("SELECT * FROM professionals WHERE clinic_id = ? AND id = ? AND active = 1", [clinic.id, professionalId])
    : await db.all("SELECT * FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY created_at ASC", [clinic.id]);

  if (professionals.length === 0) {
    return { days: [], slots: [], availableCount: 0, firstAvailable: null };
  }

  const rangeStartDate = date;
  const rangeEndDate = addDaysToDateStr(date, safeDays - 1);
  const rangeStartIso = `${rangeStartDate}T00:00:00${TZ_OFFSET}`;
  const rangeEndIso = `${rangeEndDate}T23:59:59${TZ_OFFSET}`;

  const existingAll = await db.all(`
      SELECT id, professional_id, starts_at, ends_at, status, kind
      FROM appointments
      WHERE clinic_id = ?
        AND starts_at >= ?
        AND starts_at <= ?
        AND status NOT IN ('cancelled', 'no_show')
    `, [clinic.id, rangeStartIso, rangeEndIso]);

  const busyByProf = new Map();
  for (const apt of existingAll) {
    if (!busyByProf.has(apt.professional_id)) {
      busyByProf.set(apt.professional_id, []);
    }
    busyByProf.get(apt.professional_id).push({
      startMs: new Date(apt.starts_at).getTime(),
      endMs: new Date(apt.ends_at).getTime(),
    });
  }

  const minAllowedMs = now.getTime() + 15 * 60_000;
  const dayResults = [];
  const flatSlots = [];

  for (let offset = 0; offset < safeDays; offset += 1) {
    const dayDate = addDaysToDateStr(date, offset);
    const slotMap = new Map();

    for (const prof of professionals) {
      const rule = getDayRule(prof, clinic, dayDate);
      if (!rule) continue;

      const step = Math.max(15, Number(prof.slot_interval_min) || 30);
      const profBusy = busyByProf.get(prof.id) || [];

      for (let m = rule.startMin; m + safeDuration <= rule.endMin; m += step) {
        const endM = m + safeDuration;
        if (rule.hasLunch && intervalsOverlap(m, endM, rule.lunchStartMin, rule.lunchEndMin)) {
          continue;
        }

        const startsAt = makeIsoFromDateAndMinutes(dayDate, m);
        const endsAt = makeIsoFromDateAndMinutes(dayDate, endM);
        const startMs = new Date(startsAt).getTime();
        const endMs = new Date(endsAt).getTime();

        if (startMs < minAllowedMs) continue;

        const hasConflict = profBusy.some((b) => intervalsOverlap(startMs, endMs, b.startMs, b.endMs));
        if (hasConflict) continue;

        const timeLabel = minutesToTimeStr(m);
        if (!slotMap.has(startsAt)) {
          slotMap.set(startsAt, {
            date: dayDate,
            time: timeLabel,
            startsAt,
            endsAt,
            available: true,
            professionalIds: [],
            professionals: [],
          });
        }
        const entry = slotMap.get(startsAt);
        entry.professionalIds.push(prof.id);
        entry.professionals.push({
          id: prof.id,
          name: prof.name,
          role: prof.role,
          roomName: prof.room_name,
        });
      }
    }

    const slotsForDay = Array.from(slotMap.values()).sort((a, b) =>
      a.startsAt.localeCompare(b.startsAt),
    );
    dayResults.push({
      date: dayDate,
      dayOfWeek: getDayOfWeekFromDateStr(dayDate),
      availableCount: slotsForDay.length,
      slots: slotsForDay,
    });
    flatSlots.push(...slotsForDay);
  }

  return {
    days: dayResults,
    slots: flatSlots,
    availableCount: flatSlots.length,
    firstAvailable: flatSlots[0] || null,
  };
}


async function buildPixDetailsForClinic(clinic, amountCents, txid, description) {
  if (!amountCents || amountCents <= 0 || !clinic.pix_key) {
    return null;
  }
  return generatePixQr({
    key: clinic.pix_key,
    keyType: clinic.pix_key_type || "aleatoria",
    merchantName: clinic.pix_merchant_name || clinic.name,
    merchantCity: clinic.pix_merchant_city || clinic.city || "SAO PAULO",
    amountCents,
    txid,
    description,
  });
}

/**
 * Rotas por token do paciente no host de uma clinica (M10-T1): so os tokens dela. No host de outra
 * clinica o token responde igual a um que nao existe (404). No app (links antigos) vale qualquer um.
 * @returns {{sql: string, params: string[]}}
 */
function soDaClinicaDoHost(req, coluna) {
  const doHost = req?.hostInfo?.clinic;
  return doHost ? { sql: ` AND ${coluna} = ?`, params: [doHost.id] } : { sql: "", params: [] };
}

/**
 * Revisao M11 (publico I-1): primeiro nome para os links publicos (confirmacao, triagem). O da
 * consulta marcada pelo site e o que a pessoa digitou no agendamento (com o telefone de outra
 * pessoa, o link nao responde de quem e a ficha); o da ficha so vale para consulta marcada pela
 * clinica, cujo link a propria clinica manda.
 */
function primeiroNomeDoAgendamento(row) {
  const digitado = String(safeJsonParse(row.booking_json || "{}", {})?.name || "").trim();
  const nome = digitado || String(row.patient_name || "").trim();
  return nome.split(/\s+/)[0] || "Paciente";
}

async function loadAppointmentByToken(db, token, tokenColumn = "confirm_token", req = null) {
  const column = tokenColumn === "triage_token" ? "a.triage_token" : "a.confirm_token";
  const host = soDaClinicaDoHost(req, "a.clinic_id");
  return await db.one(`
      SELECT
        a.*,
        c.slug AS clinic_slug, c.name AS clinic_name, c.specialty AS clinic_specialty,
        c.phone AS clinic_phone, c.whatsapp AS clinic_whatsapp, c.email AS clinic_email,
        c.address AS clinic_address, c.city AS clinic_city, c.state AS clinic_state,
        c.maps_url AS clinic_maps_url, c.palette AS clinic_palette, c.primary_color AS clinic_primary_color,
        c.pix_key AS clinic_pix_key, c.pix_key_type AS clinic_pix_key_type,
        c.pix_merchant_name AS clinic_pix_merchant_name, c.pix_merchant_city AS clinic_pix_merchant_city,
        c.deposit_policy AS clinic_deposit_policy,
        p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
        p.cpf AS patient_cpf, p.birth_date AS patient_birth_date,
        p.allergies AS patient_allergies, p.medications AS patient_medications,
        p.blood_type AS patient_blood_type, p.chief_complaint AS patient_chief_complaint,
        p.triage_json AS patient_triage_json,
        pr.name AS professional_name, pr.role AS professional_role,
        pr.registry AS professional_registry, pr.avatar_url AS professional_avatar_url,
        pr.room_name AS professional_room_name,
        s.name AS service_name, s.duration_min AS service_duration_min,
        s.price_cents AS service_price_cents, s.deposit_cents AS service_deposit_cents
      FROM appointments a
      JOIN clinics c ON c.id = a.clinic_id
      LEFT JOIN patients p ON p.id = a.patient_id
      JOIN professionals pr ON pr.id = a.professional_id
      LEFT JOIN services s ON s.id = a.service_id
      WHERE ${column} = ?${host.sql}
      LIMIT 1
    `, [token, ...host.params]);
}

export function createPublicRouter(db) {
  const router = express.Router();
  // Limite por IP nas rotas do paciente e teto de agendamentos por clinica (M10-T5, P1).
  const limite = createLimitePublico(db);

  // Lista publica de clinicas (para switcher ou descoberta). No SaaS (PULSO_SAAS=1 ou com
  // PULSO_ROOT_DOMAIN) nao existe: listaria todos os clientes da plataforma (revisao M7b, Minor 7).
  router.get("/clinics", limite.catalogo, async (_req, res) => {
    if (process.env.PULSO_SAAS === "1" || String(process.env.PULSO_ROOT_DOMAIN || "").trim()) {
      return res.status(404).json({ error: "Endpoint nao encontrado.", code: "NOT_FOUND" });
    }
    const rows = await db.all(`
        SELECT id, slug, name, specialty, tagline, palette, primary_color,
               city, state, hero_image, google_rating, google_reviews_count, is_demo
        FROM clinics
        ORDER BY is_demo DESC, created_at ASC
      `);

    res.json({
      clinics: rows.map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name,
        specialty: c.specialty,
        tagline: c.tagline,
        palette: c.palette,
        primaryColor: c.primary_color,
        city: c.city,
        state: c.state,
        heroImage: c.hero_image,
        googleRating: c.google_rating,
        googleReviewsCount: c.google_reviews_count,
        isDemo: Boolean(c.is_demo),
      })),
    });
  });

  // Site do host (M8-T5): no host da clinica, a landing dela; na raiz, o site da plataforma
  // (M8-T6); no SaaS sem PULSO_ROOT_DOMAIN (um host so), tambem o da plataforma; fora do SaaS,
  // a clinica padrao (igual a /clinic).
  router.get("/site", limite.catalogo, async (req, res) => {
    if (ehRaizDaPlataforma(req)) return res.json(await sitePlataforma(db));
    const clinic = await findClinicBySlugOrDefault(db, null, req);
    if (!clinic) return res.status(404).json({ error: "Clinica nao encontrada.", code: "CLINIC_NOT_FOUND" });
    return res.json({ kind: "clinic", ...(await payloadDaLanding(clinic)) });
  });

  // Dados completos da Landing Page da clinica
  router.get(["/clinic", "/clinic/:slug"], limite.catalogo, async (req, res) => {
    const clinic = await findClinicBySlugOrDefault(db, req.params.slug, req);
    if (!clinic) {
      return res.status(404).json({ error: "Clinica nao encontrada.", code: "CLINIC_NOT_FOUND" });
    }
    return res.json(await payloadDaLanding(clinic));
  });

  async function payloadDaLanding(clinic) {

    const professionals = (await db.all("SELECT * FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY created_at ASC", [clinic.id]))
      .map(formatProfessionalPublic);

    const services = (await db.all("SELECT * FROM services WHERE clinic_id = ? AND active = 1 ORDER BY sort_order ASC, created_at ASC", [clinic.id]))
      .map(formatServicePublic);

    const defaultDuration = services[0]?.durationMin || 45;
    const previewSlots = await computeAvailableSlots(db, clinic, {
      date: getSaoPauloTodayDateStr(),
      days: 7,
      durationMin: defaultDuration,
    });

    return {
      clinic: formatClinicPublic(clinic),
      professionals,
      services,
      nextAvailableSlot: previewSlots.firstAvailable,
    };
  }

  // Calculo real de horarios disponiveis sem conflito
  router.get("/clinic/:slug/slots", limite.catalogo, async (req, res) => {
    const clinic = await findClinicBySlugOrDefault(db, req.params.slug, req);
    if (!clinic) {
      return res.status(404).json({ error: "Clinica nao encontrada.", code: "CLINIC_NOT_FOUND" });
    }

    const dateParam = String(req.query.date || "").trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(dateParam)
      ? dateParam
      : getSaoPauloTodayDateStr();
    const days = req.query.days ? Number(req.query.days) : 1;
    const serviceId = String(req.query.serviceId || "").trim();
    const professionalId = String(req.query.professionalId || "").trim() || null;

    let durationMin = Number(req.query.durationMin) || 45;
    if (serviceId) {
      const srv = await db.one("SELECT duration_min FROM services WHERE id = ? AND clinic_id = ? LIMIT 1", [serviceId, clinic.id]);
      if (srv) {
        durationMin = srv.duration_min;
      }
    }

    const result = await computeAvailableSlots(db, clinic, {
      date,
      days,
      durationMin,
      professionalId,
    });

    return res.json({
      clinicSlug: clinic.slug,
      date,
      daysRequested: Math.min(14, Math.max(1, Number(days) || 1)),
      durationMin,
      ...result,
    });
  });

  // Agendamento direto com sinal Pix + tokens unicos + webhook
  router.post("/clinic/:slug/book", limite.escrita, async (req, res, next) => {
    try {
      const clinic = await findClinicBySlugOrDefault(db, req.params.slug, req);
      if (!clinic) {
        return res.status(404).json({ error: "Clinica nao encontrada.", code: "CLINIC_NOT_FOUND" });
      }
      // Teto de agendamentos pela internet por clinica e por hora (a vaga volta se nao agendar).
      if (!(await limite.agendaDaClinica(req, res, clinic.id))) return undefined;

      const body = req.body || {};
      const patientInput = body.patient || {};
      const patientName = String(patientInput.name || body.patientName || body.name || "").trim();
      const patientPhoneRaw = String(patientInput.phone || body.patientPhone || body.phone || "").trim();
      const patientPhone = normalizePhoneDigits(patientPhoneRaw);
      const patientEmail = String(patientInput.email || body.patientEmail || body.email || "").trim().toLowerCase();
      const patientCpf = String(patientInput.cpf || body.cpf || "").trim();
      const patientBirthDate = String(patientInput.birthDate || body.birthDate || "").trim();
      const chiefComplaint = String(body.chiefComplaint || body.complaint || "").trim();
      const utmSource = String(body.utmSource || "").trim();
      const utmCampaign = String(body.utmCampaign || "").trim();
      const serviceId = String(body.serviceId || "").trim();
      const requestedProfId = String(body.professionalId || "").trim();
      const startsAtRaw = String(body.startsAt || "").trim();
      // O que a pessoa digitou, como digitou (limitado): fica na consulta (revisao M11, publico I-1).
      const dadosDoAgendamento = {
        name: patientName.slice(0, 120),
        email: patientEmail.slice(0, 160),
        cpf: patientCpf.slice(0, 20),
        birthDate: patientBirthDate.slice(0, 10),
      };

      if (patientName.length < 2) {
        return res.status(400).json({ error: "Informe seu nome completo.", code: "INVALID_NAME" });
      }
      if (patientPhone.length < 10) {
        return res.status(400).json({
          error: "Informe um numero de WhatsApp valido com DDD.",
          code: "INVALID_PHONE",
        });
      }
      if (!startsAtRaw) {
        return res.status(400).json({ error: "Selecione um horario disponivel.", code: "MISSING_SLOT" });
      }

      const service = serviceId
        ? (await db.one("SELECT * FROM services WHERE id = ? AND clinic_id = ? AND active = 1 LIMIT 1", [serviceId, clinic.id]))
        : (await db.one("SELECT * FROM services WHERE clinic_id = ? AND active = 1 ORDER BY sort_order ASC LIMIT 1", [clinic.id]));

      if (!service) {
        return res.status(404).json({ error: "Procedimento nao encontrado.", code: "SERVICE_NOT_FOUND" });
      }

      const candidates = requestedProfId
        ? (await db.all("SELECT * FROM professionals WHERE id = ? AND clinic_id = ? AND active = 1", [requestedProfId, clinic.id]))
        : (await db.all("SELECT * FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY created_at ASC", [clinic.id]));

      if (candidates.length === 0) {
        return res.status(404).json({ error: "Profissional nao encontrado.", code: "PROFESSIONAL_NOT_FOUND" });
      }

      // "Pago tudo na clínica" (dinheiro, cartão ou Pix no dia): sem sinal, se a clínica deixa.
      const pagarNaClinica = Boolean(clinic.pay_at_clinic) && req.body?.pagarNaClinica === true;
      const depositCents = clinic.deposit_required && !pagarNaClinica ? Math.max(0, Number(service.deposit_cents) || 0) : 0;
      const appointmentId = makeId("apt");
      const confirmToken = `cfm_${makeToken(12)}`;
      const triageToken = `trg_${makeToken(12)}`;
      const txidSeed = `PLS${appointmentId.replace(/[^a-zA-Z0-9]/g, "").slice(-16).toUpperCase()}`;

      let pixResult = null;
      if (depositCents > 0 && clinic.pix_key) {
        pixResult = await buildPixDetailsForClinic(
          clinic,
          depositCents,
          txidSeed,
          `Sinal ${service.name}`.slice(0, 32),
        );
      }

      const nowIso = new Date().toISOString();
      let selectedProf = null;
      let slotCheck = null;
      let patientId = null;
      let transactionId = null;

      // Checagem do horario e escrita na mesma transacao: sem isso, reservas simultaneas passam todas na checagem.
      const conflito = await db.tx(async (tx) => {
        // Travas antes das releituras (D20, Postgres): a agenda de cada candidato e o telefone
        // do paciente na clinica, na ordem canonica de lockResources.
        await lockResources(tx, [
          ...candidates.map((prof) => ["agenda", prof.id]),
          ["paciente-tel", `${clinic.id}:${patientPhone}`],
        ]);
        for (const prof of candidates) {
          const check = await isProfessionalSlotFree(tx, clinic, prof, startsAtRaw, service.duration_min);
          if (check.ok) {
            selectedProf = prof;
            slotCheck = check;
            break;
          }
          slotCheck = check;
        }

        if (!selectedProf || !slotCheck?.ok) {
          return { reason: slotCheck?.reason };
        }

        // Busca paciente existente pelo telefone normalizado dentro da clinica
        const existingPatients = await tx.all("SELECT * FROM patients WHERE clinic_id = ?", [clinic.id]);
        const achado = existingPatients.find(
          (p) => normalizePhoneDigits(p.phone) === patientPhone,
        );
        // Linha do paciente achado relida com trava: etapa e historico nao perdem escrita paralela.
        const matchedPatient = achado
          ? (await tx.one(`SELECT * FROM patients WHERE id = ?${forNoKeyUpdate(tx)}`, [achado.id])) || achado
          : null;

        if (matchedPatient) {
          patientId = matchedPatient.id;
          const history = safeJsonParse(matchedPatient.stage_history_json, []);
          let nextStage = matchedPatient.stage;
          if (["lead_site", "contacted"].includes(matchedPatient.stage)) {
            nextStage = "scheduled";
            history.push({
              stage: "scheduled",
              at: nowIso,
              note: `Agendou ${service.name} pelo site`,
            });
          }
          // Revisao M11 (publico I-1): quem agenda pelo site nao esta logado e pode nao ser o dono
          // da ficha (basta saber o telefone). Nada do que digitou entra na ficha de quem ja e
          // paciente, nem em campo vazio: nome, e-mail, CPF, nascimento e queixa ficam na consulta
          // (booking_json, chief_complaint) e a recepcao confere la. O historico leva uma nota
          // neutra, sem o nome digitado.
          if (patientName && patientName.toLowerCase() !== String(matchedPatient.name || "").trim().toLowerCase()) {
            history.push({ stage: nextStage, at: nowIso, note: "Agendou pelo site com dados diferentes da ficha: confira na consulta" });
          }
          await tx.run(`
            UPDATE patients
            SET stage = ?,
                estimated_value_cents = CASE WHEN estimated_value_cents >= ? THEN estimated_value_cents ELSE ? END,
                stage_history_json = ?,
                updated_at = ?
            WHERE id = ?
          `, [
            nextStage,
            service.price_cents,
            service.price_cents,
            JSON.stringify(history),
            nowIso,
            patientId,
          ]);
        } else {
          patientId = makeId("pat");
          const stageHistory = [
            {
              stage: "scheduled",
              at: nowIso,
              note: `Agendamento online · ${service.name}`,
            },
          ];
          await tx.run(`
            INSERT INTO patients (
              id, clinic_id, name, phone, email, cpf, birth_date, stage,
              estimated_value_cents, source, utm_source, utm_campaign,
              chief_complaint, stage_history_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, 'site', ?, ?, ?, ?, ?, ?)
          `, [
            patientId,
            clinic.id,
            patientName,
            patientPhoneRaw,
            patientEmail,
            patientCpf,
            patientBirthDate,
            service.price_cents,
            utmSource,
            utmCampaign,
            chiefComplaint,
            JSON.stringify(stageHistory),
            nowIso,
            nowIso,
          ]);
        }

        const depositStatus = depositCents > 0 ? "pending" : "none";
        await tx.run(`
          INSERT INTO appointments (
            id, clinic_id, patient_id, professional_id, service_id, kind, title,
            starts_at, ends_at, duration_min, status, price_cents, deposit_cents,
            deposit_status, pix_txid, pix_payload, confirm_token, triage_token,
            chief_complaint, booking_json, channel, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'consultation', ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'site', ?, ?)
        `, [
          appointmentId,
          clinic.id,
          patientId,
          selectedProf.id,
          service.id,
          service.name,
          slotCheck.startsAt,
          slotCheck.endsAt,
          service.duration_min,
          service.price_cents,
          depositCents,
          depositStatus,
          pixResult?.txid || "",
          pixResult?.payload || "",
          confirmToken,
          triageToken,
          chiefComplaint,
          JSON.stringify(dadosDoAgendamento),
          nowIso,
          nowIso,
        ]);

        if (depositCents > 0) {
          transactionId = makeId("tx");
          await tx.run(`
            INSERT INTO transactions (
              id, clinic_id, patient_id, appointment_id, professional_id,
              type, category, description, amount_cents, method, status,
              pix_txid, pix_payload, due_date, created_at
            ) VALUES (?, ?, ?, ?, ?, 'income', 'sinal_pix', ?, ?, 'pix', 'pending', ?, ?, ?, ?)
          `, [
            transactionId,
            clinic.id,
            patientId,
            appointmentId,
            selectedProf.id,
            `Sinal Pix · ${service.name} (${patientName})`,
            depositCents,
            pixResult?.txid || "",
            pixResult?.payload || "",
            slotCheck.startsAt.slice(0, 10),
            nowIso,
          ]);
        }

        return null;
      });
      if (conflito) {
        return res.status(409).json({
          error: conflito.reason || "Horario nao esta mais disponivel. Escolha outro horario.",
          code: "SLOT_CONFLICT",
        });
      }

      const baseUrl = await publicOriginFor(db, clinic);
      const confirmUrl = `/confirmar/${confirmToken}`;
      const triageUrl = `/triagem/${triageToken}`;
      const icsUrl = `/api/public/appointment/${confirmToken}/ics`;
      const dayLabel = `${slotCheck.startsAt.slice(8, 10)}/${slotCheck.startsAt.slice(5, 7)}`;
      const hourLabel = slotCheck.startsAt.slice(11, 16);
      const whatsappMsg = `Ola! Acabei de agendar ${service.name} com ${selectedProf.name} para ${dayLabel} as ${hourLabel}. Meu nome e ${patientName}.`;
      const whatsappUrl = buildWhatsAppLink(clinic.whatsapp || clinic.phone, whatsappMsg);

      // Disparo assincrono de webhook sem travar a resposta do paciente
      void dispatchWebhookEvent(db, clinic.id, "appointment.created", {
        appointment_id: appointmentId,
        clinic_slug: clinic.slug,
        patient_id: patientId,
        patient_name: patientName,
        patient_phone: patientPhone,
        professional_name: selectedProf.name,
        service_name: service.name,
        starts_at: slotCheck.startsAt,
        ends_at: slotCheck.endsAt,
        price_cents: service.price_cents,
        deposit_cents: depositCents,
        confirm_url: `${baseUrl}${confirmUrl}`,
        triage_url: `${baseUrl}${triageUrl}`,
      }).catch(() => {});

      return res.status(201).json({
        ok: true,
        appointment: {
          id: appointmentId,
          status: "scheduled",
          title: service.name,
          startsAt: slotCheck.startsAt,
          endsAt: slotCheck.endsAt,
          durationMin: service.duration_min,
          priceCents: service.price_cents,
          depositCents,
          depositStatus: depositCents > 0 ? "pending" : "none",
          confirmToken,
          triageToken,
        },
        // Revisao M11 (publico I-1): sem o id da ficha (com o telefone de outra pessoa, o id e o
        // da ficha dela); so o que a propria pessoa digitou.
        patient: {
          name: patientName,
          phone: patientPhoneRaw,
          email: patientEmail,
        },
        professional: formatProfessionalPublic(selectedProf),
        service: formatServicePublic(service),
        pix: pixResult
          ? {
              payload: pixResult.payload,
              txid: pixResult.txid,
              amountCents: pixResult.amountCents,
              merchantName: pixResult.merchantName,
              merchantCity: pixResult.merchantCity,
              qrDataUrl: pixResult.qrDataUrl,
            }
          : null,
        transactionId,
        links: {
          confirmUrl,
          triageUrl,
          icsUrl,
          whatsappUrl,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  // Portal de confirmacao self-service (GET)
  router.get("/confirm/:token", limite.leitura, async (req, res, next) => {
    try {
      const row = await loadAppointmentByToken(db, req.params.token, "confirm_token", req);
      if (!row) {
        return res.status(404).json({
          error: "Link de confirmacao nao encontrado ou expirado.",
          code: "CONFIRM_NOT_FOUND",
        });
      }

      let pix = null;
      if (row.deposit_cents > 0 && (row.pix_payload || row.clinic_pix_key)) {
        const clinicStub = {
          name: row.clinic_name,
          city: row.clinic_city,
          pix_key: row.clinic_pix_key,
          pix_key_type: row.clinic_pix_key_type,
          pix_merchant_name: row.clinic_pix_merchant_name,
          pix_merchant_city: row.clinic_pix_merchant_city,
        };
        const generated = await buildPixDetailsForClinic(
          clinicStub,
          row.deposit_cents,
          row.pix_txid || `CFM${row.id.replace(/[^a-zA-Z0-9]/g, "").slice(-16).toUpperCase()}`,
          `Sinal ${row.title}`.slice(0, 32),
        );
        if (generated) {
          pix = {
            payload: row.pix_payload || generated.payload,
            txid: row.pix_txid || generated.txid,
            amountCents: row.deposit_cents,
            qrDataUrl: generated.qrDataUrl,
          };
        }
      }

      const whatsappUrl = buildWhatsAppLink(
        row.clinic_whatsapp || row.clinic_phone,
        `Ola ${row.clinic_name}, sobre minha consulta (${row.title}) no dia ${row.starts_at.slice(8, 10)}/${row.starts_at.slice(5, 7)} as ${row.starts_at.slice(11, 16)}.`,
      );

      return res.json({
        appointment: {
          id: row.id,
          title: row.title || row.service_name || "Consulta",
          startsAt: row.starts_at,
          endsAt: row.ends_at,
          durationMin: row.duration_min,
          status: row.status,
          priceCents: row.price_cents,
          depositCents: row.deposit_cents,
          depositStatus: row.deposit_status,
          depositPaidAt: row.deposit_paid_at,
          confirmedAt: row.confirmed_at,
          triageCompletedAt: row.triage_completed_at,
          confirmToken: row.confirm_token,
          triageToken: row.triage_token,
        },
        clinic: {
          id: row.clinic_id,
          slug: row.clinic_slug,
          name: row.clinic_name,
          specialty: row.clinic_specialty,
          phone: row.clinic_phone,
          whatsapp: row.clinic_whatsapp,
          address: row.clinic_address,
          city: row.clinic_city,
          state: row.clinic_state,
          mapsUrl: row.clinic_maps_url,
          palette: row.clinic_palette,
          primaryColor: row.clinic_primary_color,
          depositPolicy: row.clinic_deposit_policy,
        },
        // Revisao M11 (publico I-1): o link vai para quem agendou, que pode nao ser o dono da
        // ficha (basta saber o telefone). So o primeiro nome que ELE digitou; sem telefone.
        patient: {
          name: primeiroNomeDoAgendamento(row),
          phone: "",
        },
        professional: {
          id: row.professional_id,
          name: row.professional_name,
          role: row.professional_role,
          registry: row.professional_registry,
          avatarUrl: row.professional_avatar_url,
          roomName: row.professional_room_name,
        },
        pix,
        links: {
          triageUrl: row.triage_token ? `/triagem/${row.triage_token}` : null,
          icsUrl: `/api/public/appointment/${row.confirm_token}/ics`,
          whatsappUrl,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  // Portal de confirmacao self-service (POST: confirm | reschedule | cancel | declare_pix)
  // Revisao M11 (publico menor 4): o paciente so remarca ou cancela pelo link enquanto a consulta
  // esta marcada ou confirmada. Na recepcao (espera, chamada, em atendimento) ou encerrada
  // (atendida, falta), quem mexe e a clinica.
  const STATUS_MEXIVEL_PELO_PACIENTE = new Set(["scheduled", "confirmed"]);
  const CONSULTA_ENCERRADA = Object.freeze({
    error: "Esta consulta ja foi atendida ou esta em andamento na clinica. Fale com a clinica para mudar.",
    code: "INVALID_STATE",
  });

  router.post("/confirm/:token", limite.escrita, async (req, res) => {
    const row = await loadAppointmentByToken(db, req.params.token, "confirm_token", req);
    if (!row) {
      return res.status(404).json({
        error: "Link de confirmacao nao encontrado.",
        code: "CONFIRM_NOT_FOUND",
      });
    }

    const action = String(req.body?.action || "confirm").trim().toLowerCase();
    const nowIso = new Date().toISOString();

    if (action === "confirm") {
      if (row.status === "cancelled") {
        return res.status(409).json({
          error: "Esta consulta ja foi cancelada. Agende um novo horario.",
          code: "ALREADY_CANCELLED",
        });
      }
      // Status relido dentro da transacao: um cancelamento simultaneo nao pode ser desfeito por esta confirmacao.
      const nextStatus = await db.tx(async (tx) => {
        const atual = await tx.one(`SELECT status FROM appointments WHERE id = ?${forNoKeyUpdate(tx)}`, [row.id]);
        if (atual?.status === "cancelled") return null;
        // Confirmar so muda consulta marcada; na recepcao ou encerrada fica como esta.
        const proximo = atual && !STATUS_MEXIVEL_PELO_PACIENTE.has(atual.status) ? atual.status : "confirmed";
        await tx.run(`
          UPDATE appointments
          SET status = ?, confirmed_at = COALESCE(confirmed_at, ?), updated_at = ?
          WHERE id = ?
        `, [proximo, nowIso, nowIso, row.id]);
        return proximo;
      });
      if (nextStatus === null) {
        return res.status(409).json({
          error: "Esta consulta ja foi cancelada. Agende um novo horario.",
          code: "ALREADY_CANCELLED",
        });
      }

      void dispatchWebhookEvent(db, row.clinic_id, "appointment.confirmed", {
        appointment_id: row.id,
        patient_name: row.patient_name,
        starts_at: row.starts_at,
        confirmed_at: nowIso,
      }).catch(() => {});

      return res.json({
        ok: true,
        action: "confirm",
        status: nextStatus,
        confirmedAt: row.confirmed_at || nowIso,
        message: "Presenca confirmada! Sua vaga esta reservada.",
      });
    }

    if (action === "declare_pix") {
      const noteLine = `[${nowIso.slice(0, 16)}] Paciente informou pagamento do sinal Pix pelo portal.`;
      // Situacao do sinal e notas relidas dentro da transacao (nao perde anotacao feita em paralelo).
      const nextDeposit = await db.tx(async (tx) => {
        const atual = await tx.one(`SELECT deposit_status, notes FROM appointments WHERE id = ?${forNoKeyUpdate(tx)}`, [row.id]);
        const proximo = atual?.deposit_status === "paid" ? "paid" : "reported";
        const notas = atual?.notes ? `${atual.notes}\n${noteLine}` : noteLine;
        await tx.run(`
          UPDATE appointments
          SET deposit_status = ?, notes = ?, updated_at = ?
          WHERE id = ?
        `, [proximo, notas, nowIso, row.id]);
        return proximo;
      });

      void dispatchWebhookEvent(db, row.clinic_id, "pix.reported", {
        appointment_id: row.id,
        patient_name: row.patient_name,
        deposit_cents: row.deposit_cents,
      }).catch(() => {});

      return res.json({
        ok: true,
        action: "declare_pix",
        depositStatus: nextDeposit,
        message: "Aviso de Pix enviado para a recepcao conferir rapidamente.",
      });
    }

    if (action === "reschedule") {
      const newStartsAt = String(req.body?.startsAt || "").trim();
      const targetProfId = String(req.body?.professionalId || row.professional_id).trim();
      if (!newStartsAt) {
        return res.status(400).json({ error: "Escolha o novo horario.", code: "MISSING_SLOT" });
      }
      const clinic = await db.one("SELECT * FROM clinics WHERE id = ?", [row.clinic_id]);
      const prof = await db.one("SELECT * FROM professionals WHERE id = ? AND clinic_id = ? AND active = 1", [targetProfId, row.clinic_id]);
      if (!prof) {
        return res.status(404).json({ error: "Profissional nao encontrado.", code: "PROFESSIONAL_NOT_FOUND" });
      }

      // Checagem e escrita na mesma transacao (evita dois reagendamentos no mesmo horario).
      const check = await db.tx(async (tx) => {
        // Status e notas relidos aqui: o `row` foi lido fora da transacao e pode estar velho
        // (um cancelamento simultaneo nao pode ser revivido por este reagendamento).
        // Travas (D20, Postgres): agenda do profissional de destino, depois a linha da consulta.
        await lockResource(tx, "agenda", prof.id);
        const atual = await tx.one(`SELECT status, notes FROM appointments WHERE id = ?${forNoKeyUpdate(tx)}`, [row.id]);
        if (!atual || atual.status === "cancelled") {
          return { ok: false, cancelled: true };
        }
        if (!STATUS_MEXIVEL_PELO_PACIENTE.has(atual.status)) return { ok: false, encerrada: true };
        const c = await isProfessionalSlotFree(tx, clinic, prof, newStartsAt, row.duration_min, {
          excludeAppointmentId: row.id,
        });
        if (!c.ok) return c;
        const noteLine = `[${nowIso.slice(0, 16)}] Reagendado pelo paciente (de ${row.starts_at} para ${c.startsAt}).`;
        const nextNotes = atual.notes ? `${atual.notes}
${noteLine}` : noteLine;
        await tx.run(`
          UPDATE appointments
          SET professional_id = ?, starts_at = ?, ends_at = ?, status = 'confirmed',
              confirmed_at = ?, notes = ?, updated_at = ?
          WHERE id = ?
        `, [prof.id, c.startsAt, c.endsAt, nowIso, nextNotes, nowIso, row.id]);
        return c;
      });
      if (check.cancelled) {
        return res.status(409).json({
          error: "Esta consulta ja foi cancelada. Agende um novo horario.",
          code: "ALREADY_CANCELLED",
        });
      }
      if (check.encerrada) return res.status(409).json(CONSULTA_ENCERRADA);
      if (!check.ok) {
        return res.status(409).json({ error: check.reason, code: "SLOT_CONFLICT" });
      }

      void dispatchWebhookEvent(db, row.clinic_id, "appointment.rescheduled", {
        appointment_id: row.id,
        patient_name: row.patient_name,
        previous_starts_at: row.starts_at,
        starts_at: check.startsAt,
        ends_at: check.endsAt,
      }).catch(() => {});

      return res.json({
        ok: true,
        action: "reschedule",
        status: "confirmed",
        startsAt: check.startsAt,
        endsAt: check.endsAt,
        message: "Horario reagendado e confirmado com sucesso.",
      });
    }

    if (action === "cancel") {
      const reason = String(req.body?.reason || "").trim();
      const noteLine = `[${nowIso.slice(0, 16)}] Cancelado pelo paciente${reason ? `: ${reason}` : "."}`;

      // Notas relidas dentro da transacao (nao sobrescreve anotacao feita em paralelo). Revisao
      // M11 (publico menor 4): o status tambem, com a linha ja travada; o link antigo nao cancela
      // consulta ja cancelada, atendida, com falta ou em andamento na recepcao.
      const recusa = await db.tx(async (tx) => {
        const atual = await tx.one(`SELECT notes FROM appointments WHERE id = ?${forNoKeyUpdate(tx)}`, [row.id]);
        const st = (await tx.one("SELECT status FROM appointments WHERE id = ?", [row.id]))?.status;
        if (st === "cancelled") return "cancelada";
        if (!STATUS_MEXIVEL_PELO_PACIENTE.has(st)) return "encerrada";
        const nextNotes = atual?.notes ? `${atual.notes}\n${noteLine}` : noteLine;
        await tx.run(`
          UPDATE appointments
          SET status = 'cancelled', notes = ?, updated_at = ?
          WHERE id = ?
        `, [nextNotes, nowIso, row.id]);
        return null;
      });
      if (recusa === "cancelada") {
        return res.status(409).json({
          error: "Esta consulta ja foi cancelada. Agende um novo horario.",
          code: "ALREADY_CANCELLED",
        });
      }
      if (recusa) return res.status(409).json(CONSULTA_ENCERRADA);

      void dispatchWebhookEvent(db, row.clinic_id, "appointment.cancelled", {
        appointment_id: row.id,
        patient_name: row.patient_name,
        starts_at: row.starts_at,
        reason,
      }).catch(() => {});

      return res.json({
        ok: true,
        action: "cancel",
        status: "cancelled",
        message: "Consulta cancelada. O horario foi liberado na agenda.",
      });
    }

    return res.status(400).json({ error: "Acao invalida.", code: "INVALID_ACTION" });
  });

  // Pre-triagem digital do paciente (GET)

  router.get("/triage/:token", limite.leitura, async (req, res) => {
    const row = await loadAppointmentByToken(db, req.params.token, "triage_token", req);
    if (!row) {
      return res.status(404).json({
        error: "Link de pre-triagem nao encontrado.",
        code: "TRIAGE_NOT_FOUND",
      });
    }

    return res.json({
      appointment: {
        id: row.id,
        title: row.title || row.service_name || "Consulta",
        startsAt: row.starts_at,
        endsAt: row.ends_at,
        status: row.status,
        triageCompletedAt: row.triage_completed_at,
        // Queixa e dado clinico: o link de triagem nao a devolve (revisao M6b); o formulario
        // comeca em branco.
        chiefComplaint: "",
        confirmToken: row.confirm_token,
      },
      clinic: {
        id: row.clinic_id,
        slug: row.clinic_slug,
        name: row.clinic_name,
        specialty: row.clinic_specialty,
        palette: row.clinic_palette,
        primaryColor: row.clinic_primary_color,
      },
      professional: {
        name: row.professional_name,
        role: row.professional_role,
        avatarUrl: row.professional_avatar_url,
      },
      // O link vai para quem agendou, que pode não ser o dono da ficha (basta saber o telefone):
      // nada do cadastro antigo sai daqui. Só o primeiro nome e o formulário em branco.
      patient: {
        name: primeiroNomeDoAgendamento(row),
        cpf: "",
        birthDate: "",
        allergies: "",
        medications: "",
        bloodType: "",
        chiefComplaint: "",
        triage: {},
      },
    });
  });

  // Pre-triagem digital do paciente (POST)
  router.post("/triage/:token", limite.escrita, async (req, res) => {
    const row = await loadAppointmentByToken(db, req.params.token, "triage_token", req);
    if (!row) {
      return res.status(404).json({
        error: "Link de pre-triagem nao encontrado.",
        code: "TRIAGE_NOT_FOUND",
      });
    }

    const body = req.body || {};
    const chiefComplaint = String(body.chiefComplaint || "").trim();
    const allergies = String(body.allergies || "").trim();
    const medications = String(body.medications || "").trim();
    const bloodType = String(body.bloodType || "").trim();
    const cpf = String(body.cpf || "").trim();
    const birthDate = String(body.birthDate || "").trim();

    if (chiefComplaint.length < 3) {
      return res.status(400).json({
        error: "Descreva brevemente o motivo principal da sua consulta.",
        code: "MISSING_COMPLAINT",
      });
    }

    // Só guarda o que veio nesta triagem (nada do cadastro anterior entra no formulário).
    const existingTriage = {};
    const mergedTriage = {
      ...existingTriage,
      chiefComplaint,
      allergies,
      medications,
      bloodType,
      cpf: cpf.slice(0, 20),
      birthDate: birthDate.slice(0, 10),
      symptomsDuration: String(body.symptomsDuration || "").trim(),
      conditions: Array.isArray(body.conditions)
        ? body.conditions.map((c) => String(c).trim()).filter(Boolean)
        : existingTriage.conditions || [],
      surgeries: String(body.surgeries || "").trim(),
      painLevel: body.painLevel != null ? Number(body.painLevel) : existingTriage.painLevel ?? null,
      pregnant: Boolean(body.pregnant),
      smoker: Boolean(body.smoker),
      // [upstream-pront] ciencia do aviso de privacidade: so quando marcada, com hora e versao do
      // termo. Fica na consulta (quem agendou pode nao ser o dono da ficha, revisao M11 I-1).
      consentLgpd: body.consentLgpd === true,
      ...(body.consentLgpd === true ? { consentAcceptedAt: new Date().toISOString(), consentVersion: TERMO_VERSAO } : {}),
      submittedAt: new Date().toISOString(),
    };

    const nowIso = new Date().toISOString();

    // Revisao M11 (publico I-1): o link vai para quem agendou, que pode nao ser o dono da ficha.
    // Nada entra na ficha: queixa, alergias, remedios, tipo sanguineo, CPF e nascimento ficam na
    // consulta (triage_json) e a equipe confere la antes de passar para a ficha.
    await db.run(`
      UPDATE appointments
      SET chief_complaint = ?, triage_json = ?, triage_completed_at = ?, updated_at = ?
      WHERE id = ?
    `, [chiefComplaint, JSON.stringify(mergedTriage), nowIso, nowIso, row.id]);

    void dispatchWebhookEvent(db, row.clinic_id, "triage.completed", {
      appointment_id: row.id,
      patient_id: row.patient_id,
      patient_name: row.patient_name,
      chief_complaint: chiefComplaint,
      triage_completed_at: nowIso,
    }).catch(() => {});

    return res.json({
      ok: true,
      triageCompletedAt: nowIso,
      message: "Pre-triagem salva! O profissional ja tera seu resumo antes de chamar voce.",
    });
  });

  // Proposta de tratamento online (GET)
  router.get("/proposal/:token", limite.leitura, async (req, res, next) => {
    try {
      const row = await db.one(`
          SELECT
            prp.*,
            c.slug AS clinic_slug, c.name AS clinic_name, c.specialty AS clinic_specialty,
            c.phone AS clinic_phone, c.whatsapp AS clinic_whatsapp, c.address AS clinic_address,
            c.city AS clinic_city, c.state AS clinic_state, c.palette AS clinic_palette,
            c.primary_color AS clinic_primary_color, c.pix_key AS clinic_pix_key,
            c.pix_key_type AS clinic_pix_key_type, c.pix_merchant_name AS clinic_pix_merchant_name,
            c.pix_merchant_city AS clinic_pix_merchant_city,
            p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
            prof.name AS professional_name, prof.role AS professional_role,
            prof.registry AS professional_registry, prof.avatar_url AS professional_avatar_url
          FROM proposals prp
          JOIN clinics c ON c.id = prp.clinic_id
          JOIN patients p ON p.id = prp.patient_id
          LEFT JOIN professionals prof ON prof.id = prp.professional_id
          WHERE prp.token = ?${soDaClinicaDoHost(req, "prp.clinic_id").sql}
          LIMIT 1
        `, [req.params.token, ...soDaClinicaDoHost(req, "prp.clinic_id").params]);

      if (!row) {
        return res.status(404).json({ error: "Proposta nao encontrada.", code: "PROPOSAL_NOT_FOUND" });
      }

      const nowIso = new Date().toISOString();
      let status = row.status;
      let viewedAt = row.viewed_at;

      if (!viewedAt) {
        // Status relido na transacao: uma aceitacao simultanea nao pode ser rebaixada para "viewed".
        await db.tx(async (tx) => {
          const atual = await tx.one(`SELECT status, viewed_at FROM proposals WHERE id = ?${forNoKeyUpdate(tx)}`, [row.id]);
          if (atual?.viewed_at) {
            viewedAt = atual.viewed_at;
            status = atual.status;
            return;
          }
          viewedAt = nowIso;
          status = atual ? atual.status : row.status;
          if (status === "sent") status = "viewed";
          await tx.run("UPDATE proposals SET viewed_at = ?, status = ?, updated_at = ? WHERE id = ?", [
            viewedAt,
            status,
            nowIso,
            row.id]);
        });
      }

      const pixAmount = row.deposit_cents > 0 ? row.deposit_cents : row.final_cents;
      let pix = null;
      if (pixAmount > 0 && row.clinic_pix_key) {
        const generated = await buildPixDetailsForClinic(
          {
            name: row.clinic_name,
            city: row.clinic_city,
            pix_key: row.clinic_pix_key,
            pix_key_type: row.clinic_pix_key_type,
            pix_merchant_name: row.clinic_pix_merchant_name,
            pix_merchant_city: row.clinic_pix_merchant_city,
          },
          pixAmount,
          row.pix_txid || `PRP${row.id.replace(/[^a-zA-Z0-9]/g, "").slice(-16).toUpperCase()}`,
          `Plano ${row.title}`.slice(0, 32),
        );
        if (generated) {
          pix = {
            payload: row.pix_payload || generated.payload,
            txid: row.pix_txid || generated.txid,
            amountCents: pixAmount,
            qrDataUrl: generated.qrDataUrl,
          };
        }
      }

      const whatsappUrl = buildWhatsAppLink(
        row.clinic_whatsapp || row.clinic_phone,
        `Ola ${row.clinic_name}, vi minha proposta "${row.title}" e gostaria de tirar uma duvida.`,
      );

      return res.json({
        proposal: {
          id: row.id,
          token: row.token,
          title: row.title,
          summary: row.summary,
          items: safeJsonParse(row.items_json, []),
          totalCents: row.total_cents,
          discountCents: row.discount_cents,
          finalCents: row.final_cents,
          depositCents: row.deposit_cents,
          installmentsLabel: row.installments_label,
          guaranteeText: row.guarantee_text,
          status,
          validUntil: row.valid_until,
          sentAt: row.sent_at,
          viewedAt,
          acceptedAt: row.accepted_at,
        },
        clinic: {
          id: row.clinic_id,
          slug: row.clinic_slug,
          name: row.clinic_name,
          specialty: row.clinic_specialty,
          phone: row.clinic_phone,
          whatsapp: row.clinic_whatsapp,
          address: row.clinic_address,
          city: row.clinic_city,
          state: row.clinic_state,
          palette: row.clinic_palette,
          primaryColor: row.clinic_primary_color,
        },
        patient: {
          name: row.patient_name,
        },
        professional: row.professional_name
          ? {
              name: row.professional_name,
              role: row.professional_role,
              registry: row.professional_registry,
              avatarUrl: row.professional_avatar_url,
            }
          : null,
        pix,
        links: {
          whatsappUrl,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  // Aceite ou duvida na proposta (POST)
  router.post("/proposal/:token", limite.escrita, async (req, res, next) => {
    try {
      const row = await db.one(`
          SELECT prp.*, c.name AS clinic_name, c.city AS clinic_city, c.whatsapp AS clinic_whatsapp,
                 c.phone AS clinic_phone, c.pix_key AS clinic_pix_key, c.pix_key_type AS clinic_pix_key_type,
                 c.pix_merchant_name AS clinic_pix_merchant_name, c.pix_merchant_city AS clinic_pix_merchant_city,
                 p.name AS patient_name, p.stage AS patient_stage, p.stage_history_json AS patient_stage_history
          FROM proposals prp
          JOIN clinics c ON c.id = prp.clinic_id
          JOIN patients p ON p.id = prp.patient_id
          WHERE prp.token = ?${soDaClinicaDoHost(req, "prp.clinic_id").sql}
          LIMIT 1
        `, [req.params.token, ...soDaClinicaDoHost(req, "prp.clinic_id").params]);

      if (!row) {
        return res.status(404).json({ error: "Proposta nao encontrada.", code: "PROPOSAL_NOT_FOUND" });
      }

      const action = String(req.body?.action || "accept").trim().toLowerCase();
      const nowIso = new Date().toISOString();

      if (action === "question") {
        const question = String(req.body?.notes || req.body?.question || "").trim();
        if (question) {
          const line = `[${nowIso.slice(0, 16)}] Duvida na proposta "${row.title}": ${question}`;
          // Quebra de linha no parametro: char(10) nao existe no Postgres.
          await db.run("UPDATE patients SET notes = TRIM(notes || ?), updated_at = ? WHERE id = ?", [
            "\n" + line,
            nowIso,
            row.patient_id]);
        }
        return res.json({
          ok: true,
          action: "question",
          whatsappUrl: buildWhatsAppLink(
            row.clinic_whatsapp || row.clinic_phone,
            `Ola! Tenho uma duvida sobre a proposta "${row.title}": ${question || "podemos conversar?"}`,
          ),
        });
      }

      if (action !== "accept") {
        return res.status(400).json({ error: "Acao invalida.", code: "INVALID_ACTION" });
      }

      const pixAmount = row.deposit_cents > 0 ? row.deposit_cents : row.final_cents;
      let pix = null;
      if (pixAmount > 0 && row.clinic_pix_key) {
        pix = await buildPixDetailsForClinic(
          {
            name: row.clinic_name,
            city: row.clinic_city,
            pix_key: row.clinic_pix_key,
            pix_key_type: row.clinic_pix_key_type,
            pix_merchant_name: row.clinic_pix_merchant_name,
            pix_merchant_city: row.clinic_pix_merchant_city,
          },
          pixAmount,
          row.pix_txid || `PRP${row.id.replace(/[^a-zA-Z0-9]/g, "").slice(-16).toUpperCase()}`,
          `Entrada ${row.title}`.slice(0, 32),
        );
      }

      const acceptedAt = await db.tx(async (tx) => {
        // Aceite, estagio do paciente e transacao financeira relidos aqui (D20): dois aceites simultaneos nao duplicam.
        const atualProp = await tx.one(`SELECT accepted_at FROM proposals WHERE id = ?${forNoKeyUpdate(tx)}`, [row.id]);
        const acceptedAt = (atualProp ? atualProp.accepted_at : row.accepted_at) || nowIso;
        await tx.run(`
          UPDATE proposals
          SET status = 'accepted',
              accepted_at = ?,
              pix_txid = COALESCE(NULLIF(pix_txid, ''), ?),
              pix_payload = COALESCE(NULLIF(pix_payload, ''), ?),
              updated_at = ?
          WHERE id = ?
        `, [acceptedAt, pix?.txid || "", pix?.payload || "", nowIso, row.id]);

        // DUVIDAS Q31 (revisao M11): mesma etapa e mesma regra do aceite pelo painel
        // ('em_tratamento', so promove, passagem no historico). Antes gravava 'active_patient',
        // fora do funil, e o paciente sumia das colunas do CRM.
        const promovido = await promotePatientStage(tx, row.patient_id, "em_tratamento", `Proposta aceita: ${row.title}`, "paciente (link)");
        if (promovido) {
          await tx.run(`
            UPDATE patients
            SET estimated_value_cents = CASE WHEN estimated_value_cents >= ? THEN estimated_value_cents ELSE ? END
            WHERE id = ?
          `, [row.final_cents, row.final_cents, row.patient_id]);
        }

        const existingTx = await tx.one("SELECT id FROM transactions WHERE proposal_id = ? AND clinic_id = ? LIMIT 1", [row.id, row.clinic_id]);
        if (!existingTx && pixAmount > 0) {
          await tx.run(`
            INSERT INTO transactions (
              id, clinic_id, patient_id, proposal_id, professional_id,
              type, category, description, amount_cents, method, status,
              pix_txid, pix_payload, due_date, created_at
            ) VALUES (?, ?, ?, ?, ?, 'income', 'plano', ?, ?, 'pix', 'pending', ?, ?, ?, ?)
          `, [
            makeId("tx"),
            row.clinic_id,
            row.patient_id,
            row.id,
            row.professional_id,
            `Entrada Proposta · ${row.title} (${row.patient_name})`,
            pixAmount,
            pix?.txid || row.pix_txid || "",
            pix?.payload || row.pix_payload || "",
            getSaoPauloTodayDateStr(),
            nowIso]);
        }

        return acceptedAt;
      });

      void dispatchWebhookEvent(db, row.clinic_id, "proposal.accepted", {
        proposal_id: row.id,
        title: row.title,
        patient_name: row.patient_name,
        final_cents: row.final_cents,
        deposit_cents: row.deposit_cents,
      }).catch(() => {});

      return res.json({
        ok: true,
        action: "accept",
        status: "accepted",
        acceptedAt,
        pix: pix
          ? {
              payload: row.pix_payload || pix.payload,
              txid: row.pix_txid || pix.txid,
              amountCents: pixAmount,
              qrDataUrl: pix.qrDataUrl,
            }
          : null,
        message: "Proposta aceita! Use o QR Code Pix abaixo para liberar seu cronograma.",
      });
    } catch (err) {
      return next(err);
    }
  });

  // Download de calendario RFC 5545 (.ics)
  router.get("/appointment/:token/ics", limite.leitura, async (req, res) => {
    const token = req.params.token;
    const row =
      (await loadAppointmentByToken(db, token, "confirm_token", req)) ||
      (await loadAppointmentByToken(db, token, "triage_token", req));

    if (!row) {
      return res.status(404).json({ error: "Consulta nao encontrada.", code: "APPOINTMENT_NOT_FOUND" });
    }

    const baseUrl = await publicOriginFor(db, row.clinic_id);
    const title = `${row.title || row.service_name || "Consulta"} — ${row.clinic_name}`;
    const descParts = [
      `Profissional: ${row.professional_name} (${row.professional_role})`,
      row.professional_room_name ? `Local: ${row.professional_room_name}` : "",
      row.clinic_phone ? `Telefone/WhatsApp: ${row.clinic_phone}` : "",
      row.confirm_token ? `Confirmar ou reagendar: ${baseUrl}/confirmar/${row.confirm_token}` : "",
      row.triage_token ? `Pre-triagem digital: ${baseUrl}/triagem/${row.triage_token}` : "",
    ].filter(Boolean);

    const ics = generateAppointmentIcs({
      uid: `${row.id}@pulso.clinic`,
      title,
      description: descParts.join("\n"),
      location: `${row.clinic_address}${row.clinic_city ? ` · ${row.clinic_city}/${row.clinic_state}` : ""}`,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      organizerName: row.clinic_name,
      organizerEmail: row.clinic_email || "agenda@pulso.clinic",
      url: row.confirm_token ? `${baseUrl}/confirmar/${row.confirm_token}` : "",
      status: row.status === "cancelled" ? "CANCELLED" : "CONFIRMED",
    });

    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="consulta-${row.clinic_slug}.ics"`);
    return res.send(ics);
  });

  // Painel TV de recepcao ao vivo (chamada atual + fila de espera + proximos)
  /**
   * [upstream-pront] GET /api/public/verify-document/:code
   * Conferencia publica de documento clinico (selo SHA-256 e assinatura digital): sem dado do
   * paciente nem do conteudo; da clinica, so o nome. No host de uma clinica, so os documentos
   * dela; codigo de outra clinica responde igual a codigo inexistente.
   */
  router.get("/verify-document/:code", limite.leitura, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const code = String(req.params.code || "").trim().toUpperCase().slice(0, 40);
    const naoAchou = () => res.status(404).json({ valid: false, error: "Documento não encontrado.", code: "DOCUMENT_NOT_FOUND" });
    if (!CODIGO_VALIDO.test(code)) return naoAchou();
    const host = soDaClinicaDoHost(req, "d.clinic_id");
    const row = await db.one(
      `SELECT d.verify_code, d.kind, d.sha256, d.signer_name, d.signer_registry, d.icp_status, d.issued_at,
              d.canonical_payload, d.signature_b64, d.signature_alg, d.cert_subject, d.cert_issuer,
              d.cert_serial, d.cert_fingerprint256, d.cert_pem, d.signed_at, c.name AS clinic_name
         FROM clinical_documents d
         JOIN clinics c ON c.id = d.clinic_id
        WHERE d.verify_code = ?${host.sql}
        LIMIT 1`,
      [code, ...host.params],
    );
    if (!row) return naoAchou();
    return res.json(formatVerificacaoPublica(row));
  });

  router.get("/tv/:slug", limite.catalogo, async (req, res) => {
    const clinic = await findClinicBySlugOrDefault(db, req.params.slug, req);
    if (!clinic) {
      return res.status(404).json({ error: "Clinica nao encontrada.", code: "CLINIC_NOT_FOUND" });
    }
    // A fila do dia (nome, serviço, horário) é dado pessoal: a TV só abre com o código da clínica.
    const esperado = Buffer.from(String((await tvChaveDe(db, clinic.id)) || ""));
    const dado = Buffer.from(String(req.query.k || ""));
    if (!esperado.length || dado.length !== esperado.length || !crypto.timingSafeEqual(dado, esperado)) {
      return res.status(401).json({ error: "Esta TV precisa do link com o código. Abra pelo botão TV do painel e copie o endereço.", code: "TV_KEY_REQUIRED" });
    }

    const today = getSaoPauloTodayDateStr();
    const dayStart = `${today}T00:00:00${TZ_OFFSET}`;
    const dayEnd = `${today}T23:59:59${TZ_OFFSET}`;

    const rows = await db.all(`
        SELECT
          a.id, a.starts_at, a.ends_at, a.status, a.title,
          a.checked_in_at, a.called_at, a.called_room,
          p.name AS patient_name,
          pr.name AS professional_name, pr.room_name AS professional_room_name
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        JOIN professionals pr ON pr.id = a.professional_id
        WHERE a.clinic_id = ?
          AND a.kind = 'consultation'
          AND a.starts_at >= ?
          AND a.starts_at <= ?
          AND a.status NOT IN ('cancelled', 'no_show')
        ORDER BY a.starts_at ASC
      `, [clinic.id, dayStart, dayEnd]);

    const withTicket = rows.map((r, idx) => ({
      id: r.id,
      ticket: `P-${String(idx + 1).padStart(2, "0")}`,
      displayName: formatLgpdName(r.patient_name),
      firstName: String(r.patient_name || "Paciente").trim().split(/\s+/)[0],
      room: r.called_room || r.professional_room_name || "Consultorio 01",
      professionalName: r.professional_name,
      serviceTitle: r.title,
      startsAt: r.starts_at,
      status: r.status,
      checkedInAt: r.checked_in_at,
      calledAt: r.called_at,
    }));

    const calledList = withTicket
      .filter((item) => item.status === "called" || item.calledAt)
      .sort((a, b) => String(b.calledAt || b.startsAt).localeCompare(String(a.calledAt || a.startsAt)));

    const currentCall =
      calledList.find((item) => item.status === "called") || calledList[0] || null;

    const recentCalls = calledList.filter((item) => !currentCall || item.id !== currentCall.id).slice(0, 4);

    const waitingQueue = withTicket
      .filter((item) => item.status === "waiting")
      .sort((a, b) => String(a.checkedInAt || a.startsAt).localeCompare(String(b.checkedInAt || b.startsAt)));

    const upcoming = withTicket
      .filter((item) => item.status === "confirmed" || item.status === "scheduled")
      .slice(0, 6);

    return res.json({
      clinic: {
        id: clinic.id,
        slug: clinic.slug,
        name: clinic.name,
        specialty: clinic.specialty,
        palette: clinic.palette,
        primaryColor: clinic.primary_color,
        tvNotice: clinic.tv_notice,
      },
      today,
      serverTime: new Date().toISOString(),
      currentCall,
      recentCalls,
      waitingQueue,
      upcoming,
      stats: {
        waitingCount: waitingQueue.length,
        totalToday: withTicket.length,
        completedToday: withTicket.filter((i) => i.status === "completed").length,
      },
    });
  });

  return router;
}
