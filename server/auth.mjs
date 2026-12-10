import crypto from "node:crypto";
import { ensureDemoDay } from "./demo-day.mjs";
import express from "express";
import { isSaasMode, metaConta } from "./contas.mjs";
import { conferirDireitos } from "./billing/entitlements.mjs";
import { SUPORTE_COOKIE, clearSuporteCookie, encerrarImpersonacao, lerCookieSuporte } from "./platform/impersonacao.mjs";
import {
  getDummyPasswordHash,
  hashPassword,
  hashSecret,
  makeId,
  makeToken,
  passwordNeedsRehash,
  safeJsonParse,
  verifyPassword,
  verifyPasswordAsync,
} from "./db.mjs";
import {
  DEMO_API_KEY,
  DEMO_EMAIL,
  DEMO_PASSWORD,
  audit,
  checkSetupToken,
  getClientIp,
  getSessionPolicy,
  getSetupToken,
  isDemoEnabled,
  isSetupTokenRequired,
  lembrarOrigem,
  soCookieHost,
} from "./security.mjs";

import { montarRotasDeSeguranca } from "./auth-seguranca.mjs";
import { conferirSegundoFator } from "./totp-equipe.mjs";

export { getClientIp } from "./security.mjs";

export const SESSION_COOKIE_NAME = "pulso_session";
/**
 * Em HTTPS a sessao vai no cookie __Host-pulso_session (revisao M8, menor 9): o navegador so o
 * aceita sem Domain, com Secure e Path=/, entao um subdominio de clinica nao consegue gravar um
 * cookie de sessao que o app leia (cookie tossing). O nome antigo ainda e lido por uma versao.
 */
export const SESSION_COOKIE_HOST = `__Host-${SESSION_COOKIE_NAME}`;

/**
 * Token da sessao do pedido. Revisao M11 (publico I-2): em HTTPS (ou com a raiz em producao) so o
 * __Host-; o nome antigo so vale em HTTP de dev, onde e o unico que o app grava.
 * @param {Record<string, string>} cookies
 * @param {{ secure?: boolean } | null} [req]
 */
export function lerCookieSessao(cookies, req = null) {
  if (soCookieHost(req)) return cookies[SESSION_COOKIE_HOST] || "";
  return cookies[SESSION_COOKIE_HOST] || cookies[SESSION_COOKIE_NAME] || "";
}
/** Sessao de impersonacao de suporte (M6-T9): cookie proprio, a sessao do superadmin fica intacta. */
export const SUPORTE_COOKIE_NAME = SUPORTE_COOKIE;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 min
const RATE_LIMIT_MAX_ATTEMPTS = 12;
const LOGIN_MAX_FAILS_PER_ACCOUNT = 8; // por conta, de qualquer IP
const LOGIN_MAX_FAILS_PER_IP = 30; // por IP, somando todas as contas
const MIN_PASSWORD_LENGTH = 10;
const LAST_SEEN_WRITE_INTERVAL_MS = 60 * 1000;

/**
 * Limitador de tentativas por chave dentro de uma janela fixa. Interface:
 *   check(key) -> { allowed, remaining, retryAfterSec }
 *   hit(key)                 conta uma tentativa
 *   take(key) -> { ...check, token }  reserva atomica (check + hit); token identifica a janela
 *   release(key, token)      devolve a reserva, so se a janela ainda for a mesma
 *   reset(key)
 *
 * Com `db` (o app sempre passa, spec D8/M3-T5): contagem na tabela `rate_limits`, compartilhada
 * entre as instancias da API; os metodos devolvem Promise (chame com `await`). Sem `db` (testes
 * de unidade e scripts): Map no processo, sincrono. `scope` separa limitadores diferentes que
 * usam a mesma tabela.
 */
export function createRateLimiter({
  windowMs = RATE_LIMIT_WINDOW_MS,
  maxAttempts = RATE_LIMIT_MAX_ATTEMPTS,
  db = null,
  scope = "",
  // Com banco, sem `now` o relogio e o do banco (revisao do M3b, menor 2): instancias com o
  // relogio do host fora de hora nao abrem nem fecham janela antes da hora. `now`: testes.
  now = null,
} = {}) {
  if (db) return createDbRateLimiter({ db, windowMs, maxAttempts, scope, now });
  return createMemoryRateLimiter({ windowMs, maxAttempts });
}

function createMemoryRateLimiter({ windowMs, maxAttempts }) {
  const buckets = new Map();
  let seq = 0; // identifica a janela de cada reserva

  function cleanup(now) {
    if (buckets.size < 250) return;
    for (const [key, entry] of buckets.entries()) {
      if (now - entry.windowStart >= windowMs) {
        buckets.delete(key);
      }
    }
  }

  return {
    check(key) {
      const now = Date.now();
      cleanup(now);
      const entry = buckets.get(key);
      if (!entry || now - entry.windowStart >= windowMs) {
        return { allowed: true, remaining: maxAttempts, retryAfterSec: 0 };
      }
      if (entry.count >= maxAttempts) {
        const retryAfterSec = Math.max(1, Math.ceil((entry.windowStart + windowMs - now) / 1000));
        return { allowed: false, remaining: 0, retryAfterSec };
      }
      return { allowed: true, remaining: maxAttempts - entry.count, retryAfterSec: 0 };
    },
    hit(key) {
      const now = Date.now();
      const entry = buckets.get(key);
      if (!entry || now - entry.windowStart >= windowMs) {
        buckets.set(key, { count: 1, windowStart: now, seq: ++seq });
      } else {
        entry.count += 1;
      }
    },
    // Reserva a tentativa de forma sincrona (check + hit sem await no meio): em rajada paralela
    // so `maxAttempts` passam. Devolve `token` (identifica a janela da reserva); quem nao deve ser contado
    // devolve com release(key, token), que so desconta se a janela ainda for a mesma.
    take(key) {
      const gate = this.check(key);
      if (!gate.allowed) return { ...gate, token: null };
      this.hit(key);
      return { ...gate, token: buckets.get(key).seq };
    },
    release(key, token) {
      const entry = buckets.get(key);
      if (!entry || token == null || entry.seq !== token) return;
      entry.count -= 1;
      if (entry.count <= 0) buckets.delete(key);
    },
    reset(key) {
      buckets.delete(key);
    },
  };
}

// Janela nova (nao existe ou venceu) ou mais uma tentativa na atual, numa instrucao so: duas
// instancias (ou duas requisicoes) na mesma chave nunca leem o mesmo contador. `excluded`
// traz o "agora" (window_start) e a janela nova. Com o WHERE (so no take), a linha cheia nao e
// atualizada e o RETURNING vem vazio: tentativa negada.
const rlUpsert = (agora, expira) => `
  INSERT INTO rate_limits (key, window_id, window_start, count, expires_at) VALUES (?, ?, ${agora}, 1, ${expira})
  ON CONFLICT (key) DO UPDATE SET
    count = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN 1 ELSE rate_limits.count + 1 END,
    window_id = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN excluded.window_id ELSE rate_limits.window_id END,
    window_start = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN excluded.window_start ELSE rate_limits.window_start END,
    expires_at = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN excluded.expires_at ELSE rate_limits.expires_at END`;
const rlTake = (agora, expira) => `${rlUpsert(agora, expira)}
  WHERE rate_limits.expires_at <= excluded.window_start OR rate_limits.count < ?
  RETURNING count, window_id`;

/** "Agora" em ms desde a epoca, no relogio do banco. */
const AGORA_MS_SQL = "CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)";

