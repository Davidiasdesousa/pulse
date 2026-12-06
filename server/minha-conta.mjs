// "Minha conta" no painel da clinica (M6-T10): dados da conta, clinicas, historico de acesso do
// suporte (M6-T9) e o espaco da assinatura (M7-T5). So o dono da conta ve.
import express from "express";
import { createActiveClinicMiddleware, createRequireAuth } from "./auth.mjs";
import { montarRotasExportacaoConta } from "./lgpd/rotas.mjs";
import { prazoDoPurge } from "./lgpd/purge.mjs";

/**
 * @param {import("./data/types.mjs").Db} db
 * @param {{ jobs?: any }} [opts] fila do app (M10-T3: exportacao total pelo job tenant.export)
 */
export function createMinhaContaRouter(db, { jobs = null } = {}) {
  const router = express.Router();
  // M10-T3: exportacao total (pedido e lista com o link), so o dono da conta.
  montarRotasExportacaoConta(router, db, { jobs, middlewares: [createRequireAuth(db), createActiveClinicMiddleware(db)] });
  // Gestao da clinica ativa (roleGuard barra recepcao, enfermagem, consultorio e o suporte).
  router.get("/", createRequireAuth(db), createActiveClinicMiddleware(db), async (req, res) => {
    const conta = req.clinic?.account_id ? await db.one("SELECT * FROM accounts WHERE id = ?", [req.clinic.account_id]) : null;
    if (!conta || conta.owner_user_id !== req.user.id) {
      return res.status(403).json({ error: "Só o dono da conta vê os dados da conta.", code: "ACCOUNT_FORBIDDEN" });
    }
    const dono = await db.one("SELECT name, email, email_verified_at FROM users WHERE id = ?", [conta.owner_user_id]);
    const clinicas = await db.all(
      `SELECT c.id, c.slug, c.name, c.city, c.state, c.is_demo, c.created_at,
              (SELECT COUNT(*) FROM clinic_members m WHERE m.clinic_id = c.id) AS members
         FROM clinics c WHERE c.account_id = ? ORDER BY c.created_at ASC`,
      [conta.id],
    );
    const ids = clinicas.map((c) => c.id);
    const nomes = Object.fromEntries(clinicas.map((c) => [c.id, c.name]));
    const acessos = ids.length
      ? await db.all(
          `SELECT i.id, i.clinic_id, i.reason, i.started_at, i.expires_at, i.ended_at, u.name AS admin_name
             FROM impersonations i LEFT JOIN users u ON u.id = i.admin_user_id
            WHERE i.clinic_id IN (${ids.map(() => "?").join(", ")})
            ORDER BY i.started_at DESC LIMIT 100`,
          ids,
        )
      : [];
    const agora = Date.now();
    return res.json({
      account: {
        id: conta.id,
        name: conta.name,
        status: conta.status,
        planId: conta.plan_id || null,
        trialEndsAt: conta.trial_ends_at || null,
        graceUntil: conta.grace_until || null,
        createdAt: conta.created_at,
        // M10-T4: conta cancelada le e exporta ate esta data; depois os dados sao apagados.
        purgeAt: conta.status === "cancelled" && conta.cancelled_at ? prazoDoPurge(conta.cancelled_at)?.toISOString() || null : null,
      },
      owner: { name: dono?.name || "", email: dono?.email || "", emailVerified: Boolean(dono?.email_verified_at) },
      clinics: clinicas.map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name,
        city: c.city || "",
        state: c.state || "",
        isDemo: Boolean(c.is_demo),
        createdAt: c.created_at,
        members: Number(c.members),
      })),
      supportAccess: acessos.map((i) => {
        const expirou = !i.ended_at && new Date(i.expires_at).getTime() <= agora;
        return {
          id: i.id,
          clinicId: i.clinic_id,
          clinicName: nomes[i.clinic_id] || "",
          reason: i.reason,
          startedAt: i.started_at,
          endedAt: i.ended_at || (expirou ? i.expires_at : null),
          active: !i.ended_at && !expirou,
          // So o nome de quem acessou (o e-mail interno da equipe fica na plataforma).
          by: i.admin_name || "Equipe de suporte",
        };
      }),
      // Espaco da assinatura: a M7-T5 liga o checkout aqui.
      subscription: { available: false, status: conta.status, planId: conta.plan_id || null, trialEndsAt: conta.trial_ends_at || null },
    });
  });
  return router;
}
