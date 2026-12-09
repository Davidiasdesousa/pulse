// Rotas de seguranca da conta (frente SEG, porte do projeto original), montadas em /api/auth:
//   GET  /2fa/status        estado do 2FA da pessoa
//   POST /2fa/setup         segredo novo (pendente ate o enable), com QR
//   POST /2fa/enable        senha atual + codigo do app: liga e devolve os codigos de recuperacao
//   POST /2fa/disable       senha atual + codigo (TOTP ou recuperacao): desliga
//   POST /session/lock      bloqueia a sessao (inatividade, atalho, botao)
//   POST /session/unlock    senha (+ codigo, com 2FA): desbloqueia
// Sessao de suporte (impersonacao) nao mexe em nada disso. Erro de senha ou de codigo conta no
// limitador da conta (o mesmo do login), entao ninguem testa senha por aqui.
import QRCode from "qrcode";
import { SESSAO_BLOQUEADA, SUPORTE_NEGADO, getSessionUser } from "./auth.mjs";
import { verifyPasswordAsync } from "./db.mjs";
import { audit } from "./security.mjs";
import { totpVerify } from "./platform/totp.mjs";
import {
  EMISSOR_TOTP,
  abrirSegredoTotp,
  cifrarSegredoTotp,
  conferirSegundoFator,
  gerarCodigosRecuperacao,
  hashRecuperacao,
  listaRecuperacao,
  novoSegredoTotp,
  uriDoAutenticador,
} from "./totp-equipe.mjs";

const NAO_LOGADO = { error: "Faça login para continuar.", code: "UNAUTHORIZED" };

/**
 * @param {import("express").Router} router
 * @param {import("./data/types.mjs").Db} db
 * @param {{accountLimiter: any, tooMany: (res: any, retryAfterSec: number, message?: string) => any}} deps
 */
