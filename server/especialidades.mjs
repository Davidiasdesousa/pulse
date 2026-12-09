// [upstream-esp] Especialidade da evolucao clinica (porte do projeto original).
// A ficha de cada especialidade (odontograma, cardio, fisio) vai em clinical_notes.specialty_key
// e specialty_data_json. A interface (src/lib/especialidades.ts) define o formato dos dados; aqui
// so se garante a chave conhecida e um objeto JSON de tamanho limitado.

export const SPECIALTY_KEYS = new Set(["geral", "cardiologia", "odontologia", "fisioterapia"]);

/** Chave conhecida ou "geral". */
export function sanitizeSpecialtyKey(raw) {
  const v = String(raw || "").trim().toLowerCase();
  return SPECIALTY_KEYS.has(v) ? v : "geral";
}

/** Limite do JSON da ficha (64 KiB): acima disso, descarta. */
export const SPECIALTY_DATA_MAX = 65536;

/** Objeto JSON simples (sem funcoes, sem prototipo) ou {}. */
export function sanitizeSpecialtyData(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  try {
    const serialized = JSON.stringify(raw);
    if (!serialized || serialized.length > SPECIALTY_DATA_MAX) return {};
    return JSON.parse(serialized);
  } catch {
    return {};
  }
}

/** Le o JSON gravado de forma tolerante (coluna ausente, nulo ou invalido viram {}). */
export function parseSpecialtyData(json) {
  if (!json) return {};
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
