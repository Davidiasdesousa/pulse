// Direitos da conta (M7-T2, spec §6.2, D13): plano + overrides do superadmin + status. Tudo
// fail-closed: erro ao ler os direitos nega a requisicao (503), nunca libera.
//
// - Plano: o da conta; sem plano, no SaaS vale o plano padrao (`PULSO_PLANO_PADRAO`, padrao
//   `agencia`: o teste gratis mostra tudo). Fora do SaaS (instalacao propria) conta sem plano
//   nao tem restricao de recurso nem de limite.
// - Somente leitura: `read_only`, `suspended` e `cancelled`, e tambem teste vencido e carencia
//   vencida (o cron da M7-T7 muda o status; ate ele rodar, a regra ja vale).
// - Somente leitura bloqueia todo metodo que nao seja GET/HEAD/OPTIONS, exceto /api/auth (outro
//   router), /api/admin/billing/* (pagar destrava a conta) e a exportacao (GET).
import { FEATURES, lerFeatures, lerLimites, planoPadrao } from "./catalogo.mjs";
import { featuresDaRota } from "./feature-map.mjs";

export const STATUS_CONTA = ["trial", "active", "overdue", "read_only", "suspended", "cancelled"];
const STATUS_SO_LEITURA = new Set(["read_only", "suspended", "cancelled"]);
const LEITURA = new Set(["GET", "HEAD", "OPTIONS"]);
/**
 * Rotas que funcionam mesmo em somente leitura: pagar a assinatura e pedir a exportacao total
 * (M10-T3; Q7: cancelada exporta por 90 dias).
 */
const LIVRES_EM_SO_LEITURA = [/^\/api\/admin\/billing(\/|$)/, /^\/api\/admin\/conta\/exportacao$/];

/**
 * Caminho para a isencao do somente leitura (revisao M7b, Minor 5): so caixa e barra final, sem
 * colapsar `//`. Isencao e liberar a mais, entao normaliza a menos: `/api/admin//billing` nao e a
 * rota de cobranca para o Express e nao pode ficar livre.
 * @param {string} path
 */
