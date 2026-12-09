import crypto from "node:crypto";
import net from "node:net";
import { makeId } from "./db.mjs";
import { AUDIT_GENESIS_HASH, computeAuditEntryHash, gravarNaCadeia, verifyAuditChain } from "./auditoria-cadeia.mjs";
import { configDeHosts, normalizarHost } from "./hosts.mjs";
import { turnstileSecret, turnstileSiteKey } from "./turnstile-env.mjs";

/**
 * Camada de seguranca do Pulso.
 *
 * Variaveis de ambiente:
 *  - NODE_ENV=production      liga o modo producao (demo desligado, CORS fechado, codigo de instalacao).
 *  - PULSO_DEMO=1|0           forca o modo demonstracao ligado/desligado (padrao: ligado fora de producao).
 *  - PULSO_TRUST_PROXY=...    valor do "trust proxy" do Express (ex.: 1, "loopback", "10.0.0.0/8").
 *                             So configure se o Pulso estiver atras de um proxy reverso (Traefik, Nginx).
 *  - PULSO_SETUP_TOKEN=...    codigo de instalacao fixo (senao um aleatorio e impresso no log).
 *  - PULSO_CORS_ORIGIN=a,b    origens extras autorizadas a chamar a API com cookie.
 *  - PULSO_SESSION_IDLE_HOURS / PULSO_SESSION_MAX_DAYS   expiracao da sessao.
 */

export function isProduction() {
  return process.env.NODE_ENV === "production";
}

export function isDemoEnabled() {
  if (process.env.PULSO_DISABLE_DEMO_LOGIN === "1") return false;
  if (process.env.PULSO_DEMO === "1") return true;
  if (process.env.PULSO_DEMO === "0") return false;
  return !isProduction();
}

export const DEMO_EMAIL = "admin@pulso.clinic";
export const DEMO_PASSWORD = "pulso2026";
/** Chave de API da clinica de exemplo (valor publico no repositorio): so vale com o demo ligado. */
export const DEMO_API_KEY = "pls_live_demo_helena_2026_pulso";

/**
 * Revisao M11 (publico I-2): so o cookie com prefixo __Host- vale neste pedido? Sim em HTTPS e
 * sempre que a raiz (PULSO_ROOT_DOMAIN) estiver configurada com a URL publica em https (producao):
 * o nome antigo, sem prefixo, pode ser gravado por um subdominio irmao com Domain=<raiz> (cookie
 * tossing). Em HTTP de dev, o nome antigo e o unico que existe.
 * @param {{ secure?: boolean } | null | undefined} req
 */
export function soCookieHost(req, env = process.env) {
  if (req?.secure) return true;
  if (!String(env.PULSO_ROOT_DOMAIN || "").trim()) return false;
  return /^https:\/\//i.test(String(env.PULSO_PUBLIC_URL || "").trim());
}

export { AUDIT_GENESIS_HASH, computeAuditEntryHash, verifyAuditChain };

