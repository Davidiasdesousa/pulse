// Identificacao do paciente (frente PRONT, porte do projeto original): sexo, CNS, nome da mae,
// nome social, raca/cor, nacionalidade, endereco e contato de emergencia. Cadastro (a recepcao
// le e grava), nao dado clinico.
import { safeJsonParse } from "./db.mjs";
import { normalizeCns } from "./cns.mjs";

const SEXOS = new Set(["M", "F", "O", "I"]);
const RACAS = new Set(["01", "02", "03", "04", "05", "99"]);
const UFS = new Set([
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS",
  "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO",
]);

export const ENDERECO_VAZIO = Object.freeze({ cep: "", street: "", number: "", complement: "", neighborhood: "", city: "", cityIbge: "", state: "" });
export const CONTATO_VAZIO = Object.freeze({ name: "", relationship: "", phone: "", isLegalGuardian: false });

export function sanitizeSex(raw) {
  const v = String(raw ?? "").trim().toUpperCase();
  return SEXOS.has(v) ? v : "";
}

export function sanitizeRaceColor(raw) {
  const v = String(raw ?? "").trim();
  return RACAS.has(v) ? v : "";
}

export function sanitizeNationality(raw) {
  const d = String(raw ?? "").replace(/\D/g, "").slice(0, 3);
  if (["010", "020", "030"].includes(d)) return d;
  const txt = String(raw ?? "").trim().toLowerCase();
  if (txt.includes("natural")) return "020";
  if (txt.includes("estrangeir")) return "030";
  return "010";
}

export function sanitizeAddress(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...ENDERECO_VAZIO };
  const st = String(raw.state || "").trim().toUpperCase().slice(0, 2);
  return {
    cep: String(raw.cep || "").replace(/\D/g, "").slice(0, 8),
    street: String(raw.street || "").trim().slice(0, 160),
    number: String(raw.number || "").trim().slice(0, 20),
    complement: String(raw.complement || "").trim().slice(0, 80),
    neighborhood: String(raw.neighborhood || "").trim().slice(0, 100),
    city: String(raw.city || "").trim().slice(0, 100),
    cityIbge: String(raw.cityIbge || "").replace(/\D/g, "").slice(0, 7),
    state: UFS.has(st) ? st : "",
  };
}

/** "Rua X, 10 - apto 2 · Centro, Cidade/UF · CEP 00000-000" (receita controlada, folha de rosto). */
export function formatAddressOneLine(addr) {
  if (!addr || typeof addr !== "object") return "";
  const a = sanitizeAddress(addr);
  const logradouro = [a.street, a.number].filter(Boolean).join(", ");
  const part1 = [logradouro, a.complement].filter(Boolean).join(" - ");
  const cidadeUf = [a.city, a.state].filter(Boolean).join("/");
  const part2 = [a.neighborhood, cidadeUf].filter(Boolean).join(", ");
  const cepFmt = a.cep.length === 8 ? `CEP ${a.cep.slice(0, 5)}-${a.cep.slice(5)}` : "";
  return [part1, part2, cepFmt].filter(Boolean).join(" · ");
}

export function sanitizeEmergencyContact(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...CONTATO_VAZIO };
  return {
    name: String(raw.name || "").trim().slice(0, 140),
    relationship: String(raw.relationship || "").trim().slice(0, 80),
    phone: String(raw.phone || "").replace(/\D/g, "").slice(0, 13),
    isLegalGuardian: Boolean(raw.isLegalGuardian),
  };
}

/**
 * Colunas de identificacao a gravar, a partir do corpo (POST: tudo; PATCH: so o que veio).
 * Devolve { set: {coluna: valor} } ou { error, code } (CNS fora do formato).
 * @param {any} body
 * @param {{ parcial?: boolean }} [opts]
 */
export function lerIdentificacao(body, { parcial = false } = {}) {
  const b = body || {};
  const tem = (k) => !parcial || b[k] !== undefined;
  /** @type {Record<string, string>} */
  const set = {};
  if (tem("cns")) {
    const cns = normalizeCns(b.cns == null ? "" : String(b.cns));
    if (cns === null) return { error: "Informe um CNS com 15 dígitos ou deixe o campo vazio.", code: "INVALID_CNS" };
    set.cns = cns;
  }
  if (tem("sex")) set.sex = sanitizeSex(b.sex);
  if (tem("motherName")) set.mother_name = String(b.motherName ?? "").trim().slice(0, 140);
  if (tem("socialName")) set.social_name = String(b.socialName ?? "").trim().slice(0, 140);
  if (tem("raceColor")) set.race_color = sanitizeRaceColor(b.raceColor);
  if (tem("nationality")) set.nationality = sanitizeNationality(b.nationality);
  if (tem("address")) set.address_json = JSON.stringify(sanitizeAddress(b.address));
  if (tem("emergencyContact")) set.emergency_contact_json = JSON.stringify(sanitizeEmergencyContact(b.emergencyContact));
  return { set };
}

/** Campos de identificacao da linha do paciente, no formato da API. */
export function identificacaoDaLinha(row) {
  const address = sanitizeAddress(safeJsonParse(row?.address_json, {}));
  return {
    sex: row?.sex || "",
    cns: row?.cns || "",
    motherName: row?.mother_name || "",
    socialName: row?.social_name || "",
    raceColor: row?.race_color || "",
    nationality: row?.nationality || "010",
    address,
    addressLine: formatAddressOneLine(address),
    emergencyContact: sanitizeEmergencyContact(safeJsonParse(row?.emergency_contact_json, {})),
  };
}

const soDigitos = (v) => String(v ?? "").replace(/\D/g, "");

/**
 * Outro paciente da clinica com o mesmo CPF (11 digitos) ou CNS? Chame dentro da tx, depois da
 * trava `paciente-doc` (ver travasDeDocumento). Devolve {campo, nome} ou null.
 * @param {any} tx
 * @param {{ clinicId: string, cpf?: string, cns?: string, excetoId?: string }} p
 */
export async function documentoRepetido(tx, { clinicId, cpf = "", cns = "", excetoId = "" }) {
  const c = soDigitos(cpf);
  if (c.length === 11) {
    const r = await tx.one("SELECT id, name FROM patients WHERE clinic_id = ? AND cpf = ? AND id <> ? LIMIT 1", [clinicId, c, excetoId]);
    if (r) return { campo: "cpf", nome: r.name };
  }
  const n = soDigitos(cns);
  if (n.length === 15) {
    const r = await tx.one("SELECT id, name FROM patients WHERE clinic_id = ? AND cns = ? AND id <> ? LIMIT 1", [clinicId, n, excetoId]);
    if (r) return { campo: "cns", nome: r.name };
  }
  return null;
}

/** Pares de trava consultiva (D20) do documento na clinica: `paciente-doc` por CPF e por CNS. */
export function travasDeDocumento(clinicId, { cpf = "", cns = "" }) {
  const out = [];
  const c = soDigitos(cpf);
  if (c.length === 11) out.push(["paciente-doc", `${clinicId}:cpf:${c}`]);
  const n = soDigitos(cns);
  if (n.length === 15) out.push(["paciente-doc", `${clinicId}:cns:${n}`]);
  return out;
}

export const RESPOSTA_DOCUMENTO_REPETIDO = (dup) => ({
  error: `Já existe um cadastro com este ${dup.campo === "cns" ? "CNS" : "CPF"} na clínica (${dup.nome}).`,
  code: "DUPLICATE_PATIENT_IDENTIFIER",
});