export function montarRotasDeSeguranca(router, db, { accountLimiter, tooMany }) {
  /** Sessao normal e desbloqueada (ou ja respondeu). */
  async function sessaoAtiva(req, res, { aceitaBloqueada = false } = {}) {
    const session = await getSessionUser(db, req);
    if (!session) {
      res.status(401).json(NAO_LOGADO);
      return null;
    }
    if (session.impersonation) {
      res.status(403).json(SUPORTE_NEGADO);
      return null;
    }
    if (session.locked && !aceitaBloqueada) {
      res.status(423).json(SESSAO_BLOQUEADA(session));
      return null;
    }
    return session;
  }

  /**
   * Senha atual da pessoa, com a tentativa reservada no limitador da conta (falha conta; acerto
   * devolve). Devolve a linha de users, ou null (ja respondeu 401/429).
   */
  async function conferirSenha(req, res, session, acaoFalha) {
    const accountKey = `login-acct:${String(session.user.email).toLowerCase()}`;
    const gate = await accountLimiter.take(accountKey);
    if (!gate.allowed) {
      tooMany(res, gate.retryAfterSec);
      return null;
    }
    let row;
    let ok = false;
    try {
      row = await db.one("SELECT * FROM users WHERE id = ? AND active = 1", [session.user.id]);
      ok = Boolean(row) && (await verifyPasswordAsync(String(req.body?.currentPassword ?? req.body?.password ?? "").slice(0, 256), row.password_hash));
    } catch (err) {
      await accountLimiter.release(accountKey, gate.token);
      throw err;
    }
    if (!ok) {
      await audit(db, req, acaoFalha, { userId: session.user.id, status: 401, meta: { motivo: "senha" } });
      res.status(401).json({ error: "Senha atual incorreta.", code: "INVALID_CREDENTIALS" });
      return null;
    }
    return { row, accountKey, gate };
  }

  router.get("/2fa/status", async (req, res) => {
    const session = await sessaoAtiva(req, res);
    if (!session) return;
    const row = await db.one("SELECT totp_enabled, totp_verified_at, totp_recovery_hashes_json FROM users WHERE id = ?", [session.user.id]);
    return res.json({
      enabled: Boolean(Number(row?.totp_enabled)),
      verifiedAt: row?.totp_verified_at || null,
      recoveryCodesRemaining: Number(row?.totp_enabled) ? listaRecuperacao(row).length : 0,
    });
  });

  router.post("/2fa/setup", async (req, res) => {
    const session = await sessaoAtiva(req, res);
    if (!session) return;
    const row = await db.one("SELECT id, email, totp_enabled FROM users WHERE id = ?", [session.user.id]);
    if (!row) return res.status(404).json({ error: "Usuário não encontrado.", code: "NOT_FOUND" });
    if (Number(row.totp_enabled)) {
      return res.status(409).json({ error: "A verificação em duas etapas já está ativa. Desative antes de configurar de novo.", code: "TOTP_ALREADY_ENABLED" });
    }
    const secret = novoSegredoTotp();
    // So grava enquanto o 2FA estiver desligado (um enable no meio nao e sobrescrito).
    const gravou = await db.run("UPDATE users SET totp_secret_enc = ?, totp_last_step = NULL WHERE id = ? AND totp_enabled = 0", [
      cifrarSegredoTotp(secret, row.id),
      row.id,
    ]);
    if (gravou.changes !== 1) return res.status(409).json({ error: "A verificação em duas etapas já está ativa.", code: "TOTP_ALREADY_ENABLED" });
    const otpauthUrl = uriDoAutenticador(secret, row.email);
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { margin: 1, width: 220 }).catch(() => "");
    await audit(db, req, "auth.totp_setup_started", { userId: row.id, status: 200 });
    return res.json({ secret, otpauthUrl, qrDataUrl, issuer: EMISSOR_TOTP, accountName: row.email });
  });

  router.post("/2fa/enable", async (req, res) => {
    const session = await sessaoAtiva(req, res);
    if (!session) return;
    const senha = await conferirSenha(req, res, session, "auth.totp_enable_failed");
    if (!senha) return;
    const { row, accountKey, gate } = senha;
    if (Number(row.totp_enabled)) {
      await accountLimiter.release(accountKey, gate.token);
      return res.status(409).json({ error: "A verificação em duas etapas já está ativa.", code: "TOTP_ALREADY_ENABLED" });
    }
    const segredo = abrirSegredoTotp(row.totp_secret_enc, row.id);
    if (!segredo) {
      await accountLimiter.release(accountKey, gate.token);
      return res.status(400).json({ error: "Comece a configuração do aplicativo primeiro.", code: "TOTP_NOT_INITIALIZED" });
    }
    const passo = totpVerify(segredo, String(req.body?.code || ""), 1);
    if (passo === null) {
      await audit(db, req, "auth.totp_enable_failed", { userId: row.id, status: 400, meta: { motivo: "codigo" } });
      return res.status(400).json({ error: "Código inválido. Confira o horário do celular e tente de novo.", code: "INVALID_TOTP" });
    }
    await accountLimiter.release(accountKey, gate.token);
    const recoveryCodes = gerarCodigosRecuperacao();
    const agora = new Date().toISOString();
    // Condicional: liga so o segredo que foi conferido (um setup concorrente que trocou o segredo
    // nao passa) e so se ainda estiver desligado.
    const ligou = await db.run(
      `UPDATE users SET totp_enabled = 1, totp_verified_at = ?, totp_last_step = ?, totp_recovery_hashes_json = ?
        WHERE id = ? AND totp_enabled = 0 AND totp_secret_enc = ?`,
      [agora, passo, JSON.stringify(recoveryCodes.map((c) => hashRecuperacao(row.id, c))), row.id, row.totp_secret_enc],
    );
    if (ligou.changes !== 1) {
      return res.status(409).json({ error: "A configuração mudou enquanto você confirmava. Recarregue e tente de novo.", code: "TOTP_CHANGED" });
    }
    // As outras sessoes entraram sem o segundo fator: saem (esta continua).
    await db.run("DELETE FROM sessions WHERE user_id = ? AND id != ?", [row.id, session.sessionId]);
    await audit(db, req, "auth.totp_enabled", { userId: row.id, status: 200 });
    return res.json({ enabled: true, verifiedAt: agora, recoveryCodes, recoveryCodesRemaining: recoveryCodes.length });
  });

  router.post("/2fa/disable", async (req, res) => {
    const session = await sessaoAtiva(req, res);
    if (!session) return;
    const senha = await conferirSenha(req, res, session, "auth.totp_disable_failed");
    if (!senha) return;
    const { row, accountKey } = senha;
    if (!Number(row.totp_enabled)) {
      await accountLimiter.release(accountKey, senha.gate.token);
      return res.status(400).json({ error: "A verificação em duas etapas não está ativa.", code: "TOTP_NOT_ENABLED" });
    }
    const conf = await conferirSegundoFator(db, row, req.body?.code);
    if (!conf.ok) {
      await audit(db, req, "auth.totp_disable_failed", { userId: row.id, status: 401, meta: { motivo: "codigo" } });
      return res.status(401).json({ error: "Código de verificação ou de recuperação inválido.", code: "INVALID_TOTP" });
    }
    await accountLimiter.reset(accountKey);
    await db.run(
      "UPDATE users SET totp_enabled = 0, totp_secret_enc = '', totp_verified_at = NULL, totp_last_step = NULL, totp_recovery_hashes_json = '[]' WHERE id = ?",
      [row.id],
    );
    await audit(db, req, "auth.totp_disabled", { userId: row.id, status: 200, meta: { com: conf.metodo } });
    return res.json({ enabled: false });
  });

  router.post("/session/lock", async (req, res) => {
    const session = await sessaoAtiva(req, res, { aceitaBloqueada: true });
    if (!session) return;
    const motivo = ["manual", "idle_timeout", "shortcut"].includes(String(req.body?.reason)) ? String(req.body.reason) : "manual";
    const agora = new Date().toISOString();
    await db.run("UPDATE sessions SET locked_at = COALESCE(locked_at, ?) WHERE id = ?", [agora, session.sessionId]);
    if (!session.locked) await audit(db, req, "auth.session_locked", { userId: session.user.id, status: 200, meta: { motivo } });
    return res.json({ locked: true, lockedAt: session.lockedAt || agora });
  });

  router.post("/session/unlock", async (req, res) => {
    const session = await sessaoAtiva(req, res, { aceitaBloqueada: true });
    if (!session) return;
    const senha = await conferirSenha(req, res, session, "auth.session_unlock_failed");
    if (!senha) return;
    const { row, accountKey, gate } = senha;
    if (Number(row.totp_enabled)) {
      const codigo = String(req.body?.totpCode || "").trim();
      if (!codigo) {
        await accountLimiter.release(accountKey, gate.token);
        return res.status(401).json({ error: "Informe o código do aplicativo autenticador para desbloquear.", code: "TOTP_REQUIRED", totpRequired: true });
      }
      const conf = await conferirSegundoFator(db, row, codigo);
      if (!conf.ok) {
        await audit(db, req, "auth.session_unlock_failed", { userId: row.id, status: 401, meta: { motivo: "codigo" } });
        return res.status(401).json({ error: "Código de verificação inválido.", code: "INVALID_TOTP", totpRequired: true });
      }
    }
    await accountLimiter.reset(accountKey);
    const agora = new Date().toISOString();
    await db.run("UPDATE sessions SET locked_at = NULL, last_seen_at = ? WHERE id = ?", [agora, session.sessionId]);
    await audit(db, req, "auth.session_unlocked", { userId: row.id, status: 200 });
    return res.json({ locked: false, unlockedAt: agora });
  });
}
