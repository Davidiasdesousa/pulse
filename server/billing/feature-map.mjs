// Mapa rota -> recurso do plano (M7-T2, spec §5). A primeira regra que casa decide; rota sem
// regra nao exige recurso. `metodos` (opcional) limita a regra a esses metodos.
//
// O caminho e normalizado antes (revisao M7a, I1): o Express casa rotas sem diferenciar
// maiusculas, ignora a barra final e aceita `//`; o mapa precisa ver o mesmo caminho que o
// Express roteia, senao `/api/admin/Recovery` passaria sem recurso. Normalizar a mais e seguro
// (so pode exigir recurso a mais, nunca a menos).
//
// Fora do mapa de proposito:
// - /api/admin/studio (site, servicos e profissionais): a agenda e a recepcao dependem dele; o
//   recurso `site` desliga o site publico (M7-T8), nao a configuracao.
// - /api/admin/contracts/payers: a agenda lista os convenios para escolher quem paga.
// - GET /api/admin/agency/clinics: e a lista de clinicas do usuario; o Modo Agencia so barra
//   criar, clonar e remover.

/** @type {Array<{re: RegExp, feature: string, metodos?: string[]}>} */
export const FEATURE_MAP = [
  // IA antes do WhatsApp: as rotas de IA moram dentro de /whatsapp.
  { re: /^\/api\/admin\/whatsapp\/(ai|agents)(\/|$)/, feature: "ia" },
  { re: /^\/api\/admin\/whatsapp\/conversations\/[^/]+\/(ai|ai-draft)(\/|$)/, feature: "ia" },
  { re: /^\/api\/admin\/whatsapp(\/|$)/, feature: "whatsapp" },
  { re: /^\/api\/admin\/recovery(\/|$)/, feature: "crm" },
  { re: /^\/api\/admin\/(finance|caixa)(\/|$)/, feature: "financeiro" },
  { re: /^\/api\/admin\/reports(\/|$)/, feature: "relatorios" },
  { re: /^\/api\/admin\/contracts(?!\/payers(\/|$))(\/|$)/, feature: "contratos" },
  { re: /^\/api\/admin\/sus(\/|$)/, feature: "sus" },
  { re: /^\/api\/admin\/agency(\/|$)/, feature: "agencia", metodos: ["POST", "PUT", "PATCH", "DELETE"] },
  { re: /^\/api\/admin\/(api-keys|webhooks)(\/|$)/, feature: "api" },
  { re: /^\/api\/v1(\/|$)/, feature: "api" },
  { re: /^\/api\/admin\/patients\/[^/]+\/(notes|problemas)(\/|$)/, feature: "prontuario" },
  { re: /^\/api\/admin\/(exames|anexos)(\/|$)/, feature: "prontuario" },
  { re: /^\/api\/admin\/(fila|tarefas)(\/|$)/, feature: "recepcao" },
  { re: /^\/api\/admin\/appointments(\/|$)/, feature: "agenda" },
];

/**
 * Caminho como o Express o roteia: sem query, minusculo, com
 * `//` colapsado e sem barra final.
 * @param {string} path
 */
export function normalizarCaminho(path) {
  // Sem decodificar: o Express casa a rota no caminho cru (%2F num :id nao vira barra).
  let p = String(path || "").split("?")[0].split("#")[0];
  p = p.toLowerCase().replace(/\/{2,}/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

/**
 * Recurso que a rota exige, ou null.
 * @param {string} path caminho completo, sem query (ex.: /api/admin/whatsapp/status)
 * @param {string} [metodo]
 */
export function featureDaRota(path, metodo = "GET") {
  const p = normalizarCaminho(path);
  const m = String(metodo || "GET").toUpperCase();
  for (const r of FEATURE_MAP) {
    if (!r.re.test(p)) continue;
    if (r.metodos && !r.metodos.includes(m)) continue;
    return r.feature;
  }
  return null;
}
