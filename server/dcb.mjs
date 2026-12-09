/**
 * Catálogo inicial de apoio baseado na Denominação Comum Brasileira (DCB / ANVISA)
 * e classificação regulatória (Portaria SVS/MS 344/1998 e RDC ANVISA 471/2021).
 *
 * ATENÇÃO REGULATÓRIA:
 * - Este catálogo é uma base estruturada inicial para padronização por princípio ativo.
 * - A lista completa oficial DCB/ANVISA e as atualizações periódicas das listas A/B/C
 *   (Portaria 344/98) devem ser homologadas pelo Responsável Técnico/Farmacêutico.
 * - Notificações de Receita A (Amarela) e B (Azul) exigem numeração de talonário
 *   fornecida pela Vigilância Sanitária local (ou integração SNCR/ANVISA quando aplicável).
 */

export const PRESCRIPTION_TYPES = new Set([
  "simples",
  "antimicrobiano",
  "controle_especial_c1",
  "notificacao_b",
  "notificacao_a",
]);

export const PRESCRIPTION_TYPE_META = {
  simples: {
    code: "simples",
    label: "Receita Simples",
    copies: 1,
    validityDays: null,
    requiresNotificationNumber: false,
    requiresBuyerBlock: false,
    colorBand: "none",
    legalBasis: "Prescrição ambulatorial comum (1 via).",
  },
  antimicrobiano: {
    code: "antimicrobiano",
    label: "Receita de Antimicrobiano (2 vias)",
    copies: 2,
    validityDays: 10,
    requiresNotificationNumber: false,
    requiresBuyerBlock: true,
    colorBand: "none",
    legalBasis: "RDC ANVISA nº 471/2021 — validade de 10 dias a partir da emissão, 2 vias (1ª Retenção Farmácia / 2ª Paciente).",
  },
  controle_especial_c1: {
    code: "controle_especial_c1",
    label: "Receita de Controle Especial — Lista C1 (2 vias)",
    copies: 2,
    validityDays: 30,
    requiresNotificationNumber: false,
    requiresBuyerBlock: true,
    colorBand: "c1",
    legalBasis: "Portaria SVS/MS nº 344/1998 (Lista C1) — validade de 30 dias, 2 vias (1ª Retenção Farmácia / 2ª Orientação ao Paciente).",
  },
  notificacao_b: {
    code: "notificacao_b",
    label: "Notificação de Receita B (Azul — Psicotrópicos)",
    copies: 1,
    validityDays: 30,
    requiresNotificationNumber: true,
    requiresBuyerBlock: true,
    colorBand: "blue",
    legalBasis: "Portaria SVS/MS nº 344/1998 (Listas B1/B2) — validade de 30 dias. Requer numeração autorizada pela Vigilância Sanitária.",
  },
  notificacao_a: {
    code: "notificacao_a",
    label: "Notificação de Receita A (Amarela — Entorpecentes)",
    copies: 1,
    validityDays: 30,
    requiresNotificationNumber: true,
    requiresBuyerBlock: true,
    colorBand: "yellow",
    legalBasis: "Portaria SVS/MS nº 344/1998 (Listas A1/A2/A3) — validade de 30 dias. Requer numeração autorizada pela Vigilância Sanitária.",
  },
};

