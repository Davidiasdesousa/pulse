// Rotas de conta em /api/auth (M6-T3 e M6-T4): cadastro aberto (so com PULSO_SAAS=1),
// verificacao de e-mail e redefinicao de senha. Montado antes do router de auth antigo, entao
// tambem desliga o /api/auth/setup no modo SaaS.
import express from "express";
import { SUPORTE_NEGADO, addClinicMember, createRateLimiter, createSession, getSessionUser, listClinicsForUser, sanitizeUser, setSessionCookie } from "./auth.mjs";
import { assertLimit, criarConta, isSaasMode, trialDias } from "./contas.mjs";
import { forNoKeyUpdate, lockResource } from "./data/locks.mjs";
import { hashPasswordAsync, hashSecret, makeId, makeToken } from "./db.mjs";
import { inserirClinicaNova } from "./routes-growth.mjs";
import { audit, getClientIp, origemDoApp } from "./security.mjs";

const MIN_PASSWORD_LENGTH = 10;
// Sem espaco, <>, :, ;, virgula, aspas, parenteses, colchetes nem barra invertida: o endereco vai
// para cabecalho de e-mail (To:) e nao pode carregar outro destinatario nem marcacao.
const EMAIL_VALIDO = /^[^\s@<>:;,"()[\]\\]+@[^\s@<>:;,"()[\]\\]+\.[^\s@<>:;,"()[\]\\]+$/;
const HORA = 60 * 60 * 1000;
export const VALIDADE_TOKEN = { verify_email: 24 * HORA, reset_password: HORA };
import { turnstileSecret } from "./turnstile-env.mjs";
const TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function envInt(nome, padrao) {
  const n = Number(process.env[nome]);
  return Number.isInteger(n) && n > 0 ? n : padrao;
}

/**
 * Captcha Turnstile (DUVIDAS Q15). Sem PULSO_TURNSTILE_SECRET fica desligado (dev e testes).
 * @returns {Promise<'ok'|'invalido'|'indisponivel'>}
 */
export async function verificarCaptcha(token, ip, { log = console } = {}) {
  const secret = turnstileSecret();
  if (!secret) return "ok";
  if (!token || typeof token !== "string" || token.length > 4096) return "invalido";
  let j;
  try {
    const r = await fetch(TURNSTILE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(8000),
    });
    j = await r.json();
  } catch {
    return "indisponivel";
  }
  const erros = Array.isArray(j?.["error-codes"]) ? j["error-codes"].map(String) : [];
  // Segredo errado e configuracao nossa, nao do visitante: 503 e log (nao "robo").
  if (erros.some((e) => e === "invalid-input-secret" || e === "missing-input-secret")) {
    log.error?.(`[auth] Turnstile recusou o segredo (${erros.join(", ")}): confira PULSO_TURNSTILE_SECRET`);
    return "indisponivel";
  }
  if (j?.success !== true) return "invalido";
  // Token resolvido em outro site com a mesma chave nao vale: o hostname tem que ser o nosso.
  const esperado = hostConfigurado();
  if (esperado && String(j.hostname || "").toLowerCase() !== esperado) return "invalido";
  return "ok";
}

