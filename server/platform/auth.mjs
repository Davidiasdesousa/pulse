// Autenticacao da plataforma (M6-T6, D12): superadmin = usuario em platform_admins, com TOTP
// obrigatorio. Login normal (/api/auth/login) + codigo TOTP; a sessao ganha platform_mfa_at,
// que vale 12 h. O segredo TOTP fica cifrado no cofre (server/secrets.mjs).
import crypto from "node:crypto";
import express from "express";
import QRCode from "qrcode";
import { createRateLimiter, getSessionUser } from "../auth.mjs";
import { decryptSecret, encryptSecret } from "../secrets.mjs";
import { getClientIp } from "../security.mjs";
import { auditarPlataforma } from "./audit.mjs";
import { novoSegredoTotp, otpauthUri, totpVerify } from "./totp.mjs";

export const PLATFORM_MFA_HORAS = 12;
export const PLATFORM_ROLES = ["owner", "support"];

export const ATIVACAO_HORAS = 24;
const ALFABETO_ATIVACAO = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sem 0/O, 1/I

const hashAtivacao = (codigo) =>
  crypto.createHash("sha256").update(String(codigo || "").toUpperCase().replace(/[^A-Z0-9]/g, "")).digest("hex");

/**
 * Codigo de ativacao do TOTP (revisao M6b): gerado pela CLI, uso unico, vale 24 h. So o hash
 * fica no banco. Devolve o codigo cru (XXXX-XXXX-XXXX) ou null se o admin nao existe ou ja
 * tem o TOTP ativo.
 * @param {import("../data/types.mjs").Db} db
 */
export async function emitirCodigoAtivacao(db, userId, agora = new Date()) {
  const bytes = crypto.randomBytes(12);
  const cru = Array.from(bytes, (b) => ALFABETO_ATIVACAO[b % ALFABETO_ATIVACAO.length]).join("");
  const codigo = cru.match(/.{4}/g).join("-");
  const expira = new Date(agora.getTime() + ATIVACAO_HORAS * 3_600_000).toISOString();
  const r = await db.run(
    "UPDATE platform_admins SET totp_activation_hash = ?, totp_activation_expires_at = ? WHERE user_id = ? AND totp_enabled_at IS NULL",
    [hashAtivacao(codigo), expira, userId],
  );
  return r.changes === 1 ? codigo : null;
}

