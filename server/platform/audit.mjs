// Trilha de auditoria da plataforma (M6-T7): toda acao do superadmin grava aqui.
import { makeId } from "../db.mjs";
import { getClientIp } from "../security.mjs";

/**
 * Grava uma linha em platform_audit. Chame com a `tx` da propria acao quando houver uma
 * (a trilha entra junto com o efeito, ou nenhum dos dois).
 * @param {import("../data/types.mjs").Db} db
 * @param {any} req
 * @param {{action: string, targetType?: string, targetId?: string, reason?: string, meta?: object, adminUserId?: string|null}} e
 */
export async function auditarPlataforma(db, req, { action, targetType = "", targetId = "", reason = "", meta = {}, adminUserId }) {
  await db.run(
    `INSERT INTO platform_audit (id, admin_user_id, action, target_type, target_id, reason, meta_json, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      makeId("pau"),
      adminUserId !== undefined ? adminUserId : req?.user?.id ?? null,
      String(action).slice(0, 80),
      String(targetType).slice(0, 40),
      String(targetId).slice(0, 80),
      String(reason).slice(0, 500),
      JSON.stringify(meta || {}).slice(0, 4000),
      req ? getClientIp(req) : "",
      new Date().toISOString(),
    ],
  );
}