export function getTrustProxySetting() {
  const raw = String(process.env.PULSO_TRUST_PROXY || "").trim();
  if (!raw) return "loopback";
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

export function getSessionPolicy() {
  const idleHours = Number(process.env.PULSO_SESSION_IDLE_HOURS || 8);
  const maxDays = Number(process.env.PULSO_SESSION_MAX_DAYS || 7);
  return {
    idleMs: Math.max(0.25, idleHours) * 60 * 60 * 1000,
    maxSeconds: Math.max(1, maxDays) * 24 * 60 * 60,
  };
}

// ---------------------------------------------------------------------------
// Codigo de instalacao: em producao, a tela "criar administrador" so aceita quem
// tem acesso ao log do servidor. Impede que um estranho chegue primeiro numa
// instalacao recem-publicada e vire dono dela.
// ---------------------------------------------------------------------------
let setupToken = null;

export function isSetupTokenRequired() {
  return Boolean(process.env.PULSO_SETUP_TOKEN) || isProduction();
}

export function getSetupToken() {
  if (process.env.PULSO_SETUP_TOKEN) return String(process.env.PULSO_SETUP_TOKEN);
  if (!setupToken) setupToken = crypto.randomBytes(9).toString("base64url");
  return setupToken;
}

export function checkSetupToken(candidate) {
  if (!isSetupTokenRequired()) return true;
  const expected = Buffer.from(getSetupToken());
  const given = Buffer.from(String(candidate || "").trim());
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// ---------------------------------------------------------------------------
// IP do cliente: usa req.ip, que respeita o "trust proxy". Antes o X-Forwarded-For
// era lido direto e qualquer um podia forjar o IP para escapar do limite de tentativas.
// ---------------------------------------------------------------------------
// PULSO_CLIENT_IP_HEADER (ex.: cf-connecting-ip): so quando um proxy confiavel na frente SEMPRE
// sobrescreve esse cabecalho com o IP real. No InstaCloud a Cloudflare fica na frente e a borda
// reescreve o X-Forwarded-For com o IP da Cloudflare, entao req.ip seria o mesmo para todos. Valor
// que nao for um IP so (lista, lixo, vazio) e ignorado e vale req.ip.
export function getClientIp(req) {
  const nome = String(process.env.PULSO_CLIENT_IP_HEADER || "").trim().toLowerCase();
  if (nome) {
    const bruto = req.headers?.[nome];
    const valor = typeof bruto === "string" ? bruto.trim() : "";
    if (valor && net.isIP(valor)) return valor.slice(0, 80);
  }
  return String(req.ip || req.socket?.remoteAddress || "0.0.0.0").slice(0, 80);
}

// ---------------------------------------------------------------------------
// Auditoria (LGPD art. 37 / 46): quem fez o que, quando e de onde.
// ---------------------------------------------------------------------------
/** Na sessao de suporte (M6-T9) toda linha da trilha leva quem, por que e qual acesso. */
function comSuporte(req, meta) {
  const imp = req?.impersonation;
  if (!imp) return meta || {};
  return { ...(meta || {}), suporte: { id: imp.id, admin: imp.adminUserId || req?.user?.id || null, motivo: String(imp.reason || "").slice(0, 300) } };
}

export async function audit(db, req, action, { userId, clinicId, status, meta } = {}) {
  const entry = {
    id: makeId("aud"),
    user_id: userId ?? req?.user?.id ?? null,
    clinic_id: clinicId ?? req?.clinic?.id ?? null,
    action: String(action).slice(0, 80),
    method: String(req?.method || "").slice(0, 10),
    path: String(req?.originalUrl || "").split("?")[0].slice(0, 300),
    status: status ?? null,
    ip: req ? getClientIp(req) : "",
    user_agent: String(req?.headers?.["user-agent"] || "").slice(0, 200),
    meta_json: JSON.stringify(comSuporte(req, meta)).slice(0, 2000),
    created_at: new Date().toISOString(),
  };
  try {
    // [upstream-seg] trilha encadeada por clinica (server/auditoria-cadeia.mjs).
    await gravarNaCadeia(db, entry);
  } catch (err) {
    // A linha nunca se perde: sem a cadeia (erro inesperado), entra fora dela (seq NULL), e a
    // verificacao conta essas linhas a parte. Auditoria nunca derruba a requisicao.
    console.error?.("[audit] cadeia falhou:", /** @type {any} */ (err)?.message || err);
    try {
      await db.run(`
        INSERT INTO audit_log (id, user_id, clinic_id, action, method, path, status, ip, user_agent, meta_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [entry.id, entry.user_id, entry.clinic_id, entry.action, entry.method, entry.path, entry.status, entry.ip, entry.user_agent, entry.meta_json, entry.created_at]);
    } catch {
      // ignora
    }
  }
}

const SENSITIVE_READ = /\/(patients|records|notes|prontuario)(\/|$)/i;

const AUDIT_SECRET_KEY = /(password|passphrase|senha|secret|token|key|hash|authorization|cookie|credential|private|totp)/i;

/**
 * [upstream-seg] Nomes dos campos enviados numa escrita, nunca os valores; percorre objetos
 * aninhados e pula campo com cara de segredo (senha, token, codigo).
 * @param {any} value
 */
export function auditFieldPaths(value, { limit = 30, maxDepth = 4 } = {}) {
  /** @type {string[]} */
  const fields = [];
  const visit = (record, prefix = "", depth = 0) => {
    if (!record || typeof record !== "object" || depth > maxDepth || fields.length >= limit) return;
    const entries = Array.isArray(record) ? record.slice(0, limit).map((item, index) => [String(index), item]) : Object.entries(record);
    for (const [rawKey, child] of entries) {
      if (fields.length >= limit) break;
      const key = String(rawKey).slice(0, 40);
      if (!/^[\w-]+$/.test(key) || AUDIT_SECRET_KEY.test(key)) continue;
      const fieldPath = prefix ? `${prefix}.${key}` : key;
      fields.push(fieldPath);
      if (child && typeof child === "object") visit(child, fieldPath, depth + 1);
    }
  };
  visit(value);
  return fields;
}

/**
 * Registra toda alteracao no painel e toda leitura de dado de paciente. Na sessao de suporte
 * (M6-T9) registra TODA requisicao, leitura inclusive, com `meta.suporte` (ver `audit`).
 */
export function createAuditMiddleware(db) {
  return function auditTrail(req, res, next) {
    const mutating = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const sensitiveRead = req.method === "GET" && SENSITIVE_READ.test(req.path);
    res.on("finish", () => {
      if (!req.user) return;
      // req.impersonation so existe depois do requireAuth: decide aqui, no fim da resposta.
      const acao = mutating ? "admin.write" : sensitiveRead ? "admin.read_patient" : req.impersonation ? "support.read" : null;
      if (!acao) return;
      // [upstream-seg] nas escritas, os NOMES dos campos enviados (nunca os valores).
      const changedFields = mutating && req.body && typeof req.body === "object" && !Array.isArray(req.body) ? auditFieldPaths(req.body) : [];
      audit(db, req, acao, { status: res.statusCode, meta: changedFields.length ? { changedFields } : undefined }).catch((err) => console.error?.("[audit] falha:", err?.message || err));
    });
    next();
  };
}

// ---------------------------------------------------------------------------
// Headers de seguranca + Content-Security-Policy
// ---------------------------------------------------------------------------
// Captcha do cadastro (M6-T3, Turnstile): so com a chave configurada o script e o iframe da
// Cloudflare entram na politica.
const TURNSTILE_ORIGEM = "https://challenges.cloudflare.com";
const comTurnstile = () => Boolean(turnstileSiteKey() && turnstileSecret());
const montarCsp = (turnstile) => [
  "default-src 'self'",
  // 'wasm-unsafe-eval' libera só a compilação de WebAssembly (decodificador do corpo 3D), não eval de JavaScript.
  `script-src 'self' 'wasm-unsafe-eval'${turnstile ? ` ${TURNSTILE_ORIGEM}` : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' data: blob:",
  `frame-src 'self'${turnstile ? ` ${TURNSTILE_ORIGEM}` : ""}`,
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");
const CSP = montarCsp(false);
const CSP_TURNSTILE = montarCsp(true);

/**
 * Revisao M11 (publico I-3): HSTS pela classificacao do host (so pela configuracao, sem banco).
 * `includeSubDomains` so nos hosts da plataforma: a raiz, `www.<raiz>`, o app, o host do
 * superadmin e `<slug>.<raiz>` (um nivel). No dominio proprio da clinica (e em host que nao e da
 * plataforma, inclusive sem PULSO_ROOT_DOMAIN) sai so `max-age`: o navegador guardaria por um ano
 * a regra para todos os subdominios dela (webmail, intranet sem HTTPS), sem volta pelo servidor.
 * @param {any} req
 */
export function hstsDoPedido(req) {
  const base = "max-age=31536000";
  let cfg = null;
  try {
    cfg = configDeHosts();
  } catch {
    cfg = null;
  }
  if (!cfg) return base;
  const host = normalizarHost(req.headers?.host);
  if (!host) return base;
  const sufixo = `.${cfg.root}`;
  const daPlataforma =
    host === cfg.root ||
    host === cfg.appHost ||
    (Boolean(cfg.platformHost) && host === cfg.platformHost) ||
    (host.endsWith(sufixo) && !host.slice(0, -sufixo.length).includes("."));
  return daPlataforma ? `${base}; includeSubDomains` : base;
}

export function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), geolocation=(), microphone=(), payment=(), usb=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", comTurnstile() ? CSP_TURNSTILE : CSP);
  if (req.secure) {
    res.setHeader("Strict-Transport-Security", hstsDoPedido(req));
  }
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
}

// ---------------------------------------------------------------------------
// CORS e CSRF
// ---------------------------------------------------------------------------
export function buildAllowedOrigins() {
  return new Set(
    String(process.env.PULSO_CORS_ORIGIN || "")
      .split(",")
      .map((s) => s.trim().replace(/\/$/, ""))
      .filter(Boolean),
  );
}

/**
 * Origem de outro site pode chamar a API com cookie? So as listadas em PULSO_CORS_ORIGIN.
 * Nem outra porta do proprio computador: o navegador manda o cookie para qualquer porta do
 * mesmo host, entao uma pagina em localhost:8080 leria os pacientes. O Vite usa proxy (mesma origem).
 */
export function isCorsOriginAllowed(origin, extraOrigins) {
  if (!origin) return true;
  return extraOrigins.has(origin);
}

/** Origem canonica do host do pedido ja classificado pelo portao (server/host-gate.mjs), ou null. */
function origemDoHostDoPedido(cfg, req) {
  const info = req.hostInfo;
  if (!info || info.kind === "unknown") return null;
  if (info.kind === "app") return cfg.appOrigin;
  if (info.kind === "platform") return cfg.platformOrigin;
  return info.host ? cfg.origem(info.host) : null;
}

function sameHost(origin, req) {
  try {
    return new URL(origin).host === String(req.headers.host || "");
  } catch {
    return false;
  }
}

/**
 * Bloqueia requisicoes que alteram dados (POST/PUT/PATCH/DELETE) vindas de outro site
 * usando o cookie de sessao da vitima (CSRF). Navegadores sempre mandam Origin ou
 * Sec-Fetch-Site; clientes sem navegador (curl, testes, integracoes) nao carregam cookie
 * de vitima, entao passam.
 */
export function createCsrfGuard(extraOrigins, { env = process.env } = {}) {
  return function csrfGuard(req, res, next) {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    const origin = req.headers.origin;
    const fetchSite = String(req.headers["sec-fetch-site"] || "");
    const cfg = req.hostCfg || configDeHosts(env);
    let ok;
    if (origin && origin !== "null") {
      // Com a raiz (M8-T7), a origem tem de ser exatamente a do host classificado (esquema e porta
      // da PULSO_PUBLIC_URL), nunca so "o mesmo Host": os subdominios das clinicas sao same-site
      // com o app, e o cookie SameSite=Strict iria junto num POST vindo de um deles.
      ok = (cfg ? origin === origemDoHostDoPedido(cfg, req) : sameHost(origin, req)) || isCorsOriginAllowed(origin, extraOrigins);
    } else if (origin === "null") {
      ok = false;
    } else if (fetchSite) {
      ok = fetchSite === "same-origin" || fetchSite === "none";
    } else {
      ok = true;
    }
    if (ok) return next();
    return res.status(403).json({
      error: "Requisicao bloqueada: origem nao autorizada.",
      code: "CSRF_BLOCKED",
    });
  };
}

// ---------------------------------------------------------------------------
// Endereço público dos links (confirmação, triagem, proposta, Pix, .ics).
// Nunca vem do pedido de quem não está logado: um Host/X-Forwarded-Host forjado no agendamento
// faria o link do paciente apontar para outro site. Ordem: PULSO_PUBLIC_URL; o endereço por onde
// a equipe entrou no painel (gravado no login); 127.0.0.1 na porta do servidor.
function normalizarOrigem(valor) {
  try {
    const u = new URL(String(valor || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Origem do pedido de quem está logado (req.protocol respeita o "trust proxy"; X-Forwarded-Host cru não). */
export function origemDoPainel(req, envVars = process.env) {
  // Com a raiz (M8), o painel so abre no host do app: a origem e sempre a dele.
  const cfg = configDeHosts(envVars);
  if (cfg) return cfg.appOrigin;
  const env = normalizarOrigem(envVars.PULSO_PUBLIC_URL);
  if (env) return env;
  const host = String(req.get?.("host") || "").trim();
  return /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) ? `${req.protocol}://${host}` : `http://127.0.0.1:${process.env.PORT || 4320}`;
}

/** Chamado quando alguém da equipe entra: guarda o endereço por onde a clínica usa o Pulso. */
export async function lembrarOrigem(db, req) {
  // No SaaS a origem e sempre a PULSO_PUBLIC_URL (obrigatoria): nada vem do Host de um pedido.
  if (process.env.PULSO_SAAS === "1" || normalizarOrigem(process.env.PULSO_PUBLIC_URL) || configDeHosts()) return;
  const origem = normalizarOrigem(origemDoPainel(req));
  if (!origem) return;
  try {
    await db.run("INSERT INTO pulso_config (key, value, updated_at) VALUES ('origem_publica', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", [origem, new Date().toISOString()]);
  } catch {
    // sem a origem gravada, cai no padrão
  }
}

/**
 * Origem do app (painel e API) para links que saem sem pedido logado: e-mails da conta e da
 * cobranca. Links do paciente usam `publicOriginFor(clinic)` (server/origens.mjs, M8-T4).
 */
export async function origemDoApp(db, envVars = process.env) {
  const cfg = configDeHosts(envVars);
  if (cfg) return cfg.appOrigin;
  const env = normalizarOrigem(envVars.PULSO_PUBLIC_URL);
  if (env) return env;
  try {
    const row = await db.one("SELECT value FROM pulso_config WHERE key = 'origem_publica'", []);
    const salva = normalizarOrigem(row?.value);
    if (salva) return salva;
  } catch {
    // ignora
  }
  return `http://127.0.0.1:${process.env.PORT || 4320}`;
}