/** O codigo de ativacao confere com o do admin e ainda vale? (comparacao em tempo constante) */
function ativacaoValida(admin, codigo) {
  if (!admin.totp_activation_hash || !admin.totp_activation_expires_at) return false;
  if (new Date(admin.totp_activation_expires_at).getTime() <= Date.now()) return false;
  const a = Buffer.from(hashAtivacao(codigo), "hex");
  const b = Buffer.from(String(admin.totp_activation_hash), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** @param {import("../data/types.mjs").Db} db */
export async function getPlatformAdmin(db, userId) {
  if (!userId) return null;
  return (await db.one("SELECT * FROM platform_admins WHERE user_id = ?", [userId])) || null;
}

/** O 2FA desta sessao ainda vale? */
export function mfaValido(platformMfaAt, agora = Date.now()) {
  const t = platformMfaAt ? new Date(platformMfaAt).getTime() : NaN;
  return Number.isFinite(t) && agora - t < PLATFORM_MFA_HORAS * 3_600_000 && t <= agora + 60_000;
}

function mfaExpiraEm(platformMfaAt) {
  return platformMfaAt ? new Date(new Date(platformMfaAt).getTime() + PLATFORM_MFA_HORAS * 3_600_000).toISOString() : null;
}

/**
 * Le sessao + admin sem exigir MFA. Devolve `{session, admin}` ou `{erro: [status, corpo]}`.
 * Sessao de suporte (impersonacao) nunca conta: a rota de plataforma le so a sessao normal.
 */
async function lerAdmin(db, req) {
  const session = await getSessionUser(db, req, { suporte: false });
  if (!session) return { erro: [401, { error: "Faça login para continuar.", code: "UNAUTHORIZED" }] };
  const admin = await getPlatformAdmin(db, session.user.id);
  if (!admin) return { erro: [403, { error: "Área restrita à equipe da plataforma.", code: "PLATFORM_FORBIDDEN" }] };
  return { session, admin };
}

/**
 * Middleware das rotas /api/platform: sessao (401), admin da plataforma (403), 2FA valido
 * nesta sessao (401 MFA_REQUIRED) e, se pedido, o papel (`owner` > `support`, 403).
 * @param {import("../data/types.mjs").Db} db
 * @param {'owner'|'support'} [role]
 */
export function requirePlatformAdmin(db, role) {
  return async function platformAdmin(req, res, next) {
    const r = await lerAdmin(db, req);
    if (r.erro) return res.status(r.erro[0]).json(r.erro[1]);
    if (!r.admin.totp_enabled_at || !mfaValido(r.session.platformMfaAt)) {
      return res.status(401).json({
        error: "Confirme o código do autenticador para continuar.",
        code: "MFA_REQUIRED",
        totpEnabled: Boolean(r.admin.totp_enabled_at),
      });
    }
    if (role === "owner" && r.admin.role !== "owner") {
      return res.status(403).json({ error: "Só o dono da plataforma faz isso.", code: "PLATFORM_ROLE_FORBIDDEN" });
    }
    req.user = r.session.user;
    req.sessionId = r.session.sessionId;
    req.platformAdmin = { userId: r.admin.user_id, role: r.admin.role };
    return next();
  };
}

/**
 * /api/platform/auth: estado, cadastro do TOTP no primeiro acesso e confirmacao do codigo.
 * Exige sessao de admin, nao o 2FA (e aqui que ele e feito).
 * @param {import("../data/types.mjs").Db} db
 */
export function createPlatformAuthRouter(
  db,
  // Limitadores no Postgres (M3-T5, integracao das trilhas): valem somados entre as instancias.
  { mfaLimiter = createRateLimiter({ db, scope: "plataforma-mfa-admin", maxAttempts: 6 }), ipLimiter = createRateLimiter({ db, scope: "plataforma-mfa-ip", maxAttempts: 30 }) } = {},
) {
  const router = express.Router();

  async function comAdmin(req, res) {
    const r = await lerAdmin(db, req);
    if (r.erro) {
      res.status(r.erro[0]).json(r.erro[1]);
      return null;
    }
    return r;
  }

  async function marcarMfa(sessionId) {
    const agora = new Date().toISOString();
    await db.run("UPDATE sessions SET platform_mfa_at = ? WHERE id = ?", [agora, sessionId]);
    return agora;
  }

  /** Confere o codigo e grava o passo aceito so se for maior que o ultimo (um codigo vale uma vez). */
  async function aceitarCodigo(admin, segredo, codigo) {
    const passo = totpVerify(segredo, codigo, 1);
    if (passo === null) return false;
    const r = await db.run(
      "UPDATE platform_admins SET totp_last_step = ? WHERE user_id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)",
      [passo, admin.user_id, passo],
    );
    return r.changes === 1;
  }

  /**
   * Reserva a tentativa (take atomico no banco: numa rajada paralela so `maxAttempts` passam).
   * Erro conta; acerto zera as chaves. Devolve as chaves ou null (ja respondeu 429).
   */
  async function limite(req, res, userId) {
    // 6 erros por admin e 30 por IP a cada 15 min.
    const pares = [
      [mfaLimiter, `mfa-user:${userId}`],
      [ipLimiter, `mfa-ip:${getClientIp(req)}`],
    ];
    const tomadas = [];
    for (const [lim, k] of pares) {
      const g = await lim.take(k);
      if (!g.allowed) {
        for (const t of tomadas) await t.lim.release(t.k, t.token);
        res.set("Retry-After", String(g.retryAfterSec));
        res.status(429).json({ error: "Muitas tentativas. Aguarde alguns minutos.", code: "RATE_LIMITED", retryAfterSec: g.retryAfterSec });
        return null;
      }
      tomadas.push({ lim, k, token: g.token });
    }
    return {
      // Acerto nao conta: zera o admin e devolve a tentativa do IP.
      async acertou() {
        await mfaLimiter.reset(tomadas[0].k);
        await ipLimiter.release(tomadas[1].k, tomadas[1].token);
      },
    };
  }

  router.get("/status", async (req, res) => {
    const r = await comAdmin(req, res);
    if (!r) return;
    const valido = Boolean(r.admin.totp_enabled_at) && mfaValido(r.session.platformMfaAt);
    return res.json({
      user: r.session.user,
      role: r.admin.role,
      totpEnabled: Boolean(r.admin.totp_enabled_at),
      mfaValid: valido,
      mfaExpiresAt: valido ? mfaExpiraEm(r.session.platformMfaAt) : null,
    });
  });

  // Primeiro acesso: exige o codigo de ativacao da CLI (revisao M6b). Devolve o segredo pendente
  // (o mesmo a cada chamada, para a tela recarregar sem trocar o QR) ou um novo com `novo: true`.
  // Depois de ativado, so a CLI reinicia.
  router.post("/totp/setup", async (req, res) => {
    const r = await comAdmin(req, res);
    if (!r) return;
    if (r.admin.totp_enabled_at) {
      return res.status(409).json({ error: "O autenticador já está ativo nesta conta.", code: "TOTP_ALREADY_ENABLED" });
    }
    const chaves = await limite(req, res, r.admin.user_id);
    if (!chaves) return;
    if (!ativacaoValida(r.admin, req.body?.activationCode)) {
      await auditarPlataforma(db, req, { action: "mfa.activation_failed", targetType: "admin", targetId: r.admin.user_id });
      return res.status(403).json({
        error: "Código de ativação inválido ou vencido. Peça um novo para quem administra a plataforma.",
        code: "ACTIVATION_CODE_INVALID",
      });
    }
    await chaves.acertou();
    const pendente = req.body?.novo === true ? null : decryptSecret(r.admin.totp_secret_enc);
    const secret = pendente || novoSegredoTotp();
    if (!pendente) {
      await db.run("UPDATE platform_admins SET totp_secret_enc = ?, totp_last_step = NULL WHERE user_id = ? AND totp_enabled_at IS NULL", [
        encryptSecret(secret),
        r.admin.user_id,
      ]);
    }
    const uri = otpauthUri({ secret, conta: r.session.user.email, emissor: "Pulso" });
    const qrDataUrl = await QRCode.toDataURL(uri, { margin: 1, width: 220 }).catch(() => "");
    await auditarPlataforma(db, req, { action: "mfa.setup", targetType: "admin", targetId: r.admin.user_id, meta: { novo: !pendente } });
    return res.json({ secret, uri, qrDataUrl });
  });

  router.post("/totp/confirm", async (req, res) => {
    const r = await comAdmin(req, res);
    if (!r) return;
    if (r.admin.totp_enabled_at) {
      return res.status(409).json({ error: "O autenticador já está ativo nesta conta.", code: "TOTP_ALREADY_ENABLED" });
    }
    const chaves = await limite(req, res, r.admin.user_id);
    if (!chaves) return;
    const segredo = decryptSecret(r.admin.totp_secret_enc);
    if (!segredo) return res.status(409).json({ error: "Gere o código do autenticador primeiro.", code: "TOTP_NOT_STARTED" });
    if (!(await aceitarCodigo(r.admin, segredo, req.body?.code))) {
      await auditarPlataforma(db, req, { action: "mfa.enroll_failed", targetType: "admin", targetId: r.admin.user_id });
      return res.status(400).json({ error: "Código incorreto. Confira o relógio do celular e tente de novo.", code: "MFA_INVALID" });
    }
    await chaves.acertou();
    // Condicional: so ativa o segredo que foi conferido (um setup concorrente que trocou o
    // segredo, ou uma ativacao paralela, nao passa). Ativar consome o codigo de ativacao.
    const ativou = await db.run(
      `UPDATE platform_admins SET totp_enabled_at = ?, totp_activation_hash = NULL, totp_activation_expires_at = NULL
        WHERE user_id = ? AND totp_enabled_at IS NULL AND totp_secret_enc = ?`,
      [new Date().toISOString(), r.admin.user_id, r.admin.totp_secret_enc],
    );
    if (ativou.changes !== 1) {
      return res.status(409).json({ error: "O autenticador mudou enquanto você confirmava. Recarregue e tente de novo.", code: "TOTP_CHANGED" });
    }
    const em = await marcarMfa(r.session.sessionId);
    await auditarPlataforma(db, req, { action: "mfa.enroll", targetType: "admin", targetId: r.admin.user_id });
    return res.json({ ok: true, mfaValid: true, mfaExpiresAt: mfaExpiraEm(em) });
  });

  router.post("/mfa", async (req, res) => {
    const r = await comAdmin(req, res);
    if (!r) return;
    if (!r.admin.totp_enabled_at) {
      return res.status(409).json({ error: "Ative o autenticador primeiro.", code: "TOTP_NOT_ENABLED" });
    }
    const chaves = await limite(req, res, r.admin.user_id);
    if (!chaves) return;
    const segredo = decryptSecret(r.admin.totp_secret_enc);
    if (!segredo || !(await aceitarCodigo(r.admin, segredo, req.body?.code))) {
      await auditarPlataforma(db, req, { action: "mfa.failed", targetType: "admin", targetId: r.admin.user_id });
      return res.status(400).json({ error: "Código incorreto ou já usado.", code: "MFA_INVALID" });
    }
    await chaves.acertou();
    const em = await marcarMfa(r.session.sessionId);
    await auditarPlataforma(db, req, { action: "mfa.ok", targetType: "admin", targetId: r.admin.user_id });
    return res.json({ ok: true, mfaValid: true, mfaExpiresAt: mfaExpiraEm(em) });
  });

  return router;
}
