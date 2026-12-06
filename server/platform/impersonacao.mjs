// Impersonacao de suporte (M6-T9, D12, DUVIDAS Q17): o superadmin entra numa clinica por 30 min
// com acesso de recepcao e o redator clinico ligado (nada de prontuario). Sessao propria no
// cookie `pulso_suporte`; a sessao normal do superadmin continua intacta.
import { hashSecret, makeId, makeToken } from "../db.mjs";
import { forNoKeyUpdate, lockResource } from "../data/locks.mjs";
import { getClientIp, soCookieHost } from "../security.mjs";
import { auditarPlataforma } from "./audit.mjs";

export const SUPORTE_COOKIE = "pulso_suporte";
/** Em HTTPS o cookie leva o prefixo __Host- (revisao M8, menor 9): sem Domain, Secure, Path=/. */
export const SUPORTE_COOKIE_HOST = `__Host-${SUPORTE_COOKIE}`;
export const SUPORTE_MINUTOS = 30;

function cookieSuporte(req, nome, valor, maxAge) {
  const partes = [`${nome}=${encodeURIComponent(valor)}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAge}`];
  if (req.secure) partes.push("Secure");
  return partes.join("; ");
}

/**
 * Token de suporte do pedido. Revisao M11 (publico I-2): em HTTPS (ou com a raiz em producao) so o
 * __Host-; o nome antigo so em HTTP de dev.
 * @param {Record<string, string>} cookies
 * @param {{ secure?: boolean } | null} [req]
 */
export function lerCookieSuporte(cookies, req = null) {
  if (soCookieHost(req)) return cookies[SUPORTE_COOKIE_HOST] || "";
  return cookies[SUPORTE_COOKIE_HOST] || cookies[SUPORTE_COOKIE] || "";
}

/** Acrescenta (nao sobrescreve) o Set-Cookie: a resposta pode levar o da sessao junto. */
export function setSuporteCookie(req, res, rawToken) {
  res.append("Set-Cookie", cookieSuporte(req, req.secure ? SUPORTE_COOKIE_HOST : SUPORTE_COOKIE, rawToken, SUPORTE_MINUTOS * 60));
  if (req.secure) res.append("Set-Cookie", cookieSuporte(req, SUPORTE_COOKIE, "", 0));
}

export function clearSuporteCookie(req, res) {
  if (req.secure) res.append("Set-Cookie", cookieSuporte(req, SUPORTE_COOKIE_HOST, "", 0));
  res.append("Set-Cookie", cookieSuporte(req, SUPORTE_COOKIE, "", 0));
}

/**
 * Abre a impersonacao: encerra as do mesmo admin que estiverem abertas, grava a nova, a
 * sessao de 30 min e a auditoria, tudo numa tx.
 * @param {import("../data/types.mjs").Db} db
 * @returns {Promise<{rawToken: string, impersonation: {id: string, clinicId: string, clinicName: string, expiresAt: string}}|null>} null se a clinica nao existe
 */
export async function iniciarImpersonacao(db, req, { adminUserId, clinicId, reason }) {
  return db.tx(async (tx) => {
    await lockResource(tx, "impersonacao-admin", adminUserId);
    const clinic = await tx.one("SELECT id, name, account_id FROM clinics WHERE id = ? OR slug = ?", [clinicId, clinicId]);
    if (!clinic) return null;
    const agora = new Date();
    const iso = agora.toISOString();
    const abertas = await tx.all(
      "SELECT id FROM impersonations WHERE admin_user_id = ? AND ended_at IS NULL AND expires_at > ?",
      [adminUserId, iso],
    );
    for (const a of abertas) {
      await tx.run("UPDATE impersonations SET ended_at = ? WHERE id = ?", [iso, a.id]);
      await tx.run("DELETE FROM sessions WHERE impersonation_id = ?", [a.id]);
    }
    const id = makeId("imp");
    const expiresAt = new Date(agora.getTime() + SUPORTE_MINUTOS * 60_000).toISOString();
    await tx.run(
      "INSERT INTO impersonations (id, admin_user_id, clinic_id, reason, started_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      [id, adminUserId, clinic.id, reason, iso, expiresAt],
    );
    const rawToken = makeToken(32);
    await tx.run(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, ip, user_agent, created_at, last_seen_at, impersonation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [makeId("ses"), adminUserId, hashSecret(rawToken), expiresAt, getClientIp(req), String(req.headers?.["user-agent"] || "").slice(0, 200), iso, iso, id],
    );
    await auditarPlataforma(tx, req, {
      action: "impersonate.start",
      targetType: "clinic",
      targetId: clinic.id,
      reason,
      meta: { impersonationId: id, accountId: clinic.account_id, expiresAt, encerradas: abertas.map((a) => a.id) },
    });
    return { rawToken, impersonation: { id, clinicId: clinic.id, clinicName: clinic.name, expiresAt } };
  });
}

/**
 * Encerra a impersonacao do cookie de suporte (o token e a prova de posse). Idempotente.
 * Grava `ended_at` (no maximo o `expires_at`, para o historico mostrar "expirou").
 * @returns {Promise<{id: string, clinicId: string}|null>}
 */
export async function encerrarImpersonacao(db, req, rawToken) {
  if (!rawToken) return null;
  return db.tx(async (tx) => {
    const s = await tx.one(
      `SELECT s.impersonation_id, s.user_id, i.clinic_id, i.expires_at, i.ended_at
         FROM sessions s JOIN impersonations i ON i.id = s.impersonation_id
        WHERE s.token_hash = ? AND s.impersonation_id IS NOT NULL${forNoKeyUpdate(tx, "i")}`,
      [hashSecret(String(rawToken))],
    );
    if (!s) return null;
    const agora = new Date().toISOString();
    const fim = s.expires_at < agora ? s.expires_at : agora;
    if (!s.ended_at) {
      await tx.run("UPDATE impersonations SET ended_at = ? WHERE id = ? AND ended_at IS NULL", [fim, s.impersonation_id]);
      await auditarPlataforma(tx, req, {
        action: "impersonate.end",
        targetType: "clinic",
        targetId: s.clinic_id,
        adminUserId: s.user_id,
        meta: { impersonationId: s.impersonation_id, expirou: fim !== agora },
      });
    }
    await tx.run("DELETE FROM sessions WHERE impersonation_id = ?", [s.impersonation_id]);
    return { id: s.impersonation_id, clinicId: s.clinic_id };
  });
}
