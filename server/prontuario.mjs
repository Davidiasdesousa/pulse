// Prontuario eletronico (frente PRONT, porte do projeto original para o fork SaaS).
//
// - Evolucao com status (rascunho editavel / finalizada imutavel) e adendo/retificacao.
// - Documentos clinicos (receita, atestado, guia, relatorio) com selo SHA-256 e, com certificado
//   A1 do proprio autor, assinatura digital; conferencia publica em /api/public/verify-document.
//   A chave privada do certificado so existe cifrada pelo cofre (v2, chave da clinica).
// - Alergias e remedios estruturados (com proveniencia), consentimentos LGPD (append-only) e
//   acesso de emergencia (quebra de vidro), auditados.
// - Busca DCB (principio ativo e classe da receita controlada).
//
// Toda leitura e escrita e da clinica do pedido (req.clinic.id); id de rota ou corpo so vale
// depois de conferido na clinica. Escrita que rele e grava fica numa tx com trava (D20).
import crypto from "node:crypto";
import express from "express";
import { audit } from "./security.mjs";
import { negacaoDoEscopo } from "./escopo-profissional.mjs"; // [integracao] carteira do profissional (SEG)
import { createActiveClinicMiddleware, createRequireAuth, hasClinicalAccess } from "./auth.mjs";
import { makeId, safeJsonParse } from "./db.mjs";
import { forNoKeyUpdate, lockResource } from "./data/locks.mjs";
import { decryptSecret, encryptSecret } from "./secrets.mjs";
import {
  IcpError,
  describeIcpNotice,
  getSignerProvidersCatalog,
  signCanonicalPayload,
  validateCertificateAndKey,
  verifyDocumentSignature,
} from "./icp.mjs";
import { PRESCRIPTION_TYPES, PRESCRIPTION_TYPE_META, evaluateControlledPrescription, searchDcbCatalog } from "./dcb.mjs";

// ---------------------------------------------------------------------------
// Evolucao: status, atendimento, CIAP-2 e prescricao estruturada
// ---------------------------------------------------------------------------

/** Status na API: so 'draft' e editavel; o resto (inclusive o legado 'signed') e 'finalized'. */
export const statusDaEvolucao = (row) => (row?.status === "draft" ? "draft" : "finalized");
export const evolucaoEditavel = (row) => statusDaEvolucao(row) === "draft";

/** Campos de status, emenda, atendimento e CIAP-2 da evolucao, no formato da API. */
export function camposDaEvolucao(row) {
  const status = statusDaEvolucao(row);
  return {
    ciap2Code: row.ciap2_code || "",
    ciap2Label: row.ciap2_label || "",
    // "finalized" e imutavel no prontuario; assinatura digital so no recurso de documentos.
    status,
    finalizedAt: status === "draft" ? null : row.finalized_at || row.signed_at || row.created_at || null,
    finalizedByUserId: row.finalized_by_user_id || null,
    parentNoteId: row.parent_note_id || null,
    amendmentReason: row.amendment_reason || "",
    encounterAt: row.encounter_at || null,
    encounterModality: row.encounter_modality || null,
    telemedicineAcknowledgedAt: row.telemedicine_acknowledged_at || null,
  };
}

export class ErroClinico extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const ISO_COM_FUSO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Data/hora e modalidade do atendimento (presencial ou telemedicina). Telemedicina exige a
 * ciencia do paciente ou responsavel (Res. CFM 2.314/2022). Sem data nem modalidade: tudo null.
 * Lanca ErroClinico 400 se vier invalido.
 */
export function clinicalEncounter(body, current = {}) {
  const rawDate = body.encounterAt === undefined ? current.encounter_at : body.encounterAt;
  const modality = (body.encounterModality === undefined ? current.encounter_modality : body.encounterModality) || null;
  if (!rawDate && !modality) return { at: null, modality: null, acknowledgedAt: null };
  const temFuso = typeof rawDate === "string" && ISO_COM_FUSO.test(rawDate);
  const ts = temFuso ? Date.parse(rawDate) : NaN;
  const dia = temFuso ? new Date(`${rawDate.slice(0, 10)}T00:00:00Z`) : new Date(NaN);
  if (!Number.isFinite(ts) || !Number.isFinite(dia.getTime()) || dia.toISOString().slice(0, 10) !== rawDate.slice(0, 10) || !["presencial", "telemedicina"].includes(modality)) {
    throw new ErroClinico("Informe uma data/hora com fuso e uma modalidade de atendimento válida.", "INVALID_ENCOUNTER");
  }
  const at = new Date(ts).toISOString();
  let acknowledgedAt = null;
  if (modality === "telemedicina") {
    if (body.telemedicineAcknowledged === true) acknowledgedAt = new Date().toISOString();
    else if (at === current.encounter_at && modality === current.encounter_modality) acknowledgedAt = current.telemedicine_acknowledged_at || null;
    if (!acknowledgedAt) {
      throw new ErroClinico("Registre a ciência do paciente ou responsável sobre o teleatendimento.", "TELEMEDICINE_ACKNOWLEDGMENT_REQUIRED");
    }
  }
  return { at, modality, acknowledgedAt };
}