function caminhoDaIsencao(path) {
  let p = String(path || "").split("?")[0].split("#")[0].toLowerCase();
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

const saas = (env) => env.PULSO_SAAS === "1";

function lerJsonObjeto(json, campo) {
  const v = JSON.parse(json || "{}");
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${campo} da conta nao e um objeto`);
  return v;
}

/**
 * @typedef {{
 *   accountId: string,
 *   status: string,
 *   planId: string|null,
 *   features: Set<string>,
 *   limits: Record<string, number>,
 *   readOnly: boolean,
 *   readOnlyReason: string|null,
 *   trialEndsAt: string|null,
 *   graceUntil: string|null,
 * }} Entitlements
 */

/**
 * Direitos da conta. Lanca em qualquer inconsistencia (conta inexistente, status desconhecido,
 * plano ausente, JSON quebrado): quem chama nega.
 * @param {import("../data/types.mjs").Db} db
 * @param {string} accountId
 * @param {{agora?: Date, env?: Record<string, string|undefined>}} [opts]
 * @returns {Promise<Entitlements>}
 */
export async function getEntitlements(db, accountId, { agora = new Date(), env = process.env } = {}) {
  if (!accountId) throw new Error("conta nao informada");
  const conta = await db.one(
    "SELECT id, status, plan_id, trial_ends_at, grace_until, features_override_json, limits_override_json FROM accounts WHERE id = ?",
    [String(accountId)],
  );
  if (!conta) throw new Error(`conta ${accountId} nao encontrada`);
  if (!STATUS_CONTA.includes(conta.status)) throw new Error(`status de conta desconhecido: ${conta.status}`);

  const planId = conta.plan_id || (saas(env) ? planoPadrao(env) : null);
  let features;
  let limits;
  if (planId) {
    const plano = await db.one("SELECT features_json, limits_json FROM plans WHERE id = ?", [planId]);
    if (!plano) throw new Error(`plano ${planId} nao encontrado`);
    features = new Set(lerFeatures(plano.features_json));
    limits = lerLimites(plano.limits_json);
  } else {
    features = new Set(FEATURES);
    limits = {};
  }

  // Overrides do superadmin (M6-T7): recurso liga/desliga; limite troca o do plano.
  for (const [k, v] of Object.entries(lerJsonObjeto(conta.features_override_json, "features_override_json"))) {
    if (!FEATURES.includes(k)) continue;
    if (v === true) features.add(k);
    else if (v === false) features.delete(k);
  }
  for (const [k, v] of Object.entries(lerJsonObjeto(conta.limits_override_json, "limits_override_json"))) {
    if (Number.isInteger(v) && v >= 0) limits[k] = v;
  }

  const t = agora.getTime();
  // Sem a data (ou com data ilegivel), no SaaS conta como vencido (fail-closed, revisao M7a);
  // fora do SaaS segue o comportamento antigo (sem data = sem prazo).
  const venceu = (iso) => {
    if (!iso) return saas(env);
    const ms = new Date(iso).getTime();
    return Number.isNaN(ms) ? saas(env) : ms <= t;
  };
  let readOnlyReason = null;
  if (STATUS_SO_LEITURA.has(conta.status)) readOnlyReason = conta.status;
  else if (conta.status === "trial" && venceu(conta.trial_ends_at)) readOnlyReason = "trial_expired";
  else if (conta.status === "overdue" && venceu(conta.grace_until)) readOnlyReason = "grace_expired";

  return {
    accountId: conta.id,
    status: conta.status,
    planId: planId || null,
    features,
    limits,
    readOnly: readOnlyReason !== null,
    readOnlyReason,
    trialEndsAt: conta.trial_ends_at || null,
    graceUntil: conta.grace_until || null,
  };
}

const NEGADO_ERRO = {
  status: 503,
  body: { error: "Não foi possível conferir o plano da conta agora. Tente de novo em instantes.", code: "ENTITLEMENTS_UNAVAILABLE" },
};

const MSG_SO_LEITURA = {
  read_only: "A conta está em modo somente leitura por falta de pagamento. Regularize a assinatura para voltar a gravar.",
  suspended: "A conta está suspensa: dá para consultar e exportar, mas não gravar.",
  cancelled: "A assinatura foi cancelada: dá para consultar e exportar, mas não gravar.",
  trial_expired: "O teste grátis acabou. Escolha um plano para voltar a gravar.",
  grace_expired: "O prazo para pagar a fatura acabou. Regularize a assinatura para voltar a gravar.",
};

/**
 * Negacao (feature fora do plano ou escrita em somente leitura) para a requisicao, ou null.
 * Pura: recebe os direitos ja lidos.
 * @param {Entitlements} ent
 * @param {{method: string, path: string}} r path completo (/api/admin/...)
 * @returns {null | {status: number, body: Record<string, any>}}
 */
export function negacaoPorDireitos(ent, { method, path }) {
  const feature = featuresDaRota(path, method).find((f) => !ent.features.has(f));
  if (feature) {
    return {
      status: 403,
      body: { error: "Este recurso não faz parte do plano da sua conta.", code: "FEATURE_NOT_IN_PLAN", feature },
    };
  }
  const m = String(method || "GET").toUpperCase();
  if (ent.readOnly && !LEITURA.has(m) && !LIVRES_EM_SO_LEITURA.some((re) => re.test(caminhoDaIsencao(path)))) {
    return {
      status: 423,
      body: {
        error: MSG_SO_LEITURA[ent.readOnlyReason] || MSG_SO_LEITURA.read_only,
        code: "ACCOUNT_READ_ONLY",
        status: ent.status,
        reason: ent.readOnlyReason,
      },
    };
  }
  return null;
}

/**
 * Le (uma vez por requisicao) os direitos da conta da clinica ativa e devolve a negacao ou null.
 * Clinica sem conta: fora do SaaS segue sem restricao (dados antigos do SQLite); no SaaS nega.
 * Grava `req.entitlements` (null = sem restricao).
 * @param {import("../data/types.mjs").Db} db
 * @param {any} req precisa de `req.clinic`
 * @param {{obter?: typeof getEntitlements, env?: Record<string, string|undefined>}} [opts]
 */
export async function conferirDireitos(db, req, { obter = getEntitlements, env = process.env } = {}) {
  const path = String(req.originalUrl || req.url || "").split("?")[0];
  try {
    if (req.entitlements === undefined) {
      const accountId = req.clinic?.account_id;
      if (!accountId) {
        if (saas(env)) throw new Error("clinica sem conta");
        req.entitlements = null;
      } else {
        req.entitlements = await obter(db, accountId, { env });
      }
    }
  } catch (e) {
    req.entitlements = undefined;
    console.error?.(`[direitos] negado por erro: ${/** @type {any} */ (e)?.message || e}`);
    return NEGADO_ERRO;
  }
  if (req.entitlements === null) return null;
  return negacaoPorDireitos(req.entitlements, { method: req.method, path });
}

/**
 * Middleware: escrita bloqueada em somente leitura (e recurso fora do plano), fail-closed.
 * Precisa de `req.clinic` (depois do activeClinic); no painel ja roda dentro do activeClinic.
 * @param {import("../data/types.mjs").Db} db
 */
export function enforceWriteAccess(db, opts = {}) {
  return async function writeAccess(req, res, next) {
    if (!req.clinic) return res.status(NEGADO_ERRO.status).json(NEGADO_ERRO.body);
    const neg = await conferirDireitos(db, req, opts);
    if (neg) return res.status(neg.status).json(neg.body);
    return next();
  };
}

/**
 * Middleware: exige o recurso no plano da conta. Usa os direitos ja lidos nesta requisicao
 * (`req.entitlements`); se ninguem leu, nega (503), nunca libera.
 * @param {string} key
 */
export function requireFeature(key) {
  return function feature(req, res, next) {
    if (req.entitlements === null) return next(); // instalacao propria sem plano
    if (!req.entitlements) return res.status(NEGADO_ERRO.status).json(NEGADO_ERRO.body);
    if (!req.entitlements.features.has(key)) {
      return res.status(403).json({ error: "Este recurso não faz parte do plano da sua conta.", code: "FEATURE_NOT_IN_PLAN", feature: key });
    }
    return next();
  };
}