function hostConfigurado() {
  try {
    return new URL(String(process.env.PULSO_PUBLIC_URL || "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Emite um token de uso unico (so o hash fica no banco) e invalida os anteriores do mesmo tipo.
 * @param {import("./data/types.mjs").Db} db
 * @param {string} userId
 * @param {'verify_email'|'reset_password'} kind
 * @returns {Promise<string>} token cru (vai so no e-mail)
 */
export async function emitirToken(db, userId, kind, now = new Date()) {
  const raw = makeToken(32);
  const iso = now.toISOString();
  await db.tx(async (tx) => {
    await lockResource(tx, "auth-token", `${userId}:${kind}`);
    await tx.run("UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND kind = ? AND used_at IS NULL", [iso, userId, kind]);
    await tx.run(
      "INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [makeId("atk"), userId, kind, hashSecret(raw), new Date(now.getTime() + VALIDADE_TOKEN[kind]).toISOString(), iso],
    );
  });
  return raw;
}

const ERRO_TOKEN = {
  INVALID_TOKEN: "Link inválido. Peça um novo.",
  TOKEN_USED: "Este link já foi usado. Peça um novo se precisar.",
  TOKEN_EXPIRED: "Este link expirou. Peça um novo.",
};

/** Confere o token sem consumir (fora da tx): barra lixo antes de gastar CPU com scrypt. */
async function conferirToken(db, raw, kind) {
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!token || token.length > 200) return { code: "INVALID_TOKEN" };
  const row = await db.one("SELECT used_at, expires_at FROM auth_tokens WHERE token_hash = ? AND kind = ?", [hashSecret(token), kind]);
  if (!row) return { code: "INVALID_TOKEN" };
  if (row.used_at) return { code: "TOKEN_USED" };
  if (new Date(row.expires_at).getTime() <= Date.now()) return { code: "TOKEN_EXPIRED" };
  return {};
}

/**
 * Consome o token dentro da tx (relido com FOR NO KEY UPDATE: dois usos simultaneos, um so passa).
 * @returns {Promise<{userId: string} | {code: keyof typeof ERRO_TOKEN}>}
 */
async function consumirToken(tx, raw, kind) {
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!token || token.length > 200) return { code: "INVALID_TOKEN" };
  const row = await tx.one(`SELECT * FROM auth_tokens WHERE token_hash = ? AND kind = ?${forNoKeyUpdate(tx)}`, [hashSecret(token), kind]);
  if (!row) return { code: "INVALID_TOKEN" };
  if (row.used_at) return { code: "TOKEN_USED" };
  if (new Date(row.expires_at).getTime() <= Date.now()) return { code: "TOKEN_EXPIRED" };
  await tx.run("UPDATE auth_tokens SET used_at = ? WHERE id = ?", [new Date().toISOString(), row.id]);
  return { userId: row.user_id };
}

function tooMany(res, retryAfterSec) {
  res.setHeader("Retry-After", String(retryAfterSec));
  return res.status(429).json({
    error: `Muitas tentativas. Tente novamente em ${retryAfterSec} segundos.`,
    code: "RATE_LIMITED",
    retryAfterSec,
  });
}

/**
 * @param {import("./data/types.mjs").Db} db
 * @param {{mailer: {sendEmail: Function}, log?: {error?: Function}}} opts
 */
export function createContaAuthRouter(db, { mailer, log = console }) {
  const router = express.Router();
  // Limitadores no Postgres (M3-T5, integracao das trilhas): somam entre as instancias da API.
  const signupLimiter = createRateLimiter({ db, scope: "cadastro-ip", windowMs: HORA, maxAttempts: envInt("PULSO_SIGNUP_MAX_POR_IP", 10) });
  const forgotIpLimiter = createRateLimiter({ db, scope: "forgot-ip", maxAttempts: 10 });
  const forgotEmailLimiter = createRateLimiter({ db, scope: "forgot-email-ip", windowMs: HORA, maxAttempts: 5 });
  // Teto global por e-mail (revisao M6b): somando todos os IPs, no maximo 10 links por hora.
  const forgotEmailGlobalLimiter = createRateLimiter({ db, scope: "forgot-email", windowMs: HORA, maxAttempts: envInt("PULSO_FORGOT_MAX_POR_EMAIL", 10) });
  const tokenIpLimiter = createRateLimiter({ db, scope: "token-ip", maxAttempts: 30 });
  const resendLimiter = createRateLimiter({ db, scope: "verificacao-reenvio", windowMs: HORA, maxAttempts: 5 });

  /** E-mail fora da tx; uma falha aqui nunca derruba a requisicao. */
  async function enviar(to, template, data) {
    try {
      await mailer.sendEmail({ to, template, data });
    } catch (e) {
      log.error?.(`[auth] e-mail ${template} nao saiu: ${e?.message || e}`);
    }
  }

  // Links e logo dos e-mails: so a origem configurada (PULSO_PUBLIC_URL, obrigatoria no SaaS),
  // nunca o Host do pedido (um Host forjado mandaria o token para outro site).
  async function enviarVerificacao(req, user) {
    const raw = await emitirToken(db, user.id, "verify_email");
    const origem = await origemDoApp(db);
    await enviar(user.email, "verificar-email", { nome: user.name, link: `${origem}/verificar-email#t=${raw}`, origem });
  }

  async function payloadDoUsuario(userId) {
    const row = await db.one("SELECT * FROM users WHERE id = ?", [userId]);
    const user = sanitizeUser(row);
    const clinics = await listClinicsForUser(db, userId);
    const activeClinicId = clinics.some((c) => c.id === user.defaultClinicId) ? user.defaultClinicId : clinics[0]?.id || null;
    return { authenticated: true, user, clinics, activeClinicId };
  }

  // No SaaS a instalacao nao tem "primeiro dono": o /setup some (o superadmin vem por CLI).
  router.post("/setup", (req, res, next) => {
    if (!isSaasMode()) return next();
    return res.status(404).json({ error: "Endpoint nao encontrado.", code: "NOT_FOUND" });
  });

  router.post("/signup", async (req, res) => {
    if (!isSaasMode()) return res.status(404).json({ error: "Endpoint nao encontrado.", code: "NOT_FOUND" });
    const ip = getClientIp(req);
    const chave = `signup:${ip}`;
    const gate = await signupLimiter.take(chave);
    if (!gate.allowed) return tooMany(res, gate.retryAfterSec);
    const devolver = () => signupLimiter.release(chave, gate.token);

    const name = String(req.body?.name || "").trim().slice(0, 120);
    const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
    const password = String(req.body?.password || "");
    const clinicName = String(req.body?.clinicName || "").trim().slice(0, 140);
    const invalido = async (error, code) => {
      await devolver();
      return res.status(400).json({ error, code });
    };
    if (name.length < 2) return invalido("Informe seu nome.", "INVALID_NAME");
    if (!EMAIL_VALIDO.test(email)) return invalido("Informe um e-mail válido.", "INVALID_EMAIL");
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 256) {
      return invalido(`A senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`, "WEAK_PASSWORD");
    }
    if (clinicName.length < 2) return invalido("Informe o nome da clínica.", "INVALID_CLINIC_NAME");

    const captcha = await verificarCaptcha(req.body?.captchaToken, ip, { log });
    if (captcha === "indisponivel") {
      await devolver();
      return res.status(503).json({ error: "Não deu para validar o captcha agora. Tente de novo.", code: "CAPTCHA_UNAVAILABLE" });
    }
    if (captcha !== "ok") {
      await audit(db, req, "auth.signup_captcha_failed", { status: 400, meta: { email } });
      return res.status(400).json({ error: "Confirme que você não é um robô.", code: "CAPTCHA_INVALID" });
    }

    const passwordHash = await hashPasswordAsync(password); // CPU fora da tx
    const userId = makeId("usr");
    const clinicId = makeId("cli");
    const now = new Date();
    const nowIso = now.toISOString();
    let criado;
    try {
      criado = await db.tx(async (tx) => {
        await lockResource(tx, "usuario-email", email);
        if (await tx.one("SELECT 1 AS x FROM users WHERE lower(email) = ?", [email])) return false;
        await tx.run(
          `INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at)
           VALUES (?, ?, ?, ?, 'owner', NULL, 1, ?)`,
          [userId, name, email, passwordHash, nowIso],
        );
        const trialEndsAt = new Date(now.getTime() + trialDias() * 24 * HORA).toISOString();
        const accountId = await criarConta(tx, { name: clinicName, ownerUserId: userId, status: "trial", trialEndsAt, now });
        await assertLimit(tx, accountId, "clinics");
        await inserirClinicaNova(tx, { id: clinicId, accountId, body: { name: clinicName }, nowIso });
        await tx.run("UPDATE users SET default_clinic_id = ? WHERE id = ?", [clinicId, userId]);
        await addClinicMember(tx, userId, clinicId, "owner");
        return true;
      });
    } catch (e) {
      // Corrida que escapou da trava (ex.: e-mail com outra caixa): a UNIQUE do banco decide.
      const err = /** @type {any} */ (e);
      const emailDuplicado = err?.code === "23505" && /users_email/.test(String(err?.constraint || ""));
      if (emailDuplicado) criado = false;
      else throw e;
    }
    if (!criado) {
      await audit(db, req, "auth.signup_duplicate", { status: 409, meta: { email } });
      return res.status(409).json({ error: "Já existe uma conta com este e-mail. Entre ou redefina a senha.", code: "EMAIL_IN_USE" });
    }

    const { rawToken } = await createSession(db, userId, req, { lembrar: false });
    setSessionCookie(req, res, rawToken);
    await audit(db, req, "auth.signup", { userId, clinicId, status: 201 });
    await enviarVerificacao(req, { id: userId, email, name });
    return res.status(201).json(await payloadDoUsuario(userId));
  });

  router.post("/verify-email", async (req, res) => {
    const ip = getClientIp(req);
    const gate = await tokenIpLimiter.take(`verify:${ip}`);
    if (!gate.allowed) return tooMany(res, gate.retryAfterSec);
    const out = await db.tx(async (tx) => {
      const r = await consumirToken(tx, req.body?.token, "verify_email");
      if ("code" in r) return r;
      await tx.run("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?", [new Date().toISOString(), r.userId]);
      return r;
    });
    if ("code" in out) return res.status(400).json({ error: ERRO_TOKEN[out.code], code: out.code });
    await tokenIpLimiter.release(`verify:${ip}`, gate.token);
    await audit(db, req, "auth.email_verified", { userId: out.userId, status: 200 });
    return res.json({ ok: true });
  });

  router.post("/verify-email/resend", async (req, res) => {
    const session = await getSessionUser(db, req);
    if (!session) return res.status(401).json({ error: "Faca login para continuar.", code: "UNAUTHORIZED" });
    // Revisao M11 (contas menor 3): como /password e /logout-all, nada da conta pela sessao de suporte.
    if (session.impersonation) return res.status(403).json(SUPORTE_NEGADO);
    const row = await db.one("SELECT id, name, email, email_verified_at FROM users WHERE id = ?", [session.user.id]);
    if (row.email_verified_at) return res.json({ ok: true, alreadyVerified: true });
    const gate = await resendLimiter.take(`resend:${row.id}`);
    if (!gate.allowed) return tooMany(res, gate.retryAfterSec);
    await enviarVerificacao(req, row);
    return res.json({ ok: true });
  });

  const RESPOSTA_FORGOT = { ok: true, message: "Se o e-mail estiver cadastrado, enviamos um link para criar uma nova senha." };

  router.post("/forgot", async (req, res) => {
    const ip = getClientIp(req);
    const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
    const ipGate = await forgotIpLimiter.take(`forgot:${ip}`);
    if (!ipGate.allowed) return tooMany(res, ipGate.retryAfterSec);
    if (!EMAIL_VALIDO.test(email)) {
      await forgotIpLimiter.release(`forgot:${ip}`, ipGate.token);
      return res.status(400).json({ error: "Informe um e-mail válido.", code: "INVALID_EMAIL" });
    }
    // A resposta sai antes de qualquer trabalho (exista ou nao a conta, o tempo e o mesmo).
    res.json(RESPOSTA_FORGOT);
    // Por e-mail + IP: ninguem esgota o limite de outra pessoa; estourado, nao faz nada.
    // ...e o teto global do e-mail: muitos IPs juntos tambem nao enchem a caixa de ninguem.
    // Tudo depois da resposta (o limitador agora e no banco): erro aqui so vai para o log.
    setImmediate(() => {
      (async () => {
        const emailGate = await forgotEmailLimiter.take(`forgot:${email}:${ip}`);
        if (!emailGate.allowed) return;
        const globalGate = await forgotEmailGlobalLimiter.take(`forgot-global:${email}`);
        if (!globalGate.allowed) return;
        await mandarRedefinicao(req, email);
      })().catch((e) => log.error?.(`[auth] forgot falhou: ${e?.message || e}`));
    });
  });

  async function mandarRedefinicao(req, email) {
    const user = await db.one("SELECT id, name, email FROM users WHERE lower(email) = ? AND active = 1 LIMIT 1", [email]);
    if (!user) return;
    const raw = await emitirToken(db, user.id, "reset_password");
    const origem = await origemDoApp(db);
    await enviar(user.email, "redefinir-senha", { nome: user.name, link: `${origem}/redefinir-senha#t=${raw}`, origem });
    await audit(db, req, "auth.password_reset_requested", { userId: user.id, status: 200 });
  }

  router.post("/reset", async (req, res) => {
    const ip = getClientIp(req);
    const gate = await tokenIpLimiter.take(`reset:${ip}`);
    if (!gate.allowed) return tooMany(res, gate.retryAfterSec);
    const password = String(req.body?.password || "");
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 256) {
      await tokenIpLimiter.release(`reset:${ip}`, gate.token);
      return res.status(400).json({ error: `A nova senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`, code: "WEAK_PASSWORD" });
    }
    // Token primeiro: o scrypt so roda para um link valido (a tx confere de novo com a linha travada).
    const previo = await conferirToken(db, req.body?.token, "reset_password");
    if ("code" in previo) return res.status(400).json({ error: ERRO_TOKEN[previo.code], code: previo.code });
    const passwordHash = await hashPasswordAsync(password);
    const out = await db.tx(async (tx) => {
      const r = await consumirToken(tx, req.body?.token, "reset_password");
      if ("code" in r) return r;
      const nowIso = new Date().toISOString();
      // Conta nao verificada (regra da revisao do M6a): quem tinha a senha antes pode ter
      // deixado chaves de API; elas caem junto com a senha antiga.
      const antes = await tx.one(`SELECT email_verified_at FROM users WHERE id = ?${forNoKeyUpdate(tx)}`, [r.userId]);
      if (antes && !antes.email_verified_at) {
        const rev = await tx.run(
          `UPDATE api_keys SET active = 0
            WHERE active = 1 AND created_at <= ?
              AND clinic_id IN (SELECT c.id FROM clinics c JOIN accounts a ON a.id = c.account_id WHERE a.owner_user_id = ?)`,
          [nowIso, r.userId],
        );
        r.chavesRevogadas = rev.changes;
      }
      // Quem abriu o link provou ser dono da caixa: o e-mail fica verificado tambem.
      await tx.run("UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?", [passwordHash, nowIso, r.userId]);
      // A redefinicao derruba todas as sessoes abertas (a nova e criada logo abaixo).
      await tx.run("DELETE FROM sessions WHERE user_id = ?", [r.userId]);
      return r;
    });
    if ("code" in out) return res.status(400).json({ error: ERRO_TOKEN[out.code], code: out.code });
    await tokenIpLimiter.release(`reset:${ip}`, gate.token);
    const user = await db.one("SELECT id, active, totp_enabled FROM users WHERE id = ?", [out.userId]);
    await audit(db, req, "auth.password_reset", { userId: out.userId, status: 200, meta: { chavesRevogadas: out.chavesRevogadas || 0 } });
    if (!user?.active) return res.json({ ok: true, authenticated: false });
    // [upstream-seg] Com o 2FA ligado, o link do e-mail troca a senha mas nao entra: o login pede
    // o codigo do aplicativo (o e-mail sozinho nao vale como segundo fator).
    if (Number(user.totp_enabled)) return res.json({ ok: true, authenticated: false, totpRequired: true });
    const { rawToken } = await createSession(db, out.userId, req, { lembrar: false });
    setSessionCookie(req, res, rawToken);
    return res.json({ ok: true, ...(await payloadDoUsuario(out.userId)) });
  });

  return router;
}