function createDbRateLimiter({ db, windowMs, maxAttempts, scope, now }) {
  const chave = (key) => (scope ? `${scope}|${key}` : String(key));
  const novaJanela = () => crypto.randomBytes(8).toString("hex");
  const janela = Math.max(1, Math.round(Number(windowMs)));
  // Relogio do banco (padrao) ou o injetado (testes): o mesmo SQL, com o instante como parametro.
  const agoraSql = now ? "?" : AGORA_MS_SQL;
  const expiraSql = now ? "?" : `${agoraSql} + ${janela}`;
  const instantes = () => (now ? [now(), now() + janela] : []);
  const UPSERT = rlUpsert(agoraSql, expiraSql);
  const TAKE = rlTake(agoraSql, expiraSql);

  async function check(key) {
    const row = await db.one(`SELECT count, expires_at, ${agoraSql} AS agora FROM rate_limits WHERE key = ?`, [...(now ? [now()] : []), chave(key)]);
    const t = Number(row?.agora);
    if (!row || Number(row.expires_at) <= t) return { allowed: true, remaining: maxAttempts, retryAfterSec: 0 };
    const count = Number(row.count);
    if (count >= maxAttempts) {
      return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((Number(row.expires_at) - t) / 1000)) };
    }
    return { allowed: true, remaining: maxAttempts - count, retryAfterSec: 0 };
  }

  return {
    check,
    async hit(key) {
      await db.run(UPSERT, [chave(key), novaJanela(), ...instantes()]);
    },
    async take(key) {
      const row = await db.one(TAKE, [chave(key), novaJanela(), ...instantes(), maxAttempts]);
      if (!row) {
        const gate = await check(key);
        return { allowed: false, remaining: 0, retryAfterSec: gate.retryAfterSec || 1, token: null };
      }
      return { allowed: true, remaining: maxAttempts - Number(row.count) + 1, retryAfterSec: 0, token: row.window_id };
    },
    async release(key, token) {
      if (token == null) return;
      await db.run("UPDATE rate_limits SET count = count - 1 WHERE key = ? AND window_id = ? AND count > 0", [chave(key), token]);
    },
    async reset(key) {
      await db.run("DELETE FROM rate_limits WHERE key = ?", [chave(key)]);
    },
  };
}

export function parseCookies(req) {
  const header = req.headers?.cookie;
  const result = {};
  if (!header || typeof header !== "string") return result;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    // Nome repetido (um cookie com Domain jogado por outro host, revisao M8 menor 9): fica o
    // primeiro, que o navegador manda antes (o do proprio host com o caminho mais longo).
    if (Object.prototype.hasOwnProperty.call(result, name)) continue;
    try {
      result[name] = decodeURIComponent(rawValue);
    } catch {
      result[name] = rawValue;
    }
  }
  return result;
}

