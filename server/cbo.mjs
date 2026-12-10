// [upstream-sus] CBO do profissional (portado do projeto original, server/cbo.mjs).
import fs from "node:fs";
import { CBOS_LIBERADOS } from "./cbo-liberados.mjs";
import { openSusDatabase, resolveSusDbPath, validateAntiGlosa } from "./datasus.mjs";

/**
 * Profissões liberadas no cadastro. Cada grupo abre a sua ficha no prontuário.
 * Outras profissões entram quando o prontuário delas estiver pronto.
 */
export const CBO_GRUPOS = [
  { id: "medico", label: "Médicos", conselho: "CRM", prontuario: "Prontuário médico (SOAP, corpo 3D, CID-10)" },
  { id: "dentista", label: "Dentistas", conselho: "CRO", prontuario: "Odontograma (arcada 3D, faces e plano por dente)" },
  { id: "fisio", label: "Fisioterapeutas", conselho: "CREFITO", prontuario: "Fisioterapia (EVA, goniometria, força e sessões)" },
];

const LIBERADOS = new Map(CBOS_LIBERADOS.map(([codigo, descricao, grupo]) => [codigo, { codigo, descricao, grupo }]));

/** CBO da tabela do SUS: 6 caracteres; alguns códigos do SUS têm letra (ex.: 2232B1). */
export function normalizeCbo(value) {
  const code = String(value || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  return /^\d{4}[0-9A-Z]{2}$/.test(code) ? code : "";
}

/**
 * CBO da tabela oficial (liberado no cadastro ou, para cadastro antigo, da base SUS). A API só lê
 * a base SUS (sus.sqlite, separada do Postgres); sem o arquivo, vale só a lista liberada.
 */
export function isOfficialCbo(value, susDbPath = resolveSusDbPath()) {
  const code = normalizeCbo(value);
  if (!code) return false;
  if (LIBERADOS.has(code)) return true;
  try {
    if (!fs.existsSync(susDbPath)) return false;
    return Boolean(openSusDatabase(susDbPath, { readOnly: true }).prepare("SELECT 1 FROM sus_cbos WHERE codigo = ? LIMIT 1").get(code));
  } catch {
    return false;
  }
}

/** Só os CBOs liberados no cadastro (médicos, dentistas e fisioterapeutas). */
export function isAllowedCbo(value) {
  return LIBERADOS.has(normalizeCbo(value));
}

/**
 * Ficha do prontuário que o CBO abre. Regra única para cadastro, Estúdio e primeiro acesso.
 * Dentista: odontograma. Fisioterapeuta: fisioterapia. Cardiologista: painel de cardio. Outros médicos: SOAP geral.
 */
export function specialtyFromCbo(value) {
  const code = normalizeCbo(value);
  if (code.startsWith("2232")) return "odontologia";
  if (code.startsWith("2236")) return "fisioterapia";
  if (code === "225120") return "cardiologia";
  return "geral";
}

export function cboInfo(value) {
  const item = LIBERADOS.get(normalizeCbo(value));
  if (!item) return null;
  const grupo = CBO_GRUPOS.find((g) => g.id === item.grupo);
  return { ...item, formatado: formatCbo(item.codigo), grupoLabel: grupo?.label || "", conselho: grupo?.conselho || "", prontuario: grupo?.prontuario || "" };
}

export function listarCbosLiberados() {
  return CBO_GRUPOS.map((g) => ({
    ...g,
    cbos: CBOS_LIBERADOS.filter(([, , grupo]) => grupo === g.id).map(([codigo, descricao]) => ({ codigo, formatado: formatCbo(codigo), descricao })),
  }));
}

export const CBO_FORA_DA_LISTA =
  "Por enquanto a Bio Leitura cadastra médicos, dentistas e fisioterapeutas. Escolha o CBO na lista.";

export function formatCbo(value) {
  const code = normalizeCbo(value);
  return code ? `${code.slice(0, 4)}-${code.slice(4)}` : "";
}

/**
 * [integracao] SIGTAP x CBO na evolucao (validateNoteSigtapCbo do original). Barra o procedimento
 * que o CBO do profissional nao pode registrar (CBO_INCOMPATIVEL/CBO_OBRIGATORIO da base SUS).
 * Diferente do original: sem a base SUS baixada (ou ilegivel) nao valida, em vez de dar 503 e travar
 * o prontuario; e cadastro antigo sem CBO tambem nao trava (o BPA ja mostra "falta CBO").
 * @returns {{status: number, body: object} | null}
 */
export function validateNoteSigtapCbo(sigtapCode, professional, susDbPath = resolveSusDbPath()) {
  const codigo = String(sigtapCode || "").replace(/\D/g, "");
  const cbo = normalizeCbo(professional?.cbo_code);
  if (!codigo || !cbo) return null;
  let report;
  try {
    if (!fs.existsSync(susDbPath)) return null;
    report = validateAntiGlosa(openSusDatabase(susDbPath, { readOnly: true }), { codigo, cbo });
  } catch {
    return null;
  }
  const failure = (report?.checks || []).find((c) => c.status === "fail" && ["CBO_INCOMPATIVEL", "CBO_OBRIGATORIO"].includes(c.code));
  if (!failure) return null;
  return { status: 422, body: { error: failure.message, code: "CBO_PROCEDURE_MISMATCH", details: failure.suggestion || null } };
}