export const sanitizeCiap2Code = (v) => String(v ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
export const sanitizeCiap2Label = (v) => String(v ?? "").trim().slice(0, 200);

/** Item de prescricao estruturada (DCB, classe da receita, justificativa de alerta ignorado). */
export function sanitizePrescriptionItems(raw) {
  if (!Array.isArray(raw)) return [];
  const t = (v, n) => String(v ?? "").trim().slice(0, n);
  return raw
    .map((item) => {
      const activeIngredient = t(item?.activeIngredient, 160);
      const rawType = String(item?.prescriptionType || "simples").trim();
      return {
        medication: t(item?.medication || item?.name || item?.drug || activeIngredient, 160),
        dcbCode: t(item?.dcbCode, 20),
        activeIngredient,
        concentration: t(item?.concentration, 60),
        pharmaceuticalForm: t(item?.pharmaceuticalForm, 60),
        dosage: t(item?.dosage, 120),
        route: t(item?.route, 40),
        frequency: t(item?.frequency, 120),
        duration: t(item?.duration, 120),
        quantity: t(item?.quantity, 60),
        continuousUse: Boolean(item?.continuousUse),
        prescriptionType: PRESCRIPTION_TYPES.has(rawType) ? rawType : "simples",
        anvisaList: t(item?.anvisaList, 60),
        notificationNumber: t(item?.notificationNumber, 40),
        instructions: t(item?.instructions, 300),
        overrideReason: t(item?.overrideReason, 300),
      };
    })
    .filter((item) => item.medication.length > 0)
    .slice(0, 30);
}

/**
 * Trilha da prescricao: alerta de CDS ignorado (com justificativa) e receita controlada.
 * Devolve a avaliacao regulatoria (Port. 344/98, RDC 471/2021) para a tela.
 */
export async function auditarPrescricao(db, req, { noteId, patientId, prescription, patientAddress = "", signerRegistry = "" }) {
  const overrides = prescription.filter((p) => p.overrideReason);
  if (overrides.length > 0) {
    await audit(db, req, "clinical_note.cds_override", { status: 201, meta: { noteId, patientId, count: overrides.length } });
  }
  const regulatory = evaluateControlledPrescription(prescription, {
    patientAddress,
    signerRegistry,
    clinicAddress: req.clinic?.address || "",
  });
  if (regulatory.primaryType !== "simples") {
    await audit(db, req, "clinical_note.controlled_prescription", {
      status: 201,
      meta: { noteId, patientId, primaryType: regulatory.primaryType, typesFound: regulatory.typesFound, missingFields: regulatory.missingFields },
    });
  }
  return regulatory;
}

const SELECT_NOTA = `
  SELECT n.*, pr.name AS professional_name, pr.role AS professional_role, pr.registry AS professional_registry
  FROM clinical_notes n
  LEFT JOIN professionals pr ON pr.id = n.professional_id AND pr.clinic_id = n.clinic_id
`;

// ---------------------------------------------------------------------------
// Quebra de vidro e listas clinicas da ficha
// ---------------------------------------------------------------------------

/**
 * Acesso de emergencia vigente do usuario ao paciente, ou null. A frente SEG (escopo do
 * profissional "own") usa esta funcao para liberar o paciente fora da carteira.
 */
export async function getActiveBreakGlass(h, clinicId, userId, patientId) {
  if (!userId || !patientId) return null;
  return (
    (await h.one(
      `SELECT * FROM break_glass_access
        WHERE clinic_id = ? AND user_id = ? AND patient_id = ? AND expires_at > ?
        ORDER BY expires_at DESC LIMIT 1`,
      [clinicId, userId, patientId, new Date().toISOString()],
    )) || null
  );
}

export const formatBreakGlass = (bg) =>
  bg ? { active: true, id: bg.id, reason: bg.reason, createdAt: bg.created_at, expiresAt: bg.expires_at } : null;

export function formatAllergy(a) {
  return {
    id: a.id,
    substance: a.substance,
    reaction: a.reaction || "",
    severity: a.severity || "moderada",
    status: a.status || "ativo",
    source: a.source || "profissional",
    recordedBy: a.recorded_by || "",
    recordedRegistry: a.recorded_registry || "",
    verifiedAt: a.verified_at,
    updatedAt: a.updated_at,
    updatedBy: a.updated_by || "",
  };
}

export function formatMedication(m) {
  return {
    id: m.id,
    name: m.name,
    dosage: m.dosage || "",
    frequency: m.frequency || "",
    route: m.route || "VO",
    status: m.status || "ativo",
    source: m.source || "profissional",
    recordedBy: m.recorded_by || "",
    recordedRegistry: m.recorded_registry || "",
    verifiedAt: m.verified_at,
    updatedAt: m.updated_at,
    updatedBy: m.updated_by || "",
  };
}

/** Alergias e remedios estruturados e o acesso de emergencia vigente, para a ficha 360. */
export async function extrasDaFicha(db, req, patientId) {
  const clinicId = req.clinic.id;
  const structuredAllergies = (
    await db.all(
      `SELECT * FROM patient_allergies WHERE clinic_id = ? AND patient_id = ?
        ORDER BY CASE status WHEN 'ativo' THEN 0 WHEN 'inativo' THEN 1 ELSE 2 END, verified_at DESC, id`,
      [clinicId, patientId],
    )
  ).map(formatAllergy);
  const structuredMedications = (
    await db.all(
      `SELECT * FROM patient_medications WHERE clinic_id = ? AND patient_id = ?
        ORDER BY CASE status WHEN 'ativo' THEN 0 WHEN 'suspenso' THEN 1 ELSE 2 END, verified_at DESC, id`,
      [clinicId, patientId],
    )
  ).map(formatMedication);
  const breakGlass = formatBreakGlass(await getActiveBreakGlass(db, clinicId, req.user?.id, patientId));
  return { structuredAllergies, structuredMedications, breakGlass };
}

// ---------------------------------------------------------------------------
// Consentimentos (LGPD)
// ---------------------------------------------------------------------------

export const CONSENT_CATEGORIES = new Set(["privacy_notice", "procedure", "communication_whatsapp", "communication_email", "ai_processing", "data_sharing"]);
const CONSENT_STATUSES = new Set(["granted", "revoked", "declined"]);
const CONSENT_LEGAL_BASES = new Set(["consent", "tutela_saude", "obrigacao_legal", "execucao_contrato"]);
const CONSENT_CHANNELS = new Set(["presencial", "triage_web", "whatsapp", "portal"]);
/** Versao do aviso de privacidade/termo em vigor (a pre-triagem publica registra esta). */
export const TERMO_VERSAO = "2026-12-06";

export function formatConsent(row) {
  return {
    id: row.id,
    patientId: row.patient_id,
    category: row.category,
    status: row.status,
    termVersion: row.term_version,
    legalBasis: row.legal_basis,
    scopeDetail: row.scope_detail || "",
    guardianName: row.guardian_name || "",
    guardianDocument: row.guardian_document || "",
    evidenceChannel: row.evidence_channel || "presencial",
    recordedBy: row.recorded_by || "",
    recordedAt: row.recorded_at,
    revocationReason: row.revocation_reason || "",
  };
}

// ---------------------------------------------------------------------------
// Certificados e documentos
// ---------------------------------------------------------------------------

const DOC_KINDS = new Set(["receita", "atestado", "guia", "relatorio"]);

export function formatUserCertificate(row) {
  if (!row) return null;
  const expired = row.valid_to ? Date.parse(row.valid_to) < Date.now() : false;
  return {
    id: row.id,
    label: row.label || row.common_name || "Certificado A1",
    provider: row.provider || "a1_pem",
    subject: row.subject || "",
    commonName: row.common_name || "",
    issuer: row.issuer || "",
    issuerCn: row.issuer_cn || "",
    serialNumber: row.serial_number || "",
    fingerprint256: row.fingerprint256 || "",
    validFrom: row.valid_from || "",
    validTo: row.valid_to || "",
    expired,
    isIcpBrasil: Boolean(row.is_icp_brasil),
    signatureAlg: row.signature_alg || "RSA-SHA256",
    active: Boolean(row.active) && !row.revoked_at,
    createdAt: row.created_at,
    revokedAt: row.revoked_at || null,
  };
}

const COLUNAS_CERTIFICADO =
  "id, label, provider, subject, common_name, issuer, issuer_cn, serial_number, fingerprint256, valid_from, valid_to, is_icp_brasil, signature_alg, active, created_at, revoked_at";

/** Caminho da conferencia publica (sem dado do paciente). */
export const caminhoDeVerificacao = (code) => `/api/public/verify-document/${encodeURIComponent(code)}`;

/** Codigo de verificacao: 64 bits aleatorios (enumerar nao acha documento). */
export function novoCodigoDeVerificacao() {
  const hex = crypto.randomBytes(8).toString("hex").toUpperCase();
  return `BL-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

/** Formato do codigo (o antigo PLS-XXXX-XXXX do original tambem e lido). */
export const CODIGO_VALIDO = /^(BL-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}|PLS-[0-9A-F]{4}-[0-9A-F]{4})$/;

export function formatClinicalDocument(row) {
  const check = verifyDocumentSignature({
    canonicalPayload: row.canonical_payload,
    sha256: row.sha256,
    signatureB64: row.signature_b64,
    signatureAlg: row.signature_alg,
    certPem: row.cert_pem,
  });
  return {
    id: row.id,
    noteId: row.note_id,
    kind: row.kind,
    verifyCode: row.verify_code,
    sha256: row.sha256,
    signerName: row.signer_name,
    signerRegistry: row.signer_registry,
    icpStatus: row.icp_status,
    cryptoSigned: check.signed,
    cryptoVerified: check.cryptoVerified,
    hashMatches: check.hashMatches,
    signatureScope: "canonical_note_payload",
    pdfSignature: "not_pades",
    signatureAlg: row.signature_alg || "",
    signedAt: row.signed_at || null,
    certificate: check.signed
      ? {
          subject: row.cert_subject || "",
          issuer: row.cert_issuer || "",
          serialNumber: row.cert_serial || "",
          fingerprint256: row.cert_fingerprint256 || "",
          isIcpBrasil: row.icp_status === "assinado_icp_brasil_a1",
        }
      : null,
    verifyPath: caminhoDeVerificacao(row.verify_code),
    notice: describeIcpNotice(row.icp_status, check.cryptoVerified),
    issuedAt: row.issued_at,
  };
}

/**
 * Conferencia publica: o minimo para quem recebeu o papel saber se e autentico. Nunca o
 * paciente, o conteudo, o id da clinica ou do documento; da clinica so o nome.
 */
export function formatVerificacaoPublica(row) {
  const check = verifyDocumentSignature({
    canonicalPayload: row.canonical_payload,
    sha256: row.sha256,
    signatureB64: row.signature_b64,
    signatureAlg: row.signature_alg,
    certPem: row.cert_pem,
  });
  const valid = check.signed ? check.cryptoVerified : check.hashMatches;
  return {
    valid,
    verifyCode: row.verify_code,
    kind: row.kind,
    clinicName: row.clinic_name || "",
    signerName: row.signer_name || "",
    signerRegistry: row.signer_registry || "",
    issuedAt: row.issued_at,
    signedAt: row.signed_at || null,
    sha256Prefix: String(row.sha256 || "").slice(0, 16),
    icpStatus: row.icp_status,
    cryptoSigned: check.signed,
    cryptoVerified: check.cryptoVerified,
    signatureScope: "canonical_note_payload",
    pdfSignature: "not_pades",
    signatureAlg: row.signature_alg || "",
    certificate: check.signed
      ? {
          subject: row.cert_subject || check.certMeta?.subject || "",
          issuer: row.cert_issuer || check.certMeta?.issuer || "",
          serialNumber: row.cert_serial || check.certMeta?.serialNumber || "",
          validTo: check.certMeta?.validTo || "",
          isIcpBrasil: row.icp_status === "assinado_icp_brasil_a1",
        }
      : null,
    notice: describeIcpNotice(row.icp_status, check.cryptoVerified),
  };
}

/** Conteudo canonico da evolucao que o selo e a assinatura cobrem (JSON estavel). */
export function payloadCanonico({ clinicId, note, kind, issuedAt, signerName, signerRegistry }) {
  return JSON.stringify({
    clinicId,
    noteId: note.id,
    kind,
    noteType: note.note_type,
    title: note.title,
    createdAt: note.created_at,
    finalizedAt: note.finalized_at || null,
    subjective: note.subjective,
    objective: note.objective,
    assessment: note.assessment,
    plan: note.plan,
    content: note.content,
    cidCode: note.cid_code,
    ciap2Code: note.ciap2_code || "",
    sigtapCode: note.sigtap_code,
    prescription: note.prescription_json,
    issuedAt,
    signerName,
    signerRegistry,
  });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const negar = (res, error, code = "FORBIDDEN") => res.status(403).json({ error, code });
const quem = (req) => String(req.user?.name || req.user?.email || "Equipe").slice(0, 120);

export function createProntuarioRouter(db) {
  const router = express.Router();
  router.use(createRequireAuth(db));
  router.use(createActiveClinicMiddleware(db));

  // [integracao] Escopo "propria carteira" (frente SEG) em todas as rotas de paciente deste router
  // (adendo, documentos, alergias, remedios, consentimentos). A quebra de vidro fica de fora: e ela
  // que libera o paciente fora da carteira. Paciente de outra clinica (ou inexistente) segue para o
  // 404 de cada rota.
  router.use("/patients/:id", async (req, res, next) => {
    if (req.path === "/break-glass") return next();
    const pat = await db.one("SELECT id FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [req.params.id, req.clinic.id]);
    const negado = pat ? await negacaoDoEscopo(db, req, pat.id) : null;
    if (negado) return res.status(negado.status).json(negado.body);
    return next();
  });

  const pacienteDaClinica = (req, id = req.params.id) =>
    db.one("SELECT id, name, address_json FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1", [id, req.clinic.id]);

  const registroDoProfissional = async (req) => {
    if (!req.professionalId) return "";
    const pr = await db.one("SELECT registry FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1", [req.professionalId, req.clinic.id]);
    return pr?.registry || "";
  };

  // ------------------------------------------------------------ Adendo / retificacao

  /**
   * POST /api/admin/patients/:id/notes/:noteId/amendments
   * Adendo ou retificacao (imutavel) de uma evolucao finalizada; a original nao muda.
   * Retificacao do faturamento SUS opcional: SIGTAP (qualquer pessoa clinica) e CID (so quem atende).
   */
  router.post("/patients/:id/notes/:noteId/amendments", async (req, res) => {
    const clinic = req.clinic;
    const body = req.body || {};
    if (body.professionalId && String(body.professionalId).trim() !== (req.professionalId || "")) {
      return negar(res, "O autor do adendo deve ser o profissional vinculado à sua sessão.", "NOTE_AUTHOR_MISMATCH");
    }
    const reason = String(body.reason ?? body.amendmentReason ?? "").trim().slice(0, 300);
    const content = String(body.content ?? "").trim().slice(0, 4000);
    const retSigtap = String(body.sigtapCode || "").replace(/\D/g, "");
    const retCid = String(body.cidCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const parent = await db.one("SELECT * FROM clinical_notes WHERE id = ? AND patient_id = ? AND clinic_id = ? LIMIT 1", [req.params.noteId, req.params.id, clinic.id]);
    if (!parent) return res.status(404).json({ error: "Evolução original não encontrada.", code: "NOT_FOUND" });
    if (evolucaoEditavel(parent)) {
      return res.status(409).json({ error: "Este registro ainda é rascunho: edite-o direto, sem adendo.", code: "NOTE_IS_DRAFT" });
    }
    if (reason.length < 3 || content.length < 3) {
      return res.status(400).json({ error: "Informe o motivo e o texto do adendo/retificação.", code: "INVALID_AMENDMENT" });
    }
    if (retSigtap && retSigtap.length !== 10) {
      return res.status(400).json({ error: "Procedimento SIGTAP da retificação precisa ter 10 números.", code: "INVALID_SIGTAP" });
    }
    if (retCid && !/^[A-Z]\d{2}[0-9A-Z]?$/.test(retCid)) {
      return res.status(400).json({ error: "CID da retificação inválido (ex.: I10, M545).", code: "INVALID_CID" });
    }
    if (retCid && !req.professionalId) {
      return negar(res, "Só o profissional pode retificar o CID (é diagnóstico). O faturamento pode corrigir o procedimento.", "CID_SO_PROFISSIONAL");
    }
    const author = req.professionalId
      ? await db.one("SELECT name FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1", [req.professionalId, clinic.id])
      : null;
    const authorName = String(author?.name || req.user?.name || "").trim().slice(0, 120);
    const noteId = makeId("note");
    const nowIso = new Date().toISOString();
    await db.run(
      `INSERT INTO clinical_notes (
         id, clinic_id, patient_id, appointment_id, professional_id, author_name, note_type, title,
         subjective, objective, assessment, plan, content, cid_code, cid_label, sigtap_code, sigtap_label,
         prescription_json, body_marks_json, status, finalized_at, finalized_by_user_id,
         parent_note_id, amendment_reason, created_at, encounter_at, encounter_modality, telemedicine_acknowledged_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'amendment', 'Adendo / Retificação', '', '', '', '', ?, ?, ?, ?, ?, '[]', '[]', 'finalized', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        noteId, clinic.id, parent.patient_id, parent.appointment_id || null, req.professionalId || null, authorName,
        content, retCid, retCid ? String(body.cidLabel || "").trim().slice(0, 250) : "",
        retSigtap, retSigtap ? String(body.sigtapLabel || "").trim().slice(0, 250) : "",
        nowIso, req.user?.id || null, parent.id, reason, nowIso,
        parent.encounter_at || null, parent.encounter_modality || null, parent.telemedicine_acknowledged_at || null,
      ],
    );
    await db.run("UPDATE patients SET updated_at = ? WHERE id = ? AND clinic_id = ?", [nowIso, parent.patient_id, clinic.id]);
    await audit(db, req, "clinical_note.amendment_created", {
      status: 201,
      meta: {
        patientId: parent.patient_id,
        parentNoteId: parent.id,
        amendmentId: noteId,
        ...(retSigtap ? { sigtapDe: parent.sigtap_code || "", sigtapPara: retSigtap } : {}),
        ...(retCid ? { cidDe: parent.cid_code || "", cidPara: retCid } : {}),
      },
    });
    const created = await db.one(`${SELECT_NOTA} WHERE n.id = ? AND n.clinic_id = ?`, [noteId, clinic.id]);
    return res.status(201).json({ note: formatarNota(created) });
  });

  // ------------------------------------------------------------ Certificado A1

  /** GET /api/admin/certificates/mine: os certificados da pessoa nesta clinica (nunca a chave). */
  router.get("/certificates/mine", async (req, res) => {
    const rows = await db.all(
      `SELECT ${COLUNAS_CERTIFICADO} FROM user_certificates WHERE user_id = ? AND clinic_id = ? ORDER BY active DESC, created_at DESC LIMIT 20`,
      [req.user.id, req.clinic.id],
    );
    const certificates = rows.map(formatUserCertificate);
    return res.json({
      active: certificates.find((c) => c.active && !c.expired) || null,
      certificates,
      providers: getSignerProvidersCatalog(),
    });
  });

  /**
   * POST /api/admin/certificates/mine
   * Instala o A1 (PEM + chave PKCS#8/RSA/EC, com ou sem senha): confere o par e a vigencia,
   * cifra a chave pelo cofre (v2, chave da clinica) e desativa o anterior. A senha nao e guardada.
   */
  router.post("/certificates/mine", async (req, res) => {
    const clinic = req.clinic;
    const certPem = String(req.body?.certPem || "").trim();
    const keyPem = String(req.body?.keyPem || "").trim();
    const passphrase = String(req.body?.passphrase || "");
    const label = String(req.body?.label || "").trim().slice(0, 120);
    if (certPem.length > 20_000 || keyPem.length > 20_000) {
      return res.status(400).json({ error: "Arquivo do certificado grande demais.", code: "CERT_TOO_LARGE" });
    }
    let validado;
    try {
      validado = validateCertificateAndKey({ certPem, keyPem, passphrase });
    } catch (err) {
      if (err instanceof IcpError) return res.status(err.status || 400).json({ error: err.message, code: err.code });
      return res.status(400).json({ error: "Não foi possível instalar o certificado digital.", code: "CERT_INSTALL_ERROR" });
    }
    const { meta, normalizedCertPem, normalizedKeyPem } = validado;
    const certId = makeId("crt");
    const now = new Date().toISOString();
    const keyPemEnc = encryptSecret(normalizedKeyPem, { clinicId: clinic.id });
    await db.tx(async (tx) => {
      // Um ativo por pessoa e clinica: duas instalacoes juntas nao deixam dois ativos.
      await lockResource(tx, "certificado-usuario", `${clinic.id}:${req.user.id}`);
      await tx.run(
        "UPDATE user_certificates SET active = 0, revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ? AND clinic_id = ? AND active = 1",
        [now, req.user.id, clinic.id],
      );
      await tx.run(
        `INSERT INTO user_certificates (
           id, clinic_id, user_id, label, provider, subject, common_name, issuer, issuer_cn, serial_number,
           fingerprint256, valid_from, valid_to, is_icp_brasil, signature_alg, cert_pem, key_pem_enc, active, created_at
         ) VALUES (?, ?, ?, ?, 'a1_pem', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, ?)`,
        [
          certId, clinic.id, req.user.id, label || meta.commonName || "Certificado A1", meta.subject, meta.commonName,
          meta.issuer, meta.issuerCn, meta.serialNumber, meta.fingerprint256, meta.validFrom, meta.validTo,
          meta.signatureAlg, normalizedCertPem, keyPemEnc, now,
        ],
      );
    });
    await audit(db, req, "certificate.installed", {
      status: 201,
      meta: { certId, serialNumber: meta.serialNumber, issuerLooksIcpBrasil: Boolean(meta.issuerLooksIcpBrasil), validTo: meta.validTo },
    });
    const created = await db.one(`SELECT ${COLUNAS_CERTIFICADO} FROM user_certificates WHERE id = ? AND clinic_id = ?`, [certId, clinic.id]);
    return res.status(201).json({ certificate: formatUserCertificate(created) });
  });

  /** DELETE /api/admin/certificates/mine/:certId: revoga sem apagar (assinaturas antigas seguem verificaveis). */
  router.delete("/certificates/mine/:certId", async (req, res) => {
    const clinic = req.clinic;
    const existing = await db.one("SELECT id, serial_number FROM user_certificates WHERE id = ? AND user_id = ? AND clinic_id = ? LIMIT 1", [
      req.params.certId, req.user.id, clinic.id,
    ]);
    if (!existing) return res.status(404).json({ error: "Certificado não encontrado.", code: "NOT_FOUND" });
    const now = new Date().toISOString();
    await db.run("UPDATE user_certificates SET active = 0, revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND user_id = ? AND clinic_id = ?", [
      now, existing.id, req.user.id, clinic.id,
    ]);
    await audit(db, req, "certificate.revoked", { status: 200, meta: { certId: existing.id, serialNumber: existing.serial_number } });
    return res.json({ ok: true, id: existing.id, revokedAt: now });
  });

  // ------------------------------------------------------------ Documentos clinicos

  /** GET /api/admin/patients/:id/notes/:noteId/documents: selos e assinaturas da evolucao, conferidos ao vivo. */
  router.get("/patients/:id/notes/:noteId/documents", async (req, res) => {
    const note = await db.one("SELECT id FROM clinical_notes WHERE id = ? AND patient_id = ? AND clinic_id = ? LIMIT 1", [
      req.params.noteId, req.params.id, req.clinic.id,
    ]);
    if (!note) return res.status(404).json({ error: "Evolução não encontrada.", code: "NOT_FOUND" });
    const rows = await db.all(
      "SELECT * FROM clinical_documents WHERE note_id = ? AND patient_id = ? AND clinic_id = ? ORDER BY issued_at DESC LIMIT 30",
      [note.id, req.params.id, req.clinic.id],
    );
    return res.json({ documents: rows.map(formatClinicalDocument) });
  });

  /**
   * POST /api/admin/patients/:id/notes/:noteId/documents
   * Selo SHA-256 do conteudo canonico da evolucao finalizada e, se quem emite e o autor e tem A1
   * ativo, a assinatura digital. Quem nao e o autor so sela (nunca assina pelo outro).
   */
  router.post("/patients/:id/notes/:noteId/documents", async (req, res) => {
    const clinic = req.clinic;
    const note = await db.one(
      `${SELECT_NOTA} WHERE n.id = ? AND n.patient_id = ? AND n.clinic_id = ? LIMIT 1`,
      [req.params.noteId, req.params.id, clinic.id],
    );
    if (!note) return res.status(404).json({ error: "Evolução não encontrada.", code: "NOT_FOUND" });
    if (evolucaoEditavel(note)) {
      return res.status(409).json({ error: "Finalize a evolução antes de emitir o documento.", code: "NOTE_NOT_FINALIZED" });
    }
    const kind = DOC_KINDS.has(String(req.body?.kind || "")) ? String(req.body.kind) : "relatorio";
    const issuedAt = new Date().toISOString();
    const signerName = note.professional_name || note.author_name || req.user?.name || "Profissional";
    const signerRegistry = note.signed_by_registry || note.professional_registry || "";
    const canonical = payloadCanonico({ clinicId: clinic.id, note, kind, issuedAt, signerName, signerRegistry });

    // Autor: o profissional da evolucao e o da sessao; evolucao sem profissional, quem finalizou.
    const ehAutor = note.professional_id
      ? Boolean(req.professionalId) && note.professional_id === req.professionalId
      : Boolean(note.finalized_by_user_id) && note.finalized_by_user_id === req.user?.id;

    const doc = {
      sha256: crypto.createHash("sha256").update(canonical, "utf8").digest("hex"),
      icpStatus: "pendente_icp_brasil",
      signatureB64: "",
      signatureAlg: "",
      certId: null,
      certSubject: "",
      certIssuer: "",
      certSerial: "",
      certFingerprint256: "",
      certPem: "",
      signedAt: null,
    };
    let signatureSkipped = null;
    if (req.body?.signWithCertificate !== false) {
      const activeCert = await db.one(
        "SELECT * FROM user_certificates WHERE user_id = ? AND clinic_id = ? AND active = 1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1",
        [req.user.id, clinic.id],
      );
      if (activeCert && !ehAutor) signatureSkipped = "NOT_AUTHOR";
      if (activeCert && ehAutor) {
        const keyPem = decryptSecret(activeCert.key_pem_enc, { clinicId: clinic.id });
        if (!keyPem) {
          return res.status(500).json({ error: "Não foi possível abrir a chave cifrada do certificado A1. Reinstale o certificado em Meu perfil.", code: "CERT_KEY_UNREADABLE" });
        }
        try {
          const signed = signCanonicalPayload({ canonicalPayload: canonical, certPem: activeCert.cert_pem, keyPem });
          Object.assign(doc, {
            sha256: signed.sha256,
            signatureB64: signed.signatureB64,
            signatureAlg: signed.signatureAlg,
            icpStatus: signed.icpStatus,
            certId: activeCert.id,
            certSubject: signed.meta.subject,
            certIssuer: signed.meta.issuer,
            certSerial: signed.meta.serialNumber,
            certFingerprint256: signed.meta.fingerprint256,
            certPem: activeCert.cert_pem,
            signedAt: issuedAt,
          });
        } catch (err) {
          if (err instanceof IcpError) return res.status(err.status || 400).json({ error: err.message, code: err.code });
          throw err;
        }
      }
    }

    const docId = makeId("doc");
    let verifyCode = "";
    for (let tentativa = 0; tentativa < 5 && !verifyCode; tentativa += 1) {
      const code = novoCodigoDeVerificacao();
      const g = await db.run(
        `INSERT INTO clinical_documents (
           id, clinic_id, patient_id, note_id, kind, verify_code, sha256, signer_name, signer_registry, icp_status, issued_at,
           canonical_payload, signature_b64, signature_alg, cert_id, cert_subject, cert_issuer, cert_serial, cert_fingerprint256,
           cert_pem, signed_at, issued_by_user_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (verify_code) DO NOTHING`,
        [
          docId, clinic.id, note.patient_id, note.id, kind, code, doc.sha256, signerName, signerRegistry, doc.icpStatus, issuedAt,
          canonical, doc.signatureB64, doc.signatureAlg, doc.certId, doc.certSubject, doc.certIssuer, doc.certSerial,
          doc.certFingerprint256, doc.certPem, doc.signedAt, req.user?.id || null,
        ],
      );
      if (g.changes) verifyCode = code;
    }
    if (!verifyCode) throw new Error("nao consegui um codigo de verificacao livre");

    const rxRegulatory = kind === "receita"
      ? evaluateControlledPrescription(safeJsonParse(note.prescription_json, []), { signerRegistry, clinicAddress: clinic.address || "" })
      : null;
    await audit(db, req, doc.signatureB64 ? "clinical_document.signed" : "clinical_document.sealed", {
      status: 201,
      meta: {
        docId, patientId: note.patient_id, noteId: note.id, kind, verifyCode, icpStatus: doc.icpStatus, certId: doc.certId,
        ...(signatureSkipped ? { signatureSkipped } : {}),
        ...(rxRegulatory ? { prescriptionType: rxRegulatory.primaryType } : {}),
      },
    });
    const row = await db.one("SELECT * FROM clinical_documents WHERE id = ? AND clinic_id = ?", [docId, clinic.id]);
    return res.status(201).json({ document: { ...formatClinicalDocument(row), ...(signatureSkipped ? { signatureSkipped } : {}) }, regulatory: rxRegulatory });
  });

  // ------------------------------------------------------------ Alergias e remedios

  const resumoAlergias = async (tx, clinicId, patientId, nowIso) => {
    const ativas = await tx.all("SELECT substance, severity FROM patient_allergies WHERE clinic_id = ? AND patient_id = ? AND status = 'ativo' ORDER BY verified_at DESC, id", [clinicId, patientId]);
    const resumo = ativas.map((a) => (a.severity === "grave" ? `${a.substance} (grave)` : a.substance)).join("; ").slice(0, 400);
    await tx.run("UPDATE patients SET allergies = ?, updated_at = ? WHERE id = ? AND clinic_id = ?", [resumo, nowIso, patientId, clinicId]);
  };
  const resumoRemedios = async (tx, clinicId, patientId, nowIso) => {
    const ativos = await tx.all("SELECT name, dosage FROM patient_medications WHERE clinic_id = ? AND patient_id = ? AND status = 'ativo' ORDER BY verified_at DESC, id", [clinicId, patientId]);
    const resumo = ativos.map((m) => (m.dosage ? `${m.name} ${m.dosage}` : m.name)).join("; ").slice(0, 400);
    await tx.run("UPDATE patients SET medications = ?, updated_at = ? WHERE id = ? AND clinic_id = ?", [resumo, nowIso, patientId, clinicId]);
  };
  const SEVERIDADES = new Set(["leve", "moderada", "grave"]);
  const ORIGENS = new Set(["profissional", "paciente", "triagem"]);

  /** POST /api/admin/patients/:id/allergies */
  router.post("/patients/:id/allergies", async (req, res) => {
    if (!hasClinicalAccess(req)) return negar(res, "Apenas a equipe clínica registra alergias.");
    const clinic = req.clinic;
    const body = req.body || {};
    const substance = String(body.substance || "").trim().slice(0, 140);
    if (substance.length < 2) return res.status(400).json({ error: "Informe a substância da alergia.", code: "INVALID_SUBSTANCE" });
    const patient = await pacienteDaClinica(req);
    if (!patient) return res.status(404).json({ error: "Paciente não encontrado.", code: "NOT_FOUND" });
    const reaction = String(body.reaction || "").trim().slice(0, 240);
    const severity = SEVERIDADES.has(String(body.severity || "")) ? String(body.severity) : "moderada";
    const source = ORIGENS.has(String(body.source || "")) ? String(body.source) : "profissional";
    const nowIso = new Date().toISOString();
    const id = makeId("alg");
    const author = quem(req);
    const reg = await registroDoProfissional(req);
    await db.tx(async (tx) => {
      // O resumo do paciente e refeito da lista: uma escrita por vez por paciente (D20).
      await lockResource(tx, "paciente-lista-clinica", `${clinic.id}:${patient.id}`);
      await tx.run(
        `INSERT INTO patient_allergies (id, clinic_id, patient_id, substance, reaction, severity, status, source, recorded_by, recorded_registry, verified_at, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, 'ativo', ?, ?, ?, ?, ?, ?)`,
        [id, clinic.id, patient.id, substance, reaction, severity, source, author, reg, nowIso, nowIso, author],
      );
      await resumoAlergias(tx, clinic.id, patient.id, nowIso);
    });
    await audit(db, req, "patient.allergy_recorded", { status: 201, meta: { patientId: patient.id, allergyId: id, severity } });
    const row = await db.one("SELECT * FROM patient_allergies WHERE id = ? AND clinic_id = ?", [id, clinic.id]);
    return res.status(201).json({ allergy: formatAllergy(row) });
  });

  /** PATCH /api/admin/patients/:id/allergies/:allergyId (status, gravidade, reacao, reverificar) */
  router.patch("/patients/:id/allergies/:allergyId", async (req, res) => {
    if (!hasClinicalAccess(req)) return negar(res, "Apenas a equipe clínica altera alergias.");
    const clinic = req.clinic;
    const body = req.body || {};
    const nowIso = new Date().toISOString();
    const author = quem(req);
    const out = await db.tx(async (tx) => {
      await lockResource(tx, "paciente-lista-clinica", `${clinic.id}:${req.params.id}`);
      const cur = await tx.one(`SELECT * FROM patient_allergies WHERE id = ? AND patient_id = ? AND clinic_id = ? LIMIT 1${forNoKeyUpdate(tx)}`, [
        req.params.allergyId, req.params.id, clinic.id,
      ]);
      if (!cur) return null;
      const status = ["ativo", "inativo", "descartado"].includes(String(body.status || "")) ? String(body.status) : cur.status;
      const severity = SEVERIDADES.has(String(body.severity || "")) ? String(body.severity) : cur.severity;
      const reaction = body.reaction !== undefined ? String(body.reaction).trim().slice(0, 240) : cur.reaction;
      const verifiedAt = body.verify ? nowIso : cur.verified_at;
      await tx.run("UPDATE patient_allergies SET status = ?, severity = ?, reaction = ?, verified_at = ?, updated_at = ?, updated_by = ? WHERE id = ? AND clinic_id = ?", [
        status, severity, reaction, verifiedAt, nowIso, author, cur.id, clinic.id,
      ]);
      await resumoAlergias(tx, clinic.id, cur.patient_id, nowIso);
      return { id: cur.id, patientId: cur.patient_id, status };
    });
    if (!out) return res.status(404).json({ error: "Registro de alergia não encontrado.", code: "NOT_FOUND" });
    await audit(db, req, "patient.allergy_updated", { status: 200, meta: { patientId: out.patientId, allergyId: out.id, status: out.status } });
    return res.json({ allergy: formatAllergy(await db.one("SELECT * FROM patient_allergies WHERE id = ? AND clinic_id = ?", [out.id, clinic.id])) });
  });

  /** POST /api/admin/patients/:id/medications */
  router.post("/patients/:id/medications", async (req, res) => {
    if (!hasClinicalAccess(req)) return negar(res, "Apenas a equipe clínica registra medicamentos em uso.");
    const clinic = req.clinic;
    const body = req.body || {};
    const name = String(body.name || "").trim().slice(0, 160);
    if (name.length < 2) return res.status(400).json({ error: "Informe o nome do medicamento.", code: "INVALID_MEDICATION" });
    const patient = await pacienteDaClinica(req);
    if (!patient) return res.status(404).json({ error: "Paciente não encontrado.", code: "NOT_FOUND" });
    const dosage = String(body.dosage || "").trim().slice(0, 80);
    const frequency = String(body.frequency || "").trim().slice(0, 80);
    const route = String(body.route || "VO").trim().slice(0, 40) || "VO";
    const source = ORIGENS.has(String(body.source || "")) ? String(body.source) : "profissional";
    const nowIso = new Date().toISOString();
    const id = makeId("med");
    const author = quem(req);
    const reg = await registroDoProfissional(req);
    await db.tx(async (tx) => {
      await lockResource(tx, "paciente-lista-clinica", `${clinic.id}:${patient.id}`);
      await tx.run(
        `INSERT INTO patient_medications (id, clinic_id, patient_id, name, dosage, frequency, route, status, source, recorded_by, recorded_registry, verified_at, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ativo', ?, ?, ?, ?, ?, ?)`,
        [id, clinic.id, patient.id, name, dosage, frequency, route, source, author, reg, nowIso, nowIso, author],
      );
      await resumoRemedios(tx, clinic.id, patient.id, nowIso);
    });
    await audit(db, req, "patient.medication_recorded", { status: 201, meta: { patientId: patient.id, medicationId: id } });
    const row = await db.one("SELECT * FROM patient_medications WHERE id = ? AND clinic_id = ?", [id, clinic.id]);
    return res.status(201).json({ medication: formatMedication(row) });
  });

  /** PATCH /api/admin/patients/:id/medications/:medId (status, dose, frequencia, reverificar) */
  router.patch("/patients/:id/medications/:medId", async (req, res) => {
    if (!hasClinicalAccess(req)) return negar(res, "Apenas a equipe clínica altera medicamentos em uso.");
    const clinic = req.clinic;
    const body = req.body || {};
    const nowIso = new Date().toISOString();
    const author = quem(req);
    const out = await db.tx(async (tx) => {
      await lockResource(tx, "paciente-lista-clinica", `${clinic.id}:${req.params.id}`);
      const cur = await tx.one(`SELECT * FROM patient_medications WHERE id = ? AND patient_id = ? AND clinic_id = ? LIMIT 1${forNoKeyUpdate(tx)}`, [
        req.params.medId, req.params.id, clinic.id,
      ]);
      if (!cur) return null;
      const status = ["ativo", "suspenso", "concluido"].includes(String(body.status || "")) ? String(body.status) : cur.status;
      const dosage = body.dosage !== undefined ? String(body.dosage).trim().slice(0, 80) : cur.dosage;
      const frequency = body.frequency !== undefined ? String(body.frequency).trim().slice(0, 80) : cur.frequency;
      const verifiedAt = body.verify ? nowIso : cur.verified_at;
      await tx.run("UPDATE patient_medications SET status = ?, dosage = ?, frequency = ?, verified_at = ?, updated_at = ?, updated_by = ? WHERE id = ? AND clinic_id = ?", [
        status, dosage, frequency, verifiedAt, nowIso, author, cur.id, clinic.id,
      ]);
      await resumoRemedios(tx, clinic.id, cur.patient_id, nowIso);
      return { id: cur.id, patientId: cur.patient_id, status };
    });
    if (!out) return res.status(404).json({ error: "Medicamento não encontrado.", code: "NOT_FOUND" });
    await audit(db, req, "patient.medication_updated", { status: 200, meta: { patientId: out.patientId, medicationId: out.id, status: out.status } });
    return res.json({ medication: formatMedication(await db.one("SELECT * FROM patient_medications WHERE id = ? AND clinic_id = ?", [out.id, clinic.id])) });
  });

  // ------------------------------------------------------------ Consentimentos

  /** GET /api/admin/patients/:id/consents: historico (append-only) e o vigente por categoria. */
  router.get("/patients/:id/consents", async (req, res) => {
    const pat = await pacienteDaClinica(req);
    if (!pat) return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    const items = (
      await db.all("SELECT * FROM patient_consents WHERE clinic_id = ? AND patient_id = ? ORDER BY recorded_at DESC, id DESC", [req.clinic.id, pat.id])
    ).map(formatConsent);
    const latestByCategory = {};
    for (const item of items) if (!latestByCategory[item.category]) latestByCategory[item.category] = item;
    return res.json({ items, latestByCategory, termVersion: TERMO_VERSAO });
  });

  /** POST /api/admin/patients/:id/consents: novo evento de consentimento, ciencia ou revogacao. */
  router.post("/patients/:id/consents", async (req, res) => {
    const body = req.body || {};
    const category = String(body.category || "").trim();
    const status = String(body.status || "").trim();
    const legalBasis = String(body.legalBasis || (category === "privacy_notice" ? "tutela_saude" : "consent")).trim();
    const evidenceChannel = String(body.evidenceChannel || "presencial").trim();
    const termVersion = String(body.termVersion || TERMO_VERSAO).trim().slice(0, 40) || TERMO_VERSAO;
    const scopeDetail = String(body.scopeDetail || "").trim().slice(0, 300);
    if (!CONSENT_CATEGORIES.has(category)) return res.status(400).json({ error: "Categoria de consentimento inválida.", code: "INVALID_CONSENT_CATEGORY" });
    if (!CONSENT_STATUSES.has(status)) return res.status(400).json({ error: "Status de consentimento inválido. Use granted, revoked ou declined.", code: "INVALID_CONSENT_STATUS" });
    if (!CONSENT_LEGAL_BASES.has(legalBasis)) return res.status(400).json({ error: "Base legal inválida.", code: "INVALID_LEGAL_BASIS" });
    if (!CONSENT_CHANNELS.has(evidenceChannel)) return res.status(400).json({ error: "Canal de evidência inválido.", code: "INVALID_EVIDENCE_CHANNEL" });
    if (category === "procedure" && scopeDetail.length < 3) {
      return res.status(400).json({ error: "Informe o procedimento específico para o consentimento informado.", code: "SCOPE_DETAIL_REQUIRED" });
    }
    const pat = await pacienteDaClinica(req);
    if (!pat) return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    const id = makeId("cst");
    const recordedAt = new Date().toISOString();
    await db.run(
      `INSERT INTO patient_consents (
         id, clinic_id, patient_id, category, status, term_version, legal_basis, scope_detail,
         guardian_name, guardian_document, evidence_channel, recorded_by, recorded_at, revocation_reason
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, req.clinic.id, pat.id, category, status, termVersion, legalBasis, scopeDetail,
        String(body.guardianName || "").trim().slice(0, 140),
        String(body.guardianDocument || "").replace(/\D/g, "").slice(0, 14),
        evidenceChannel, quem(req), recordedAt,
        String(body.revocationReason || "").trim().slice(0, 300),
      ],
    );
    await audit(db, req, "patient.consent_recorded", { status: 201, meta: { consentId: id, patientId: pat.id, category, status, legalBasis, termVersion } });
    return res.status(201).json({ consent: formatConsent(await db.one("SELECT * FROM patient_consents WHERE id = ? AND clinic_id = ?", [id, req.clinic.id])) });
  });

  // ------------------------------------------------------------ Quebra de vidro

  /**
   * POST /api/admin/patients/:id/break-glass
   * Acesso de emergencia (1 a 24 h, padrao 4) a paciente fora da carteira, com justificativa
   * clinica; sempre na trilha de auditoria.
   */
  router.post("/patients/:id/break-glass", async (req, res) => {
    if (!hasClinicalAccess(req)) return negar(res, "Acesso emergencial restrito à equipe clínica.");
    const reason = String(req.body?.reason || "").trim().slice(0, 500);
    if (reason.length < 10) {
      return res.status(400).json({ error: "Informe justificativa clínica com pelo menos 10 caracteres para o acesso emergencial.", code: "REASON_REQUIRED" });
    }
    const pat = await pacienteDaClinica(req);
    if (!pat) return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    const hours = Math.min(24, Math.max(1, Math.floor(Number(req.body?.durationHours)) || 4));
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + hours * 3_600_000).toISOString();
    const id = makeId("bgl");
    await db.run(
      "INSERT INTO break_glass_access (id, clinic_id, user_id, professional_id, patient_id, reason, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [id, req.clinic.id, req.user.id, req.professionalId || null, pat.id, reason, createdAt, expiresAt],
    );
    await audit(db, req, "patient.break_glass", {
      status: 201,
      meta: { breakGlassId: id, patientId: pat.id, professionalId: req.professionalId || null, reason, expiresAt },
    });
    return res.status(201).json({ breakGlass: { id, patientId: pat.id, reason, createdAt, expiresAt, durationHours: hours } });
  });

  // ------------------------------------------------------------ DCB

  /** GET /api/admin/dcb/search?q=: principio ativo (DCB/ANVISA) e classe da receita. Catalogo global. */
  router.get("/dcb/search", (req, res) => {
    if (!hasClinicalAccess(req)) return negar(res, "A busca de medicamentos é da equipe clínica.");
    const q = String(req.query?.q || "").trim().slice(0, 80);
    return res.json({
      items: searchDcbCatalog(q, Number(req.query?.limit) || 15),
      types: PRESCRIPTION_TYPE_META,
      notice: "Catálogo inicial de apoio baseado na DCB/ANVISA e Portaria SVS/MS 344/1998. Exige homologação do Responsável Técnico.",
    });
  });

  return router;
}

/** Nota no formato da API (o mesmo do routes-admin, com os campos desta frente). */
function formatarNota(row) {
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
    ...camposDaEvolucao(row),
    createdAt: row.created_at,
  };
}