function cookieSessao(req, nome, valor, maxAgeSeconds) {
  const parts = [
    `${nome}=${encodeURIComponent(valor)}`,
    "Path=/",
    "HttpOnly",
    // Strict: o cookie nunca acompanha requisicao iniciada por outro site.
    "SameSite=Strict",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  // req.secure respeita o "trust proxy" (antes o X-Forwarded-Proto era aceito de qualquer um).
  if (req.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

/** Acrescenta (nao sobrescreve) o Set-Cookie: a resposta pode levar o do suporte junto. */
export function setSessionCookie(req, res, rawToken, maxAgeSeconds = getSessionPolicy().maxSeconds) {
  if (req.secure) {
    res.append("Set-Cookie", cookieSessao(req, SESSION_COOKIE_HOST, rawToken, maxAgeSeconds));
    // Migra: o nome antigo sai.
    res.append("Set-Cookie", cookieSessao(req, SESSION_COOKIE_NAME, "", 0));
    return;
  }
  res.append("Set-Cookie", cookieSessao(req, SESSION_COOKIE_NAME, rawToken, maxAgeSeconds));
}

export function clearSessionCookie(req, res) {
  if (req.secure) res.append("Set-Cookie", cookieSessao(req, SESSION_COOKIE_HOST, "", 0));
  res.append("Set-Cookie", cookieSessao(req, SESSION_COOKIE_NAME, "", 0));
}

export function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerified: Boolean(user.email_verified_at),
    role: user.role,
    defaultClinicId: user.default_clinic_id || null,
    avatarUrl: user.avatar_url || "",
    // [upstream-seg] segundo fator da pessoa (TOTP)
    totpEnabled: Boolean(user.totp_enabled),
    totpVerifiedAt: user.totp_verified_at || null,
    createdAt: user.created_at,
  };
}

// ---------------------------------------------------------------------------
// Isolamento multi-clinica: cada usuario so enxerga as clinicas em que e membro.
// ---------------------------------------------------------------------------

export async function getMembershipRole(db, userId, clinicId) {
  if (!userId || !clinicId) return null;
  const row = await db.one("SELECT role FROM clinic_members WHERE user_id = ? AND clinic_id = ? LIMIT 1", [userId, clinicId]);
  return row ? row.role : null;
}

export async function addClinicMember(db, userId, clinicId, role = "owner") {
  await db.run(
    "INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    [userId, clinicId, role, new Date().toISOString()],
  );
}

export async function listClinicsForUser(db, userId) {
  if (!userId) return [];
  const rows = await db.all(`
      SELECT c.id, c.slug, c.name, c.specialty, c.logo_url, c.palette, c.primary_color, c.city, c.state, c.is_demo,
             m.role AS member_role, m.accesses AS member_accesses, m.professional_id AS member_professional_id
      FROM clinics c
      JOIN clinic_members m ON m.clinic_id = c.id AND m.user_id = ?
      ORDER BY c.is_demo DESC, c.created_at ASC
    `, [userId]);
  return rows.map((c) => clinicBrief(c, c.member_role, [...parseAccesses(c.member_accesses, c.member_role, c.member_professional_id)], c.member_professional_id));
}

function clinicBrief(c, role, accesses, professionalId) {
  return {
    id: c.id,
    slug: c.slug,
    name: c.name,
    specialty: c.specialty,
    logoUrl: c.logo_url || "",
    palette: c.palette,
    primaryColor: c.primary_color,
    city: c.city,
    state: c.state,
    isDemo: Boolean(c.is_demo),
    role,
    accesses,
    professionalId: professionalId || null,
  };
}

/**
 * Clinicas da sessao: as do usuario ou, na impersonacao de suporte (M6-T9), so a clinica
 * acessada, com acesso de recepcao.
 * @param {{user: {id: string}, impersonation?: {clinicId: string}|null}} sessao
 */
export async function listClinicsForSession(db, sessao) {
  if (!sessao?.impersonation) return listClinicsForUser(db, sessao?.user?.id);
  const c = await db.one(
    "SELECT id, slug, name, specialty, logo_url, palette, primary_color, city, state, is_demo FROM clinics WHERE id = ?",
    [sessao.impersonation.clinicId],
  );
  return c ? [clinicBrief(c, "atendente", ["recepcao"], null)] : [];
}

function pickDefaultClinicId(db, user, clinics) {
  const preferred = user?.defaultClinicId || user?.default_clinic_id;
  if (preferred && clinics.some((c) => c.id === preferred)) return preferred;
  return clinics[0]?.id || null;
}

/**
 * Resolve a clinica ativa SOMENTE entre as clinicas do usuario logado.
 * Retorna { clinic } ou { error: 403|404 }.
 */
export async function resolveClinicForUser(db, req) {
  const userId = req.user?.id;
  const requested = String(
    req.query?.clinicId || req.headers?.["x-clinic-id"] || req.body?.clinicId || "",
  ).trim();

  if (requested) {
    const found = await db.one(`
        SELECT c.* FROM clinics c
        JOIN clinic_members m ON m.clinic_id = c.id AND m.user_id = ?
        WHERE c.id = ? OR c.slug = ?
        LIMIT 1
      `, [userId, requested, requested]);
    // Mesma resposta para "nao existe" e "nao e sua": nao revela ids de outras clinicas.
    if (!found) return { error: 403 };
    return { clinic: found };
  }

  const fallback =
    (req.user?.defaultClinicId &&
      (await db.one(`
          SELECT c.* FROM clinics c
          JOIN clinic_members m ON m.clinic_id = c.id AND m.user_id = ?
          WHERE c.id = ? LIMIT 1
        `, [userId, req.user.defaultClinicId]))) ||
    (await db.one(`
        SELECT c.* FROM clinics c
        JOIN clinic_members m ON m.clinic_id = c.id AND m.user_id = ?
        ORDER BY c.is_demo DESC, c.created_at ASC LIMIT 1
      `, [userId]));
  return fallback ? { clinic: fallback } : { error: 404 };
}

/*
 * Acessos por equipe (no espirito das lotacoes do PEC/e-SUS APS). Uma pessoa pode ter varios.
 * - recepcao: agenda, fila, conversas, cadastro, tarefas, baixa do pagamento do dia. Nunca prontuario.
 * - enfermagem: fila, escuta inicial, prontuario.
 * - profissional: fila, atendimento, prontuario, exames.
 * - gestao: tudo (dono e administrador).
 * O seletor de espaco do painel e so interface: aqui vale a soma dos acessos da pessoa.
 */
export const ACCESSES = ["recepcao", "enfermagem", "profissional", "gestao"];

export function parseAccesses(raw, role, professionalId = null) {
  const list = String(raw || "")
    .split(",")
    .map((a) => a.trim())
    .filter((a) => ACCESSES.includes(a));
  const set = new Set(list);
  if (set.size === 0) {
    if (role === "atendente") set.add("recepcao");
    else {
      set.add("gestao");
      if (professionalId) set.add("profissional");
    }
  }
  // O dono nunca perde a gestao da propria clinica.
  if (role === "owner") set.add("gestao");
  return set;
}

export async function getMembership(db, userId, clinicId) {
  if (!userId || !clinicId) return null;
  const row = await db.one("SELECT role, accesses, professional_id FROM clinic_members WHERE user_id = ? AND clinic_id = ? LIMIT 1", [userId, clinicId]);
  if (!row) return null;
  return {
    role: row.role,
    professionalId: row.professional_id || null,
    accesses: parseAccesses(row.accesses, row.role, row.professional_id),
  };
}

/** Quem pode ver dado clinico (prontuario, alergia, queixa, sinais vitais, resultado de exame). */
export function hasClinicalAccess(req) {
  const a = req.clinicAccesses;
  return Boolean(a && (a.has("gestao") || a.has("profissional") || a.has("enfermagem")));
}

export function hasAccess(req, ...names) {
  const a = req.clinicAccesses;
  return Boolean(a && (a.has("gestao") || names.some((n) => a.has(n))));
}

/** Rotas de /api/admin que cada acesso alcanca. Gestao alcanca tudo. */
export function isAllowedByAccess(req) {
  const a = req.clinicAccesses || new Set();
  if (a.has("gestao")) return true;
  const path = String(req.originalUrl || "").split("?")[0].replace(/^\/api\/admin/, "") || "/";
  const m = req.method;
  const R = a.has("recepcao");
  const clinical = a.has("profissional") || a.has("enfermagem");

  if (path === "/context") return m === "GET";
  // Status da cobranca (faixas e botoes em somente leitura, M7-T8): todo mundo da clinica le.
  if (path === "/billing/status") return m === "GET";
  // Fila, tarefas, exames e anexos: o roteador de atendimento confere acesso por acao.
  if (/^\/(fila|tarefas|exames|anexos)(\/|$)/.test(path)) return true;
  if (path === "/patients") return m === "GET" || m === "POST";
  // Ficha: recepcao recebe a versao sem dado clinico e nao grava campo clinico (ver filtros).
  if (/^\/patients\/[^/]+$/.test(path)) return m === "GET" || m === "PATCH";
  if (/^\/patients\/[^/]+\/stage$/.test(path)) return R;
  if (/^\/patients\/[^/]+\/notes(\/|$)/.test(path)) return clinical;
  // [upstream-pront] lista clinica estruturada, certificado A1, quebra de vidro, DCB e consentimentos.
  if (/^\/patients\/[^/]+\/(allergies|medications)(\/|$)/.test(path)) return clinical;
  if (/^\/patients\/[^/]+\/break-glass$/.test(path)) return m === "POST" && clinical;
  if (/^\/certificates(\/|$)/.test(path)) return clinical;
  if (path === "/dcb/search") return m === "GET" && clinical;
  // Consentimento LGPD: a recepcao registra na chegada (canal, aviso de privacidade, comunicacao).
  if (/^\/patients\/[^/]+\/consents$/.test(path)) return (m === "GET" || m === "POST") && (clinical || R);
  // Problemas do paciente: enfermagem vê; quem atende abre, resolve e reabre.
  if (/^\/patients\/[^/]+\/problemas(\/|$)/.test(path)) return m === "GET" ? clinical : a.has("profissional");
  if (/^\/patients\/[^/]+\/proposals$/.test(path) || /^\/proposals(\/|$)/.test(path)) return R || a.has("profissional");
  if (path === "/appointments" || path.startsWith("/appointments/")) {
    if (R) return true;
    return m === "GET";
  }
  if (path.startsWith("/whatsapp/")) return R;
  if (/^\/sus\/(search|procedures|cids|ciap2)(\/|$)/.test(path)) return clinical; // [upstream-pront] ciap2
  // Conferir se o SUS aceita o procedimento (idade, sexo, CID, profissão) antes de faturar.
  if (path === "/sus/validate") return m === "POST" && clinical;
  // Meu perfil: cada pessoa vê e ajusta os próprios dados.
  if (path === "/me/perfil") return m === "GET" || m === "PUT";
  // Minha foto: cada pessoa troca a própria (quem atende troca também a do site).
  if (path === "/midia/minha-foto") return m === "POST";
  if (path === "/clinic-services") return m === "GET" && (clinical || R);
  // Recepção fecha contrato com paciente e cobra as parcelas no Pix (o roteador barra convênio).
  if (path === "/contracts") return R && (m === "GET" || m === "POST");
  if (/^\/contracts\/[^/]+$/.test(path) && path !== "/contracts/payers") return R && (m === "GET" || m === "PUT" || m === "DELETE");
  if (/^\/contracts\/[^/]+\/(status|parcelas\/[^/]+\/(pix|recebido))$/.test(path)) return R && m === "POST";
  if (path === "/finance/pix-charge") return R && m === "POST";
  // Caixa de hoje da recepção (o que ela recebeu, por forma de pagamento).
  if (path === "/caixa/hoje") return R && m === "GET";
  // Link da TV com o código (a rota confere se a pessoa é da recepção/gestão daquela clínica).
  if (path === "/tv/chave") return m === "GET";
  // Preço dos serviços para montar o pacote do contrato (só leitura).
  if (path === "/studio/services") return R && m === "GET";
  // Agenda: lista de convênios ativos para escolher quem paga o atendimento.
  if (path === "/contracts/payers") return m === "GET" && (R || clinical);
  return false;
}

/*
 * Acesso de suporte (M6-T9, revisao M6b, Q17): SOMENTE LEITURA e allowlist positiva, mais
 * estreita que a da recepcao. So GET de agenda, consultas, cadastro de pacientes (ficha
 * redigida), profissionais, servicos, configuracoes da clinica/site e status da conexao do
 * WhatsApp. Conversas, midia, exames, anexos, prontuario, contratos, financeiro e IA ficam
 * fora; toda escrita responde 403 SUPPORT_READ_ONLY.
 */
const SUPORTE_LEITURA = [
  /^\/context$/,
  /^\/appointments$/,
  /^\/appointments\/[^/]+$/,
  /^\/patients$/,
  /^\/patients\/[^/]+$/,
  /^\/studio$/,
  /^\/studio\/professionals$/,
  /^\/studio\/services$/,
  /^\/clinic-services$/,
  /^\/whatsapp\/status$/,
];

/** @returns {null | {status: number, body: {error: string, code: string}}} */
export function negacaoDoSuporte(req) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return { status: 403, body: { error: "Acesso de suporte é somente leitura.", code: "SUPPORT_READ_ONLY" } };
  }
  const path = String(req.originalUrl || "").split("?")[0].replace(/^\/api\/admin/, "") || "/";
  if (SUPORTE_LEITURA.some((re) => re.test(path))) return null;
  return { status: 403, body: { error: "O acesso de suporte não inclui esta área.", code: "SUPPORT_FORBIDDEN" } };
}

