// Mapa rota -> recurso do plano (M7-T2, spec §5). A primeira regra que casa decide; rota sem
// regra nao exige recurso. `metodos` (opcional) limita a regra a esses metodos. Uma regra pode
// exigir mais de um recurso (API v1: `api` e o modulo). `soEscrita` faz a regra valer so para
// metodos que gravam (D13: a leitura do prontuario nunca e barrada pelo plano).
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

const LEITURA = new Set(["GET", "HEAD", "OPTIONS"]);

/** @type {Array<{re: RegExp, features: string[], metodos?: string[], soEscrita?: boolean}>} */
export const FEATURE_MAP = [
  // IA antes do WhatsApp: as rotas de IA moram dentro de /whatsapp (o simulador roda a IA).
  { re: /^\/api\/admin\/whatsapp\/(ai|agents|simulador)(\/|$)/, features: ["ia"] },
  { re: /^\/api\/admin\/whatsapp\/conversations\/[^/]+\/(ai|ai-draft)(\/|$)/, features: ["ia"] },
  // Radar de Recuperacao (CRM) e Pix (financeiro) tambem moram dentro de /whatsapp.
  { re: /^\/api\/admin\/whatsapp\/recovery-send(\/|$)/, features: ["crm"] },
  { re: /^\/api\/admin\/whatsapp\/conversations\/[^/]+\/pix(\/|$)/, features: ["financeiro"] },
  { re: /^\/api\/admin\/whatsapp(\/|$)/, features: ["whatsapp"] },
  { re: /^\/api\/admin\/recovery(\/|$)/, features: ["crm"] },
  // Propostas (orcamentos) sao do CRM.
  { re: /^\/api\/admin\/proposals(\/|$)/, features: ["crm"] },
  { re: /^\/api\/admin\/patients\/[^/]+\/proposals(\/|$)/, features: ["crm"] },
  { re: /^\/api\/admin\/(finance|caixa)(\/|$)/, features: ["financeiro"] },
  { re: /^\/api\/admin\/reports(\/|$)/, features: ["relatorios"] },
  { re: /^\/api\/admin\/contracts(?!\/payers(\/|$))(\/|$)/, features: ["contratos"] },
  { re: /^\/api\/admin\/sus(\/|$)/, features: ["sus"] },
  { re: /^\/api\/admin\/agency(\/|$)/, features: ["agencia"], metodos: ["POST", "PUT", "PATCH", "DELETE"] },
  { re: /^\/api\/admin\/(api-keys|webhooks)(\/|$)/, features: ["api"] },
  // Dominio proprio (M8-T2) e do site: cadastrar e verificar exigem o recurso; ler e remover, nao.
  { re: /^\/api\/admin\/domains(\/|$)/, features: ["site"], metodos: ["POST"] },
  // API v1: a chave exige `api` e o modulo que a rota usa.
  { re: /^\/api\/v1\/recovery(\/|$)/, features: ["api", "crm"] },
  { re: /^\/api\/v1\/(finance|pix)(\/|$)/, features: ["api", "financeiro"] },
  { re: /^\/api\/v1\/appointments(\/|$)/, features: ["api", "agenda"] },
  { re: /^\/api\/v1(\/|$)/, features: ["api"] },
  // D13: o prontuario (notas, problemas, exames e anexos) nunca fica ilegivel por causa do plano;
  // fora do plano, so a escrita e barrada.
  { re: /^\/api\/admin\/patients\/[^/]+\/(notes|problemas|allergies|medications|consents)(\/|$)/, features: ["prontuario"], soEscrita: true },
  { re: /^\/api\/admin\/(exames|anexos)(\/|$)/, features: ["prontuario"], soEscrita: true },
  // Revisao M11 (contas I1): o assistente de IA do atendimento e do recurso `ia`; antes da regra da fila.
  { re: /^\/api\/admin\/fila\/[^/]+\/ia$|^\/api\/admin\/fila\/ia-medico$/, features: ["recepcao", "ia"] },
  { re: /^\/api\/admin\/(fila|tarefas)(\/|$)/, features: ["recepcao"] },
  { re: /^\/api\/admin\/appointments(\/|$)/, features: ["agenda"] },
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
 * Recursos que a rota exige (lista vazia = nenhum). Todos precisam estar no plano.
 * @param {string} path caminho completo (ex.: /api/admin/whatsapp/status)
 * @param {string} [metodo]
 * @returns {string[]}
 */
export function featuresDaRota(path, metodo = "GET") {
  const p = normalizarCaminho(path);
  const m = String(metodo || "GET").toUpperCase();
  for (const r of FEATURE_MAP) {
    if (!r.re.test(p)) continue;
    if (r.metodos && !r.metodos.includes(m)) continue;
    if (r.soEscrita && LEITURA.has(m)) return [];
    return r.features;
  }
  return [];
}

/**
 * Recurso que a rota exige, ou null. Com mais de um (API v1), devolve o mais especifico (o
 * modulo, nao `api`).
 * @param {string} path
 * @param {string} [metodo]
 */
export function featureDaRota(path, metodo = "GET") {
  const fs = featuresDaRota(path, metodo);
  return fs.length ? fs[fs.length - 1] : null;
}
