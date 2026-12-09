// Escopo do profissional (frente SEG, porte do projeto original: `clinics.professional_scope`).
// 'clinic' (padrao): quem atende ve todos os pacientes da clinica. 'own': quem SO tem o acesso de
// profissional (sem gestao, recepcao nem enfermagem) ve so os pacientes que ja atendeu ou tem na
// agenda (consulta ou evolucao dele), mais os liberados por acesso de emergencia (quebra de vidro)
// ainda valido.
//
// A quebra de vidro (`break_glass_access` e a rota POST /patients/:id/break-glass) e da frente
// PRONT: aqui ela e lida de forma defensiva. Sem a tabela, ninguem tem acesso de emergencia e o
// escopo vale do mesmo jeito.
import { audit } from "./security.mjs";

/** @type {WeakMap<object, boolean>} */
const temTabelaPorDb = new WeakMap();

/**
 * A tabela da quebra de vidro existe neste banco? (cache por banco; o esquema so muda por
 * migracao, antes de o app subir)
 * @param {import("./data/types.mjs").Db} db
 */
export async function temQuebraDeVidro(db) {
  let tem = temTabelaPorDb.get(db);
  if (tem === undefined) {
    const r = await db.one("SELECT to_regclass('public.break_glass_access') IS NOT NULL AS ok");
    tem = Boolean(r?.ok);
    temTabelaPorDb.set(db, tem);
  }
  return tem;
}

/** O pedido e de um profissional preso a propria carteira? */
export function isRestrictedToOwnProfessional(req) {
  if (req.clinic?.professional_scope !== "own") return false;
  if (!req.professionalId) return false;
  const a = req.clinicAccesses || new Set();
  if (a.has("gestao") || a.has("recepcao") || a.has("enfermagem")) return false;
  return a.has("profissional");
}

/**
 * Acesso de emergencia valido da pessoa ao paciente, ou null.
 * @param {import("./data/types.mjs").Db} db
 */
export async function getActiveBreakGlass(db, clinicId, userId, patientId) {
  if (!userId || !patientId || !(await temQuebraDeVidro(db))) return null;
  return (
    (await db.one(
      "SELECT * FROM break_glass_access WHERE clinic_id = ? AND user_id = ? AND patient_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
      [clinicId, userId, patientId, new Date().toISOString()],
    )) || null
  );
}

/**
 * O paciente e da carteira do profissional (consulta ou evolucao dele nesta clinica)?
 * @param {import("./data/types.mjs").Db} db
 */
export async function professionalCanAccessPatient(db, clinicId, professionalId, patientId) {
  if (!professionalId || !patientId) return false;
  const r = await db.one(
    `SELECT 1 AS ok WHERE EXISTS (SELECT 1 FROM appointments WHERE clinic_id = ? AND professional_id = ? AND patient_id = ?)
        OR EXISTS (SELECT 1 FROM clinical_notes WHERE clinic_id = ? AND professional_id = ? AND patient_id = ?)`,
    [clinicId, professionalId, patientId, clinicId, professionalId, patientId],
  );
  return Boolean(r);
}

/**
 * Nega o paciente fora da carteira (null = pode). Com acesso de emergencia valido, libera e
 * registra a leitura na trilha.
 * @param {import("./data/types.mjs").Db} db
 * @param {any} req
 * @param {string} patientId
 * @returns {Promise<null | {status: number, body: Record<string, any>}>}
 */
export async function negacaoDoEscopo(db, req, patientId) {
  if (!isRestrictedToOwnProfessional(req) || !patientId) return null;
  const clinicId = req.clinic.id;
  if (await professionalCanAccessPatient(db, clinicId, req.professionalId, patientId)) return null;
  const bg = await getActiveBreakGlass(db, clinicId, req.user?.id, patientId);
  if (bg) {
    await audit(db, req, "patient.read_break_glass", { status: 200, meta: { patientId, breakGlassId: bg.id, expiresAt: bg.expires_at } });
    return null;
  }
  await audit(db, req, "patient.read_denied_scope", { status: 403, meta: { patientId, professionalId: req.professionalId } });
  return {
    status: 403,
    body: {
      error: "Paciente fora da sua carteira. Peça o acesso de emergência, com a justificativa, se precisar.",
      code: "PROFESSIONAL_SCOPE_RESTRICTED",
      breakGlassAvailable: await temQuebraDeVidro(db),
    },
  };
}

/**
 * Filtro SQL da lista de pacientes (alias `p`) para o profissional preso a carteira, ou null.
 * @param {import("./data/types.mjs").Db} db
 * @returns {Promise<null | {sql: string, params: any[]}>}
 */
export async function filtroEscopoPacientes(db, req, alias = "p") {
  if (!isRestrictedToOwnProfessional(req)) return null;
  const partes = [
    `EXISTS (SELECT 1 FROM appointments ea WHERE ea.clinic_id = ${alias}.clinic_id AND ea.patient_id = ${alias}.id AND ea.professional_id = ?)`,
    `EXISTS (SELECT 1 FROM clinical_notes en WHERE en.clinic_id = ${alias}.clinic_id AND en.patient_id = ${alias}.id AND en.professional_id = ?)`,
  ];
  const params = [req.professionalId, req.professionalId];
  if (await temQuebraDeVidro(db)) {
    partes.push(`EXISTS (SELECT 1 FROM break_glass_access bg WHERE bg.clinic_id = ${alias}.clinic_id AND bg.user_id = ? AND bg.patient_id = ${alias}.id AND bg.expires_at > ?)`);
    params.push(req.user?.id || "", new Date().toISOString());
  }
  return { sql: `(${partes.join(" OR ")})`, params };
}

/**
 * Filtro SQL da agenda (alias `a`): as consultas do proprio profissional, mais as de pacientes
 * com acesso de emergencia valido. Null quando nao ha restricao.
 * @param {import("./data/types.mjs").Db} db
 * @returns {Promise<null | {sql: string, params: any[]}>}
 */
export async function filtroEscopoConsultas(db, req, alias = "a") {
  if (!isRestrictedToOwnProfessional(req)) return null;
  if (!(await temQuebraDeVidro(db))) return { sql: `${alias}.professional_id = ?`, params: [req.professionalId] };
  return {
    sql: `(${alias}.professional_id = ? OR EXISTS (SELECT 1 FROM break_glass_access bg WHERE bg.clinic_id = ${alias}.clinic_id AND bg.user_id = ? AND bg.patient_id = ${alias}.patient_id AND bg.expires_at > ?))`,
    params: [req.professionalId, req.user?.id || "", new Date().toISOString()],
  };
}

/**
 * Consulta de outro profissional para quem esta preso a carteira (null = pode): so a propria, ou a
 * de paciente com acesso de emergencia valido.
 * @param {import("./data/types.mjs").Db} db
 * @param {any} req
 * @param {{professional_id?: string|null, patient_id?: string|null}} consulta
 */
export async function negacaoDaConsulta(db, req, consulta) {
  if (!isRestrictedToOwnProfessional(req) || consulta.professional_id === req.professionalId) return null;
  if (consulta.patient_id && (await getActiveBreakGlass(db, req.clinic.id, req.user?.id, consulta.patient_id))) return null;
  return {
    status: 403,
    body: {
      error: "Você vê só a sua agenda nesta clínica.",
      code: "PROFESSIONAL_SCOPE_RESTRICTED",
      breakGlassAvailable: Boolean(consulta.patient_id) && (await temQuebraDeVidro(db)),
    },
  };
}