async function roleGuard(db, req, res, next) {
  if (req.impersonation) {
    const neg = negacaoDoSuporte(req);
    if (neg) {
      await audit(db, req, "access.denied_support", { status: neg.status });
      return res.status(neg.status).json(neg.body);
    }
    return direitosGuard(db, req, res, next);
  }
  if (!isAllowedByAccess(req)) {
    await audit(db, req, "access.denied_role", { meta: { accesses: [...(req.clinicAccesses || [])] }, status: 403 });
    return res.status(403).json({ error: "Seu acesso nesta clínica não inclui esta área.", code: "ROLE_FORBIDDEN" });
  }
  // [upstream-seg] politica da clinica: quem ve prontuario precisa do segundo fator ligado.
  const politica = negacaoPolitica2fa(req);
  if (politica) {
    await audit(db, req, "access.denied_2fa_policy", { status: 403 });
    return res.status(403).json(politica);
  }
  return direitosGuard(db, req, res, next);
}

/**
 * [upstream-seg] Com `clinics.require_2fa_clinical`, quem tem acesso a dado clinico (gestao,
 * profissional, enfermagem) e ainda nao ligou o TOTP so alcanca o contexto, o proprio perfil e a
 * politica (para a gestao poder desligar). O 2FA se liga em /api/auth/2fa, fora de /api/admin.
 */
const LIBERADO_SEM_2FA = [/^\/context$/, /^\/me\/perfil$/, /^\/midia\/minha-foto$/, /^\/billing\/status$/, /^\/clinic\/security-policy$/];
export function negacaoPolitica2fa(req) {
  if (!Number(req.clinic?.require_2fa_clinical)) return null;
  if (req.user?.totpEnabled || !hasClinicalAccess(req)) return null;
  const path = String(req.originalUrl || "").split("?")[0].replace(/^\/api\/admin/, "") || "/";
  if (LIBERADO_SEM_2FA.some((re) => re.test(path))) return null;
  return {
    error: "Esta clínica exige a verificação em duas etapas para quem vê prontuário. Ative em Meu perfil.",
    code: "TOTP_REQUIRED_BY_POLICY",
  };
}

/**
 * Direitos da conta (M7-T2, `enforceWriteAccess` no painel): recurso fora do plano da 403
 * FEATURE_NOT_IN_PLAN, escrita em somente leitura da 423 ACCOUNT_READ_ONLY e erro ao ler os
 * direitos nega (503). Vale para toda rota autenticada da clinica (as de plataforma, auth e
 * cobranca ficam fora: outros routers ou liberadas no modulo).
 */
async function direitosGuard(db, req, res, next) {
  const neg = await conferirDireitos(db, req);
  if (neg) return res.status(neg.status).json(neg.body);
  return next();
}

export const VER_COMO = ["recepcao", "enfermagem", "profissional"];

/**
 * Modo visitante: a gestão vê o sistema como uma equipe (cabeçalho X-Pulso-Ver-Como).
 * O servidor passa a tratar a requisição com os acessos dessa equipe, então o que aparece é o que ela vê de verdade.
 * Só para olhar: nada é gravado nesse modo.
 */
async function applyVerComo(db, req) {
  const ver = String(req.headers?.["x-pulso-ver-como"] || "").trim();
  if (!ver) return null;
  if (!req.clinicAccesses.has("gestao") || !VER_COMO.includes(ver)) {
    return { status: 403, body: { error: "Só a gestão usa o modo visitante.", code: "VISITOR_FORBIDDEN" } };
  }
  req.verComo = ver;
  req.clinicAccesses = new Set([ver]);
  req.clinicRole = "atendente";
  if (ver === "profissional") {
    const wanted = String(req.headers?.["x-pulso-ver-como-prof"] || "").trim();
    const prof =
      (wanted && (await db.one("SELECT id FROM professionals WHERE id = ? AND clinic_id = ? AND active = 1", [wanted, req.clinic.id]))) ||
      (await db.one("SELECT id FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY name LIMIT 1", [req.clinic.id]));
    req.professionalId = prof?.id || null;
  } else {
    req.professionalId = null;
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    return { status: 403, body: { error: "Modo visitante: aqui é só para ver. Saia do modo visitante para fazer alterações.", code: "VISITOR_READ_ONLY" } };
  }
  return null;
}

export function createActiveClinicMiddleware(db) {
  return async function activeClinic(req, res, next) {
    if (req.clinic) return roleGuard(db, req, res, next);
    if (req.impersonation) {
      // Suporte (M6-T9): so a clinica da impersonacao, com acesso de recepcao. O redator
      // clinico tira prontuario, notas e exames das respostas.
      const clinic = await db.one("SELECT * FROM clinics WHERE id = ?", [req.impersonation.clinicId]);
      if (!clinic) return res.status(404).json({ error: "Clínica não encontrada.", code: "CLINIC_NOT_FOUND" });
      req.clinic = clinic;
      req.clinicRole = "atendente";
      req.clinicAccesses = new Set(["recepcao"]);
      req.professionalId = null;
      return roleGuard(db, req, res, next);
    }
    const result = await resolveClinicForUser(db, req);
    if (result.clinic) {
      req.clinic = result.clinic;
      const membership = await getMembership(db, req.user?.id, result.clinic.id);
      req.clinicRole = membership?.role || null;
      req.clinicAccesses = membership?.accesses || new Set();
      req.professionalId = membership?.professionalId || null;
      const visitor = await applyVerComo(db, req);
      if (visitor) return res.status(visitor.status).json(visitor.body);
      return roleGuard(db, req, res, next);
    }
    if (result.error === 403) {
      await audit(db, req, "access.denied_clinic", {
        meta: { requested: String(req.headers?.["x-clinic-id"] || req.query?.clinicId || "").slice(0, 80) },
        status: 403,
      });
      return res.status(403).json({
        error: "Voce nao tem acesso a esta clinica.",
        code: "CLINIC_FORBIDDEN",
      });
    }
    return res.status(404).json({
      error: "Nenhuma clinica vinculada a sua conta.",
      code: "CLINIC_NOT_FOUND",
    });
  };
}

// ---------------------------------------------------------------------------
// Sessoes
// ---------------------------------------------------------------------------

/**
 * @param {{lembrar?: boolean}} [opts] `lembrar: false` para sessao aberta sem login previo
 * (cadastro, redefinicao de senha): quem chega por ali nao prova ser da equipe e nao pode
 * regravar a origem publica dos links.
 */
