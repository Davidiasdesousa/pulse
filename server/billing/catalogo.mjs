// Catalogo de planos (M7-T1, D11): chaves de recurso, limites e os 3 planos placeholder da
// DUVIDAS Q6 (Essencial, Profissional, Agencia; preco 0 ate a definicao, tudo editavel no
// superadmin). A migracao 20261206T2100_planos.sql grava os mesmos valores (teste confere).

/** Recursos (spec §5): os modulos que ja existem. */
export const FEATURES = [
  "site",
  "agenda",
  "recepcao",
  "prontuario",
  "whatsapp",
  "ia",
  "crm",
  "financeiro",
  "relatorios",
  "contratos",
  "sus",
  "agencia",
  "api",
];

/** Limites (spec §5). Ausente ou null = sem limite. */
export const LIMITES = ["clinics", "professionals", "members", "whatsapp_numbers", "storage_mb"];

export const INTERVALOS = ["month", "year"];

/** features_json valido: lista de chaves conhecidas. Lanca em JSON quebrado (fail-closed em quem chama). */
export function lerFeatures(json) {
  const v = typeof json === "string" ? JSON.parse(json || "[]") : json;
  if (!Array.isArray(v)) throw new Error("features_json do plano nao e uma lista");
  return [...new Set(v.filter((k) => FEATURES.includes(k)))];
}

/** limits_json valido: so limites conhecidos com inteiro >= 0. Lanca em JSON quebrado. */
export function lerLimites(json) {
  const v = typeof json === "string" ? JSON.parse(json || "{}") : json;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("limits_json do plano nao e um objeto");
  const out = {};
  for (const k of LIMITES) if (Number.isInteger(v[k]) && v[k] >= 0) out[k] = v[k];
  return out;
}

/** Plano das contas sem plano no SaaS (teste gratis e contas antigas): o mais completo. */
export function planoPadrao(env = process.env) {
  const v = String(env.PULSO_PLANO_PADRAO || "").trim();
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(v) ? v : "agencia";
}

export const PLANOS_SEED = [
  {
    id: "essencial",
    code: "essencial",
    name: "Essencial",
    description: "Consultório com uma clínica",
    price_cents: 0,
    billing_interval: "month",
    features: ["site", "agenda", "recepcao", "prontuario", "whatsapp", "financeiro"],
    limits: { clinics: 1, professionals: 2, members: 3, whatsapp_numbers: 1, storage_mb: 1024 },
    sort_order: 1,
  },
  {
    id: "profissional",
    code: "profissional",
    name: "Profissional",
    description: "Clínica com equipe e WhatsApp",
    price_cents: 0,
    billing_interval: "month",
    features: ["site", "agenda", "recepcao", "prontuario", "whatsapp", "ia", "crm", "financeiro", "relatorios", "contratos", "sus", "api"],
    limits: { clinics: 1, professionals: 10, members: 15, whatsapp_numbers: 1, storage_mb: 10240 },
    sort_order: 2,
  },
  {
    id: "agencia",
    code: "agencia",
    name: "Agência",
    description: "Várias clínicas na mesma conta",
    price_cents: 0,
    billing_interval: "month",
    features: [...FEATURES],
    limits: { clinics: 10, professionals: 50, members: 100, whatsapp_numbers: 10, storage_mb: 51200 },
    sort_order: 3,
  },
];