export const DCB_CATALOG = [
  // Analgésicos, antitérmicos e AINEs (Simples)
  { dcbCode: "02799", dcbName: "Dipirona monoidratada", synonyms: ["dipirona", "novalgina", "metamizol", "dorflex"], defaultConcentration: "500 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "MIP / Simples" },
  { dcbCode: "06827", dcbName: "Paracetamol", synonyms: ["tylenol", "acetaminofeno"], defaultConcentration: "500 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "MIP / Simples" },
  { dcbCode: "04579", dcbName: "Ibuprofeno", synonyms: ["advil", "alivium"], defaultConcentration: "600 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "00147", dcbName: "Ácido acetilsalicílico", synonyms: ["aas", "aspirina", "somalgin"], defaultConcentration: "100 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "MIP / Simples" },
  { dcbCode: "02678", dcbName: "Diclofenaco sódico", synonyms: ["voltaren", "cataflam"], defaultConcentration: "50 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },

  // Cardiometabólicos e clínicos (Simples)
  { dcbCode: "05327", dcbName: "Losartana potássica", synonyms: ["cozaar", "aradois"], defaultConcentration: "50 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "03382", dcbName: "Maleato de enalapril", synonyms: ["enalapril", "renitec"], defaultConcentration: "10 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "00789", dcbName: "Besilato de anlodipino", synonyms: ["anlodipino", "norvasc"], defaultConcentration: "5 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "01032", dcbName: "Atenolol", synonyms: ["atenol"], defaultConcentration: "50 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "00908", dcbName: "Atorvastatina cálcica", synonyms: ["lipitor", "citalor"], defaultConcentration: "20 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "05768", dcbName: "Cloridrato de metformina", synonyms: ["metformina", "glifage"], defaultConcentration: "850 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "06629", dcbName: "Omeprazol", synonyms: ["losec", "peprazol"], defaultConcentration: "20 mg", defaultForm: "Cápsula", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "04917", dcbName: "Levotiroxina sódica", synonyms: ["puran t4", "euthyrox", "synthroid"], defaultConcentration: "50 mcg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "00936", dcbName: "Cloridrato de amiodarona", synonyms: ["amiodarona", "ancoron", "atlansil"], defaultConcentration: "200 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "07685", dcbName: "Rivaroxabana", synonyms: ["xarelto"], defaultConcentration: "20 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },
  { dcbCode: "08989", dcbName: "Varfarina sódica", synonyms: ["marevan", "coumadin"], defaultConcentration: "5 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "simples", anvisaList: "Tarja Vermelha" },

  // Antimicrobianos (RDC 471/2021 — 2 vias, validade 10 dias)
  { dcbCode: "00733", dcbName: "Amoxicilina", synonyms: ["amoxil", "clavulin"], defaultConcentration: "500 mg", defaultForm: "Cápsula", defaultRoute: "Oral", prescriptionType: "antimicrobiano", anvisaList: "Antimicrobiano (RDC 471/2021)" },
  { dcbCode: "00734", dcbName: "Amoxicilina + clavulanato de potássio", synonyms: ["clavulin", "amoxicilina clavulanato"], defaultConcentration: "875 mg + 125 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "antimicrobiano", anvisaList: "Antimicrobiano (RDC 471/2021)" },
  { dcbCode: "00994", dcbName: "Azitromicina di-hidratada", synonyms: ["azitromicina", "astro", "zitromax"], defaultConcentration: "500 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "antimicrobiano", anvisaList: "Antimicrobiano (RDC 471/2021)" },
  { dcbCode: "02057", dcbName: "Cloridrato de ciprofloxacino", synonyms: ["ciprofloxacino", "cipro"], defaultConcentration: "500 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "antimicrobiano", anvisaList: "Antimicrobiano (RDC 471/2021)" },
  { dcbCode: "01881", dcbName: "Cefalexina", synonyms: ["keflex"], defaultConcentration: "500 mg", defaultForm: "Cápsula", defaultRoute: "Oral", prescriptionType: "antimicrobiano", anvisaList: "Antimicrobiano (RDC 471/2021)" },
  { dcbCode: "08190", dcbName: "Sulfametoxazol + trimetoprima", synonyms: ["bactrim", "sulfa"], defaultConcentration: "800 mg + 160 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "antimicrobiano", anvisaList: "Antimicrobiano (RDC 471/2021)" },

  // Controle Especial — Lista C1 (Portaria 344/98 — 2 vias, validade 30 dias)
  { dcbCode: "07921", dcbName: "Cloridrato de sertralina", synonyms: ["sertralina", "zoloft", "assert"], defaultConcentration: "50 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "controle_especial_c1", anvisaList: "C1 (Port. 344/98)" },
  { dcbCode: "04133", dcbName: "Cloridrato de fluoxetina", synonyms: ["fluoxetina", "prozac", "daforin"], defaultConcentration: "20 mg", defaultForm: "Cápsula", defaultRoute: "Oral", prescriptionType: "controle_especial_c1", anvisaList: "C1 (Port. 344/98)" },
  { dcbCode: "03472", dcbName: "Oxalato de escitalopram", synonyms: ["escitalopram", "lexapro", "exodus"], defaultConcentration: "10 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "controle_especial_c1", anvisaList: "C1 (Port. 344/98)" },
  { dcbCode: "01715", dcbName: "Carbamazepina", synonyms: ["tegretol"], defaultConcentration: "200 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "controle_especial_c1", anvisaList: "C1 (Port. 344/98)" },
  { dcbCode: "07323", dcbName: "Pregabalina", synonyms: ["lyrica", "prebictal"], defaultConcentration: "75 mg", defaultForm: "Cápsula", defaultRoute: "Oral", prescriptionType: "controle_especial_c1", anvisaList: "C1 (Port. 344/98)" },
  { dcbCode: "08771", dcbName: "Cloridrato de tramadol", synonyms: ["tramadol", "tramal"], defaultConcentration: "50 mg", defaultForm: "Cápsula", defaultRoute: "Oral", prescriptionType: "controle_especial_c1", anvisaList: "A2 / C1 até 100 mg (Port. 344/98)" },
  { dcbCode: "02247", dcbName: "Fosfato de codeína", synonyms: ["codeina", "paco", "tylex"], defaultConcentration: "30 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "controle_especial_c1", anvisaList: "A2 / C1 até 100 mg (Port. 344/98)" },
  { dcbCode: "04422", dcbName: "Haloperidol", synonyms: ["haldol"], defaultConcentration: "5 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "controle_especial_c1", anvisaList: "C1 (Port. 344/98)" },

  // Notificação de Receita B (Azul — Listas B1/B2, validade 30 dias)
  { dcbCode: "02581", dcbName: "Clonazepam", synonyms: ["rivotril"], defaultConcentration: "2 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "notificacao_b", anvisaList: "B1 (Port. 344/98)" },
  { dcbCode: "00563", dcbName: "Alprazolam", synonyms: ["frontal", "apraz"], defaultConcentration: "0,5 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "notificacao_b", anvisaList: "B1 (Port. 344/98)" },
  { dcbCode: "03234", dcbName: "Diazepam", synonyms: ["valium", "dienpax"], defaultConcentration: "10 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "notificacao_b", anvisaList: "B1 (Port. 344/98)" },
  { dcbCode: "01511", dcbName: "Bromazepam", synonyms: ["lexotan", "somalium"], defaultConcentration: "3 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "notificacao_b", anvisaList: "B1 (Port. 344/98)" },
  { dcbCode: "09281", dcbName: "Hemitartarato de zolpidem", synonyms: ["zolpidem", "stilnox", "patz"], defaultConcentration: "10 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "notificacao_b", anvisaList: "B1 (Port. 344/98 — RDC 871/2024)" },

  // Notificação de Receita A (Amarela — Listas A1/A2/A3, validade 30 dias)
  { dcbCode: "05793", dcbName: "Cloridrato de metilfenidato", synonyms: ["metilfenidato", "ritalina", "concerta"], defaultConcentration: "10 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "notificacao_a", anvisaList: "A3 (Port. 344/98)" },
  { dcbCode: "05226", dcbName: "Dimesilato de lisdexanfetamina", synonyms: ["lisdexanfetamina", "venvanse", "juneve"], defaultConcentration: "30 mg", defaultForm: "Cápsula", defaultRoute: "Oral", prescriptionType: "notificacao_a", anvisaList: "A3 (Port. 344/98)" },
  { dcbCode: "05917", dcbName: "Sulfato de morfina", synonyms: ["morfina", "dimorf"], defaultConcentration: "10 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "notificacao_a", anvisaList: "A1 (Port. 344/98)" },
  { dcbCode: "06694", dcbName: "Cloridrato de oxicodona", synonyms: ["oxicodona", "oxycontin", "oxypynal"], defaultConcentration: "10 mg", defaultForm: "Comprimido", defaultRoute: "Oral", prescriptionType: "notificacao_a", anvisaList: "A1 (Port. 344/98)" },
];

const norm = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

export function searchDcbCatalog(query = "", limit = 15) {
  const q = norm(query);
  const max = Math.max(1, Math.min(50, Number(limit) || 15));
  if (!q) return DCB_CATALOG.slice(0, max);

  const scored = [];
  for (const item of DCB_CATALOG) {
    const nameN = norm(item.dcbName);
    const codeN = norm(item.dcbCode);
    const synsN = item.synonyms.map(norm);
    let score = 0;
    if (codeN === q || nameN === q || synsN.includes(q)) score = 100;
    else if (nameN.startsWith(q) || synsN.some((s) => s.startsWith(q))) score = 80;
    else if (nameN.includes(q) || synsN.some((s) => s.includes(q)) || codeN.includes(q)) score = 50;
    if (score > 0) scored.push({ score, item });
  }
  scored.sort((a, b) => b.score - a.score || a.item.dcbName.localeCompare(b.item.dcbName, "pt-BR"));
  return scored.slice(0, max).map((s) => s.item);
}

const TYPE_PRIORITY = {
  simples: 0,
  antimicrobiano: 1,
  controle_especial_c1: 2,
  notificacao_b: 3,
  notificacao_a: 4,
};

/**
 * Avalia requisitos regulatórios de uma prescrição estruturada (Port. 344/98 e RDC 471/2021).
 */
export function evaluateControlledPrescription(items = [], context = {}) {
  const list = Array.isArray(items) ? items : [];
  const typesFound = new Set();
  for (const it of list) {
    const t = PRESCRIPTION_TYPES.has(it?.prescriptionType) ? it.prescriptionType : "simples";
    typesFound.add(t);
  }

  let primaryType = "simples";
  for (const t of typesFound) {
    if ((TYPE_PRIORITY[t] ?? 0) > (TYPE_PRIORITY[primaryType] ?? 0)) {
      primaryType = t;
    }
  }
  const meta = PRESCRIPTION_TYPE_META[primaryType] || PRESCRIPTION_TYPE_META.simples;
  const warnings = [];
  const missingFields = [];

  if (typesFound.size > 1 && (typesFound.has("notificacao_a") || typesFound.has("notificacao_b"))) {
    warnings.push("Mistura de classes controladas: Notificação de Receita A/B exige talonário exclusivo separado de receitas simples ou C1 (Portaria 344/98).");
  }
  if (primaryType === "notificacao_a" || primaryType === "notificacao_b") {
    const hasNumber = list.some((it) => it.prescriptionType === primaryType && String(it.notificationNumber || "").trim().length > 0);
    if (!hasNumber) {
      missingFields.push("notificationNumber");
      warnings.push("Falta o número da Notificação de Receita (talonário autorizado pela Vigilância Sanitária).");
    }
  }
  if (primaryType !== "simples") {
    if (!String(context.patientAddress || "").trim()) {
      missingFields.push("patientAddress");
      warnings.push("Endereço do paciente não preenchido (exigido em receitas controladas / antimicrobianos).");
    }
    if (!String(context.signerRegistry || "").trim()) {
      missingFields.push("signerRegistry");
      warnings.push("Registro profissional no conselho (CRM/CRO) não informado.");
    }
    if (!String(context.clinicAddress || "").trim()) {
      missingFields.push("clinicAddress");
      warnings.push("Endereço do emitente/clínica não informado.");
    }
  }

  return {
    primaryType,
    typesFound: Array.from(typesFound),
    meta,
    missingFields,
    warnings,
  };
}