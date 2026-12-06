// /api/platform (D12): API do superadmin. Login normal + TOTP (M6-T6); rotas da M6-T7 e a
// impersonacao de suporte (M6-T9). Tudo grava em platform_audit.
import express from "express";
import { createPlatformAuthRouter, requirePlatformAdmin } from "./auth.mjs";

/**
 * @param {import("../data/db.mjs").Db} db
 * @param {{log?: any, mfaLimiter?: any}} [opts]
 */
export function createPlatformRouter(db, { mfaLimiter } = {}) {
  const router = express.Router();
  router.use("/auth", createPlatformAuthRouter(db, mfaLimiter ? { mfaLimiter } : {}));

  // Daqui para baixo: admin da plataforma com 2FA valido nesta sessao.
  router.use(requirePlatformAdmin(db));

  router.get("/me", (req, res) => res.json({ user: req.user, role: req.platformAdmin.role }));

  router.use((_req, res) => res.status(404).json({ error: "Endpoint nao encontrado.", code: "NOT_FOUND" }));
  return router;
}