export async function createSession(db, userId, req, { lembrar = true } = {}) {
  // Quem entra é da equipe: o endereço por onde entrou vira o dos links que vão para o paciente.
  if (req && lembrar) await lembrarOrigem(db, req);
  const rawToken = makeToken(32);
  const tokenHash = hashSecret(rawToken);
  const now = new Date();
  const { maxSeconds } = getSessionPolicy();
  const expiresAt = new Date(now.getTime() + maxSeconds * 1000).toISOString();

  try {
    await db.run("DELETE FROM sessions WHERE expires_at <= ?", [now.toISOString()]);
  } catch {
    // ignora
  }

  await db.run(`
    INSERT INTO sessions (id, user_id, token_hash, expires_at, ip, user_agent, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    makeId("ses"),
    userId,
    tokenHash,
    expiresAt,
    getClientIp(req),
    String(req.headers["user-agent"] || "").slice(0, 200),
    now.toISOString(),
    now.toISOString(),
  ]);

  return { rawToken, expiresAt };
}

/**
 * Sessao da requisicao. Com o cookie de suporte (M6-T9) e `suporte` ligado, devolve a sessao
 * de impersonacao (ou null se ela acabou), sem cair na sessao normal do superadmin.
 * `suporte: false` (rotas /api/platform) le so a sessao normal.
 */
export async function getSessionUser(db, req, { suporte = true } = {}) {
  const cookies = parseCookies(req);
  const tokenSuporte = lerCookieSuporte(cookies, req);
  if (suporte && tokenSuporte) return getSuporteSession(db, tokenSuporte);
  const rawToken = lerCookieSessao(cookies, req);
  if (!rawToken) return null;

  const tokenHash = hashSecret(rawToken);
  const row = await db.one(`
      SELECT
        s.id AS session_id,
        s.expires_at,
        s.last_seen_at,
        s.created_at AS session_created_at,
        s.platform_mfa_at,
        s.locked_at,
        u.id, u.name, u.email, u.role, u.default_clinic_id, u.active, u.created_at, u.email_verified_at,
        u.totp_enabled, u.totp_verified_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.impersonation_id IS NULL
      LIMIT 1
    `, [tokenHash]);

  if (!row || !row.active) return null;
  const now = Date.now();
  const lastSeen = new Date(row.last_seen_at || row.session_created_at).getTime();
  const expired = new Date(row.expires_at).getTime() <= now;
  const idle = now - lastSeen > getSessionPolicy().idleMs;
  if (expired || idle) {
    await db.run("DELETE FROM sessions WHERE id = ?", [row.session_id]);
    return null;
  }
  // [upstream-seg] sessao bloqueada nao renova a ociosidade: ela vence no prazo normal.
  if (!row.locked_at && now - lastSeen > LAST_SEEN_WRITE_INTERVAL_MS) {
    await db.run("UPDATE sessions SET last_seen_at = ? WHERE id = ?", [new Date(now).toISOString(), row.session_id]);
  }

  return {
    sessionId: row.session_id,
    user: sanitizeUser(row),
    platformMfaAt: row.platform_mfa_at || null,
    locked: Boolean(row.locked_at),
    lockedAt: row.locked_at || null,
  };
}

/** Sessao de impersonacao: vale enquanto a impersonacao nao acabou nem expirou e o admin existe. */
async function getSuporteSession(db, rawToken) {
  const row = await db.one(`
      SELECT s.id AS session_id, s.impersonation_id, i.clinic_id AS imp_clinic_id, i.expires_at AS imp_expires_at,
             i.ended_at AS imp_ended_at, i.reason AS imp_reason,
             u.id, u.name, u.email, u.role, u.default_clinic_id, u.active, u.created_at, u.email_verified_at
        FROM sessions s
        JOIN impersonations i ON i.id = s.impersonation_id
        JOIN platform_admins pa ON pa.user_id = s.user_id
        JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.impersonation_id IS NOT NULL
       LIMIT 1
    `, [hashSecret(rawToken)]);
  if (!row || !row.active) return null;
  if (row.imp_ended_at || new Date(row.imp_expires_at).getTime() <= Date.now()) {
    await db.run("DELETE FROM sessions WHERE id = ?", [row.session_id]);
    return null;
  }
  return {
    sessionId: row.session_id,
    user: { ...sanitizeUser(row), defaultClinicId: row.imp_clinic_id },
    platformMfaAt: null,
    impersonation: {
      id: row.impersonation_id,
      clinicId: row.imp_clinic_id,
      expiresAt: row.imp_expires_at,
      adminUserId: row.id,
      reason: row.imp_reason || "",
    },
  };
}

// ---------------------------------------------------------------------------
// Chaves de API v1
// ---------------------------------------------------------------------------

export async function authenticateApiKey(db, req) {
  const authHeader = String(req.headers.authorization || "");
  const headerKey = String(req.headers["x-api-key"] || "");
  let rawKey = "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    rawKey = authHeader.slice(7).trim();
  } else if (headerKey.trim()) {
    rawKey = headerKey.trim();
  }
  if (!rawKey || !rawKey.startsWith("pls_")) return null;

  const keyHash = hashSecret(rawKey);
  const row = await db.one(`
      SELECT id, clinic_id, name, key_prefix, scopes_json, active
      FROM api_keys
      WHERE key_hash = ? AND active = 1
      LIMIT 1
    `, [keyHash]);

  if (!row) return null;

  try {
    await db.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [
      new Date().toISOString(),
      row.id,
    ]);
  } catch {
    // ignora
  }

  return {
    id: row.id,
    clinicId: row.clinic_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    scopes: safeJsonParse(row.scopes_json, ["read", "write"]),
  };
}

/** [upstream-seg] Resposta de quem chega com a sessao bloqueada (tela de bloqueio). */
export const SESSAO_BLOQUEADA = (session) => ({
  error: "Sessão bloqueada. Informe sua senha para desbloquear.",
  code: "SESSION_LOCKED",
  locked: true,
  lockedAt: session?.lockedAt || null,
});

export function createRequireAuth(db) {
  return async function requireAuth(req, res, next) {
    const session = await getSessionUser(db, req);
    if (session?.locked) return res.status(423).json(SESSAO_BLOQUEADA(session));
    if (session) {
      req.user = session.user;
      req.sessionId = session.sessionId;
      req.impersonation = session.impersonation || null;
      return next();
    }
    return res.status(401).json({
      error: "Sessao expirada ou nao autenticada. Faca login para continuar.",
      code: "UNAUTHORIZED",
    });
  };
}

// Chave errada em sequência (adivinhação): 20 tentativas por IP a cada 10 minutos. Um limitador
// por banco (a contagem mora na tabela rate_limits, compartilhada entre as instâncias).
const apiKeyFailuresPorDb = new WeakMap();
function apiKeyFailuresDe(db) {
  let rl = apiKeyFailuresPorDb.get(db);
  if (!rl) {
    rl = createRateLimiter({ db, scope: "apikey", windowMs: 10 * 60 * 1000, maxAttempts: 20 });
    apiKeyFailuresPorDb.set(db, rl);
  }
  return rl;
}

export function createRequireApiKey(db, requiredScope = "read") {
  const apiKeyFailures = apiKeyFailuresDe(db);
  return async function requireApiKey(req, res, next) {
    const ipKey = `apikey:${getClientIp(req)}`;
    const tooMany = (limite) => {
      res.setHeader("Retry-After", String(limite.retryAfterSec));
      return res.status(429).json({ error: "Muitas tentativas com chave inválida. Espere alguns minutos.", code: "RATE_LIMITED" });
    };
    const limite = await apiKeyFailures.check(ipKey);
    if (!limite.allowed) return tooMany(limite);
    const apiKey = await authenticateApiKey(db, req);
    if (!apiKey) {
      // Chave valida nunca reserva vaga; so a falha conta, reservada aqui de forma sincrona
      // (rajada paralela de chaves invalidas: so `maxAttempts` recebem 401, o resto 429).
      const falha = await apiKeyFailures.take(ipKey);
      if (!falha.allowed) return tooMany(falha);
      return res.status(401).json({
        error: "Chave API ausente ou invalida. Envie Authorization: Bearer pls_...",
        code: "INVALID_API_KEY",
      });
    }
    if (requiredScope && !apiKey.scopes.includes(requiredScope) && !apiKey.scopes.includes("*")) {
      return res.status(403).json({
        error: `Esta chave API nao possui permissao '${requiredScope}'.`,
        code: "INSUFFICIENT_SCOPE",
      });
    }
    // Direitos da conta da clinica da chave (M7-T2): recurso `api` e somente leitura.
    const clinica = await db.one("SELECT account_id FROM clinics WHERE id = ?", [apiKey.clinicId]);
    const neg = await conferirDireitos(db, { clinic: clinica || {}, method: req.method, originalUrl: req.originalUrl });
    if (neg) return res.status(neg.status).json(neg.body);
    req.apiKey = apiKey;
    return next();
  };
}

// ---------------------------------------------------------------------------
// Endurecimento na inicializacao
// ---------------------------------------------------------------------------

/**
 * Fora do modo demo: desativa a conta demo se ela ainda usa a senha publica e,
 * se a instalacao ainda nao tem dono, imprime o codigo de instalacao no log.
 */
/**
 * Equipe de demonstração: uma pessoa de cada acesso na clínica demo, para ver o
 * Pulso como a recepção, a enfermagem e o médico veem. Não têm senha conhecida
 * (senha aleatória): só entram pelo botão da demo, e só com o modo demo ligado.
 */
export const DEMO_TEAM = {
  recepcao: { id: "usr_demo_recepcao", email: "recepcao@demo.pulso.clinic", name: "Rita Souza", accesses: "recepcao", professionalId: null },
  enfermagem: { id: "usr_demo_enfermagem", email: "enfermagem@demo.pulso.clinic", name: "Enf. Lia Martins", accesses: "enfermagem", professionalId: null },
  medico: { id: "usr_demo_medico", email: "medico@demo.pulso.clinic", name: "Dr. Rafael Nogueira", accesses: "profissional", professionalId: "prof_rafael" },
};
const DEMO_CLINIC_ID = "cli_helena";

async function ensureDemoMember(db, key) {
  const p = DEMO_TEAM[key];
  if (!p) return null;
  if (!(await db.one("SELECT 1 FROM clinics WHERE id = ?", [DEMO_CLINIC_ID]))) return null;
  const prof = p.professionalId ? await db.one("SELECT 1 FROM professionals WHERE id = ? AND clinic_id = ?", [p.professionalId, DEMO_CLINIC_ID]) : null;
  const now = new Date().toISOString();
  let row = await db.one("SELECT * FROM users WHERE id = ?", [p.id]);
  if (!row) {
    await db.run(`
      INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at)
      VALUES (?, ?, ?, ?, 'atendente', ?, 1, ?)
    `, [p.id, p.name, p.email, hashPassword(crypto.randomBytes(24).toString("base64url")), DEMO_CLINIC_ID, now]);
  } else if (!row.active) {
    await db.run("UPDATE users SET active = 1 WHERE id = ?", [p.id]);
  }
  await db.run(`
    INSERT INTO clinic_members (user_id, clinic_id, role, accesses, professional_id, created_at)
    VALUES (?, ?, 'atendente', ?, ?, ?)
    ON CONFLICT(user_id, clinic_id) DO UPDATE SET accesses = excluded.accesses, professional_id = excluded.professional_id
  `, [p.id, DEMO_CLINIC_ID, p.accesses, prof ? p.professionalId : null, now]);
  return db.one("SELECT * FROM users WHERE id = ?", [p.id]);
}

export async function hardenInstallation(db, { log = console } = {}) {
  if (!isDemoEnabled()) {
    // Equipe da demo fora do ar quando a demo está desligada.
    for (const p of Object.values(DEMO_TEAM)) {
      await db.run("UPDATE users SET active = 0 WHERE id = ? AND active = 1", [p.id]);
      await db.run("DELETE FROM sessions WHERE user_id = ?", [p.id]);
    }
    const demo = await db.one("SELECT id, password_hash FROM users WHERE lower(email) = ? AND active = 1 LIMIT 1", [DEMO_EMAIL]);
    if (demo && verifyPassword(DEMO_PASSWORD, demo.password_hash)) {
      await db.run("UPDATE users SET active = 0 WHERE id = ?", [demo.id]);
      await db.run("DELETE FROM sessions WHERE user_id = ?", [demo.id]);
      log.warn?.(
        `[pulso] Conta demo ${DEMO_EMAIL} (senha publica) foi DESATIVADA porque o modo demo esta desligado.`,
      );
    }
    // Revisao M11 (dados I-1): a chave de API demo tem valor publico (seed.mjs); sem o demo, fora.
    const chaves = await db.run("UPDATE api_keys SET active = 0 WHERE active = 1 AND (id = 'key_demo_01' OR key_hash = ?)", [hashSecret(DEMO_API_KEY)]);
    if (chaves?.changes) log.warn?.("[pulso] Chave de API demo (valor publico) DESATIVADA porque o modo demo esta desligado.");
  }
  const activeUsers = (await db.one("SELECT COUNT(*) AS n FROM users WHERE active = 1"))?.n || 0;
  const totalUsers = (await db.one("SELECT COUNT(*) AS n FROM users"))?.n || 0;
  if (totalUsers === 0 && isSetupTokenRequired()) {
    log.log?.(
      `\n[pulso] Instalacao sem administrador. Codigo de instalacao: ${getSetupToken()}\n` +
        "        Abra /admin e informe esse codigo para criar a conta dona.\n",
    );
  } else if (activeUsers === 0 && totalUsers > 0) {
    log.warn?.(
      "[pulso] Nenhum usuario ativo. Crie um com: node scripts/usuario.mjs --email voce@clinica.com --senha 'SuaSenhaForte'",
    );
  }
}

// ---------------------------------------------------------------------------
// Rotas /api/auth
// ---------------------------------------------------------------------------

function tooMany(res, retryAfterSec, message) {
  res.setHeader("Retry-After", String(retryAfterSec));
  return res.status(429).json({
    error: message || `Muitas tentativas de acesso. Tente novamente em ${retryAfterSec} segundos.`,
    code: "RATE_LIMITED",
    retryAfterSec,
  });
}

/**
 * Revisao M11 (contas menor 4): toda troca de senha (pela pessoa, pela gestao ou pela CLI) gasta
 * o link de redefinicao ainda pendente: ele foi pedido antes e nao pode trocar a senha nova.
 * @param {import("./data/types.mjs").Db} h
 * @param {string} userId
 */
export async function invalidarLinksDeRedefinicao(h, userId) {
  await h.run("UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND kind = 'reset_password' AND used_at IS NULL", [new Date().toISOString(), userId]);
}

export const SUPORTE_NEGADO = { error: "Acesso de suporte: encerre o acesso para mexer na sua conta.", code: "SUPPORT_SESSION" };

export function createAuthRouter(db, { rateLimiter = createRateLimiter({ db, scope: "demo" }) } = {}) {
  const router = express.Router();
  const accountLimiter = createRateLimiter({ db, scope: "conta", maxAttempts: LOGIN_MAX_FAILS_PER_ACCOUNT });
  const ipLimiter = createRateLimiter({ db, scope: "ip", maxAttempts: LOGIN_MAX_FAILS_PER_IP });

  async function getAuthMeta() {
    const userCount = (await db.one("SELECT COUNT(*) AS total FROM users"))?.total || 0;
    const demoUser = await db.one("SELECT id FROM users WHERE lower(email) = ? AND active = 1 LIMIT 1", [DEMO_EMAIL]);
    return {
      // No SaaS (M6-T3) nao ha "primeiro dono": a tela de instalacao nunca aparece.
      needsSetup: !isSaasMode() && userCount === 0,
      setupTokenRequired: !isSaasMode() && userCount === 0 && isSetupTokenRequired(),
      ...metaConta(),
      demoAvailable: isDemoEnabled() && Boolean(demoUser),
      // Pessoas da equipe demo que dá para "ser" no login (só com a clínica demo).
      demoRoles:
        isDemoEnabled() && demoUser && (await db.one("SELECT 1 FROM clinics WHERE id = ?", [DEMO_CLINIC_ID]))
          ? ["gestao", ...Object.keys(DEMO_TEAM)]
          : [],
    };
  }

  async function authPayload(userRow) {
    const user = sanitizeUser(userRow);
    // Sem foto própria: quem atende usa a foto que a clínica já mostra no site.
    if (!user.avatarUrl) {
      const prof = await db.one(`
          SELECT p.avatar_url FROM clinic_members m JOIN professionals p ON p.id = m.professional_id
          WHERE m.user_id = ? AND p.avatar_url != '' ORDER BY (m.clinic_id = ?) DESC LIMIT 1
        `, [user.id, user.defaultClinicId || ""]);
      if (prof?.avatar_url) user.avatarUrl = prof.avatar_url;
    }
    const clinics = await listClinicsForUser(db, user.id);
    return {
      authenticated: true,
      user,
      clinics,
      activeClinicId: pickDefaultClinicId(db, user, clinics),
    };
  }

  router.get("/me", async (req, res) => {
    const meta = await getAuthMeta();
    const session = await getSessionUser(db, req);
    if (!session) {
      // Acesso de suporte que acabou (expirou ou foi encerrado): limpa o cookie e avisa a tela.
      if (lerCookieSuporte(parseCookies(req), req)) {
        clearSuporteCookie(req, res);
        return res.json({ authenticated: false, user: null, suporteEncerrado: true, ...meta });
      }
      return res.json({ authenticated: false, user: null, ...meta });
    }
    const clinics = await listClinicsForSession(db, session);
    if (session.impersonation) {
      // Revisao M7a: a trilha do suporte para o dono da clinica inclui o /me (lista de clinicas).
      req.impersonation = session.impersonation;
      await audit(db, req, "support.read", { userId: session.user.id, clinicId: session.impersonation.clinicId, status: 200 });
    }
    return res.json({
      authenticated: true,
      // [upstream-seg] a tela de bloqueio aparece por cima do painel
      locked: Boolean(session.locked),
      lockedAt: session.lockedAt || null,
      user: session.user,
      clinics,
      activeClinicId: pickDefaultClinicId(db, session.user, clinics),
      ...(session.impersonation
        ? { impersonation: { ...session.impersonation, clinicName: clinics[0]?.name || "" } }
        : {}),
      ...meta,
    });
  });

  router.post("/setup", async (req, res) => {
    const ip = getClientIp(req);
    const gate = await ipLimiter.take(`setup:${ip}`);
    if (!gate.allowed) return tooMany(res, gate.retryAfterSec);
    let setupLiberado = false;
    const liberarSetup = async () => {
      if (setupLiberado) return;
      setupLiberado = true;
      await ipLimiter.release(`setup:${ip}`, gate.token);
    };

    const alreadyConfigured = async (res) => {
      await liberarSetup();
      return res.status(409).json({
        error: "O administrador inicial ja foi configurado. Use a tela de login.",
        code: "ALREADY_CONFIGURED",
      });
    };

    let existingCount;
    try {
      existingCount = (await db.one("SELECT COUNT(*) AS total FROM users"))?.total || 0;
    } catch (err) {
      await liberarSetup(); // erro interno nao e tentativa
      throw err;
    }
    if (existingCount > 0) return alreadyConfigured(res);

    if (!checkSetupToken(req.body?.setupToken)) {
      await audit(db, req, "auth.setup_denied", { status: 403 });
      return res.status(403).json({
        error: "Codigo de instalacao invalido. Ele aparece no log do servidor ao iniciar.",
        code: "INVALID_SETUP_TOKEN",
      });
    }

    await liberarSetup(); // codigo certo: so falha de codigo conta
    const name = String(req.body?.name || "").trim().slice(0, 120);
    const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
    const password = String(req.body?.password || "");

    if (name.length < 2) {
      return res.status(400).json({ error: "Informe o nome do responsavel.", code: "INVALID_NAME" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Informe um e-mail valido.", code: "INVALID_EMAIL" });
    }
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 256) {
      return res.status(400).json({
        error: `A senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`,
        code: "WEAK_PASSWORD",
      });
    }

    const userId = makeId("usr");
    const nowIso = new Date().toISOString();
    const passwordHash = hashPassword(password);

    // Contagem de usuarios + insercao na mesma transacao: setups simultaneos criam um so dono.
    const created = await db.tx(async (tx) => {
      // Postgres (D20): trava a tabela contra INSERT de qualquer origem ate o COMMIT; dois
      // setups (ou setup e outro cadastro) fazem fila e o segundo ve a contagem certa.
      await tx.run("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
      const count = (await tx.one("SELECT COUNT(*) AS total FROM users"))?.total || 0;
      if (count > 0) return false;
      const firstClinic = await tx.one("SELECT id FROM clinics ORDER BY created_at ASC LIMIT 1");
      await tx.run(`
        INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at)
        VALUES (?, ?, ?, ?, 'owner', ?, 1, ?)
      `, [userId, name, email, passwordHash, firstClinic?.id || null, nowIso]);

      // O dono da instalacao assume as clinicas que ja existem nela.
      for (const c of await tx.all("SELECT id FROM clinics")) await addClinicMember(tx, userId, c.id, "owner");
      // ...e as contas sem dono (as clinicas de exemplo do seed). M6-T1.
      await tx.run("UPDATE accounts SET owner_user_id = ?, updated_at = ? WHERE owner_user_id IS NULL", [userId, nowIso]);
      return true;
    });
    if (!created) return alreadyConfigured(res);

    const { rawToken } = await createSession(db, userId, req);
    setSessionCookie(req, res, rawToken);
    await audit(db, req, "auth.setup", { userId, status: 201 });

    const userRow = await db.one("SELECT * FROM users WHERE id = ?", [userId]);
    return res.status(201).json(await authPayload(userRow));
  });

  router.post("/login", async (req, res) => {
    const ip = getClientIp(req);
    const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
    const password = String(req.body?.password || "").slice(0, 256);
    const ipKey = `login-ip:${ip}`;
    const accountKey = `login-acct:${email || "_"}`;

    // Tentativa reservada antes do primeiro await; devolvida se nao for falha (sucesso, erro interno).
    const ipGate = await ipLimiter.take(ipKey);
    if (!ipGate.allowed) return tooMany(res, ipGate.retryAfterSec);
    const accountGate = await accountLimiter.take(accountKey);
    if (!accountGate.allowed) {
      await ipLimiter.release(ipKey, ipGate.token);
      await audit(db, req, "auth.login_locked", { status: 429, meta: { email } });
      return tooMany(
        res,
        accountGate.retryAfterSec,
        `Conta bloqueada temporariamente por excesso de tentativas. Tente em ${accountGate.retryAfterSec} segundos.`,
      );
    }

    if (!email || !password) {
      await accountLimiter.release(accountKey, accountGate.token);
      return res.status(400).json({
        error: "Informe e-mail e senha para entrar.",
        code: "MISSING_CREDENTIALS",
      });
    }

    let userRow;
    let ok;
    try {
      userRow = await db.one("SELECT * FROM users WHERE lower(email) = ? AND active = 1 LIMIT 1", [email]);
      // Sempre calcula um hash, mesmo sem usuario: tempo de resposta igual nos dois casos.
      ok = await verifyPasswordAsync(password, userRow ? userRow.password_hash : getDummyPasswordHash());
    } catch (err) {
      await ipLimiter.release(ipKey, ipGate.token);
      await accountLimiter.release(accountKey, accountGate.token);
      throw err;
    }

    if (!userRow || !ok) {
      await audit(db, req, "auth.login_failed", { userId: userRow?.id || null, status: 401, meta: { email } });
      return res.status(401).json({
        error: "E-mail ou senha incorretos.",
        code: "INVALID_CREDENTIALS",
      });
    }

    // [upstream-seg] Com o 2FA ligado, a senha certa sozinha nao entra: falta o codigo (TOTP ou de
    // recuperacao). Sem codigo, a tentativa e devolvida (nao e falha); codigo errado conta como
    // falha nos dois limitadores, como senha errada.
    let mfa = null;
    if (Number(userRow.totp_enabled)) {
      const codigo = String(req.body?.totpCode || "").trim();
      if (!codigo) {
        await ipLimiter.release(ipKey, ipGate.token);
        await accountLimiter.release(accountKey, accountGate.token);
        return res.status(401).json({
          error: "Informe o código de 6 dígitos do aplicativo autenticador (ou um código de recuperação).",
          code: "TOTP_REQUIRED",
          totpRequired: true,
        });
      }
      const conf = await conferirSegundoFator(db, userRow, codigo);
      if (!conf.ok) {
        await audit(db, req, "auth.totp_failed", { userId: userRow.id, status: 401, meta: { reusado: conf.reusado } });
        return res.status(401).json({
          error: conf.reusado ? "Este código já foi usado. Aguarde o próximo código do aplicativo." : "Código de verificação inválido.",
          code: "INVALID_TOTP",
          totpRequired: true,
        });
      }
      mfa = conf.metodo;
    }

    await ipLimiter.release(ipKey, ipGate.token);
    await accountLimiter.reset(accountKey);
    if (passwordNeedsRehash(userRow.password_hash)) {
      await db.run("UPDATE users SET password_hash = ? WHERE id = ?", [hashPassword(password), userRow.id]);
    }

    const { rawToken } = await createSession(db, userRow.id, req);
    setSessionCookie(req, res, rawToken);
    await audit(db, req, "auth.login", { userId: userRow.id, status: 200, meta: mfa ? { mfa } : undefined });
    return res.json(await authPayload(userRow));
  });

  router.post("/demo-login", async (req, res) => {
    if (!isDemoEnabled()) {
      return res.status(403).json({
        error: "O acesso rapido de demonstracao esta desativado neste ambiente.",
        code: "DEMO_DISABLED",
      });
    }

    const ip = getClientIp(req);
    const rateKey = `demo:${ip}`;
    const gate = await rateLimiter.take(rateKey);
    if (!gate.allowed) return tooMany(res, gate.retryAfterSec);

    // Somente a conta demo. Nunca cai para "o primeiro usuario" (isso entregaria o dono real).
    let owner;
    try {
      owner = await db.one("SELECT * FROM users WHERE lower(email) = ? AND active = 1 LIMIT 1", [DEMO_EMAIL]);
    } catch (err) {
      await rateLimiter.release(rateKey, gate.token);
      throw err;
    }
    // Entrar como alguém da equipe demo (recepção, enfermagem, médico). Só se a dona demo existe.
    const as = String(req.body?.as || "").trim();
    if (as && as !== "gestao" && !DEMO_TEAM[as]) {
      await rateLimiter.release(rateKey, gate.token);
      return res.status(400).json({ error: "Escolha recepção, enfermagem ou médico.", code: "INVALID_DEMO_ROLE" });
    }
    let demoUser;
    try {
      demoUser = owner && DEMO_TEAM[as] ? await ensureDemoMember(db, as) : owner;
    } catch (err) {
      await rateLimiter.release(rateKey, gate.token);
      throw err;
    }

    if (!demoUser) {
      await rateLimiter.release(rateKey, gate.token);
      return res.status(404).json({
        error: "Nenhuma conta de demonstracao disponivel.",
        code: "DEMO_NOT_FOUND",
      });
    }

    // Clínica demo sem ninguém marcado hoje: monta um dia com gente em cada etapa.
    try {
      await ensureDemoDay(db);
    } catch {
      /* a demo abre mesmo sem o dia montado */
    }
    // Login demo nao prova ser da equipe (senha publica): nao regrava a origem dos links (revisao M6b).
    const { rawToken } = await createSession(db, demoUser.id, req, { lembrar: false });
    setSessionCookie(req, res, rawToken);
    await audit(db, req, "auth.demo_login", { userId: demoUser.id, status: 200 });
    return res.json(await authPayload(demoUser));
  });

  router.post("/password", async (req, res) => {
    const session = await getSessionUser(db, req);
    if (!session) {
      return res.status(401).json({ error: "Faca login para continuar.", code: "UNAUTHORIZED" });
    }
    if (session.impersonation) return res.status(403).json(SUPORTE_NEGADO);
    if (session.locked) return res.status(423).json(SESSAO_BLOQUEADA(session));
    const current = String(req.body?.currentPassword || "").slice(0, 256);
    const next = String(req.body?.newPassword || "");
    const accountKey = `login-acct:${String(session.user.email).toLowerCase()}`;
    const gate = await accountLimiter.take(accountKey);
    if (!gate.allowed) return tooMany(res, gate.retryAfterSec);

    let row;
    let senhaOk = false;
    try {
      row = await db.one("SELECT * FROM users WHERE id = ?", [session.user.id]);
      senhaOk = Boolean(row) && (await verifyPasswordAsync(current, row.password_hash));
    } catch (err) {
      await accountLimiter.release(accountKey, gate.token);
      throw err;
    }
    if (!senhaOk) {
      await audit(db, req, "auth.password_change_failed", { userId: session.user.id, status: 401 });
      return res.status(401).json({ error: "Senha atual incorreta.", code: "INVALID_CREDENTIALS" });
    }
    await accountLimiter.release(accountKey, gate.token);
    if (next.length < MIN_PASSWORD_LENGTH || next.length > 256) {
      return res.status(400).json({
        error: `A nova senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`,
        code: "WEAK_PASSWORD",
      });
    }
    await db.run("UPDATE users SET password_hash = ? WHERE id = ?", [hashPassword(next), row.id]);
    // Troca de senha derruba todas as outras sessoes (ex.: celular roubado).
    await db.run("DELETE FROM sessions WHERE user_id = ? AND id != ?", [row.id, session.sessionId]);
    // Revisao M11 (contas menor 4): e o link de redefinicao pendente (pedido por quem tinha a senha antiga).
    await invalidarLinksDeRedefinicao(db, row.id);
    await audit(db, req, "auth.password_changed", { userId: row.id, status: 200 });
    return res.json({ ok: true });
  });

  router.post("/logout", async (req, res) => {
    const cookies = parseCookies(req);
    const rawToken = lerCookieSessao(cookies, req);
    if (rawToken) {
      const session = await getSessionUser(db, req, { suporte: false });
      await db.run("DELETE FROM sessions WHERE token_hash = ?", [hashSecret(rawToken)]);
      if (session) await audit(db, req, "auth.logout", { userId: session.user.id, status: 200 });
    }
    clearSessionCookie(req, res);
    // Sair durante o acesso de suporte (M6-T9) encerra a impersonacao tambem.
    if (lerCookieSuporte(cookies, req)) {
      const sup = await getSessionUser(db, req);
      if (sup?.impersonation) {
        // Revisao M7a: a saida do suporte tambem fica na trilha da clinica.
        req.impersonation = sup.impersonation;
        await audit(db, req, "support.logout", { userId: sup.user.id, clinicId: sup.impersonation.clinicId, status: 200 });
      }
      await encerrarImpersonacao(db, req, lerCookieSuporte(cookies, req));
      clearSuporteCookie(req, res);
    }
    return res.json({ ok: true, authenticated: false });
  });

  // [upstream-seg] 2FA da equipe e bloqueio da sessao (server/auth-seguranca.mjs).
  montarRotasDeSeguranca(router, db, { accountLimiter, tooMany });

  router.post("/logout-all", async (req, res) => {
    const session = await getSessionUser(db, req);
    if (session?.impersonation) return res.status(403).json(SUPORTE_NEGADO);
    if (session) {
      const removed = await db.run("DELETE FROM sessions WHERE user_id = ?", [session.user.id]);
      await audit(db, req, "auth.logout_all", {
        userId: session.user.id,
        status: 200,
        meta: { sessions: Number(removed?.changes || 0) },
      });
    }
    clearSessionCookie(req, res);
    return res.json({ ok: true, authenticated: false });
  });

  return router;
}
