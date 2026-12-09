// Rotas de seguranca da clinica (frente SEG, porte do projeto original), em /api/admin, so para a
// gestao (o roleGuard ja barra os outros acessos; a rota confere de novo):
//   GET   /clinic/security-policy   politica atual (bloqueio por inatividade, 2FA, escopo)
//   PATCH /clinic/security-policy   bloqueio por inatividade (0 ou 5 a 120 min) e 2FA obrigatorio
//   PATCH /clinic/visibility        escopo do profissional ('clinic' ou 'own')
//   GET   /audit-logs               trilha da clinica, paginada, sem segredo
//   GET   /audit-logs/verify        confere a cadeia de hash da clinica
// Tudo filtrado pela clinica do pedido (req.clinic.id); nada vem do corpo nem da rota.
import express from "express";
import { createActiveClinicMiddleware, createRequireAuth } from "./auth.mjs";
import { safeJsonParse } from "./db.mjs";
import { forNoKeyUpdate } from "./data/locks.mjs";
import { verifyAuditChain } from "./auditoria-cadeia.mjs";
import { temQuebraDeVidro } from "./escopo-profissional.mjs";
import { audit } from "./security.mjs";

const SO_GESTAO = { error: "Só a gestão da clínica mexe na segurança e vê a trilha de auditoria.", code: "ROLE_FORBIDDEN" };
const ESCOPOS = ["clinic", "own"];
const SEGREDO_NA_META = /token|secret|password|senha|hash|apikey|api_key|authorization|cookie/i;

function politicaDe(clinic) {
  return {
    professionalScope: clinic.professional_scope === "own" ? "own" : "clinic",
    clinicalIdleTimeoutMin: Number(clinic.clinical_idle_timeout_min ?? 15),
    require2faClinical: Boolean(Number(clinic.require_2fa_clinical || 0)),
  };
}

/** Meta sem chave com cara de segredo (a trilha nunca grava valor de segredo, mas por garantia). */
function metaLimpa(raw) {
  const parsed = safeJsonParse(raw, {});
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(parsed)) if (!SEGREDO_NA_META.test(k)) out[k] = v;
  return out;
}

/** @param {import("./data/types.mjs").Db} db */
export function createSegurancaAdminRouter(db) {
  const router = express.Router();
  router.use(createRequireAuth(db), createActiveClinicMiddleware(db));
  const gestao = (req) => Boolean(req.clinicAccesses?.has("gestao"));

  router.get("/clinic/security-policy", async (req, res) => {
    if (!gestao(req)) return res.status(403).json(SO_GESTAO);
    return res.json({ ...politicaDe(req.clinic), meuTotpAtivo: Boolean(req.user?.totpEnabled) });
  });

  router.patch("/clinic/security-policy", async (req, res) => {
    if (!gestao(req)) return res.status(403).json(SO_GESTAO);
    const body = req.body || {};
    let minutos;
    if (body.clinicalIdleTimeoutMin !== undefined) {
      const n = Math.floor(Number(body.clinicalIdleTimeoutMin));
      if (!Number.isFinite(n) || (n !== 0 && (n < 5 || n > 120))) {
        return res.status(400).json({ error: "Informe de 5 a 120 minutos (ou 0 para desligar o bloqueio automático).", code: "INVALID_IDLE_TIMEOUT" });
      }
      minutos = n;
    }
    const exigir = body.require2faClinical === undefined ? undefined : Boolean(body.require2faClinical);
    // Quem liga a exigencia precisa ter o proprio 2FA: senao se trancaria fora do prontuario.
    if (exigir === true && !req.user?.totpEnabled) {
      return res.status(409).json({ error: "Ative a sua verificação em duas etapas (Meu perfil) antes de exigir da equipe.", code: "TOTP_REQUIRED_FIRST" });
    }
    // Relida e gravada na mesma tx (D20): duas mudancas ao mesmo tempo nao desfazem uma a outra.
    const out = await db.tx(async (tx) => {
      const atual = await tx.one(`SELECT clinical_idle_timeout_min, require_2fa_clinical, professional_scope FROM clinics WHERE id = ?${forNoKeyUpdate(tx)}`, [req.clinic.id]);
      const novo = {
        clinical_idle_timeout_min: minutos ?? Number(atual?.clinical_idle_timeout_min ?? 15),
        require_2fa_clinical: exigir === undefined ? Number(atual?.require_2fa_clinical || 0) : exigir ? 1 : 0,
        professional_scope: atual?.professional_scope,
      };
      await tx.run("UPDATE clinics SET clinical_idle_timeout_min = ?, require_2fa_clinical = ?, updated_at = ? WHERE id = ?", [
        novo.clinical_idle_timeout_min,
        novo.require_2fa_clinical,
        new Date().toISOString(),
        req.clinic.id,
      ]);
      return novo;
    });
    const politica = politicaDe(out);
    await audit(db, req, "clinic.security_policy.updated", {
      status: 200,
      meta: { clinicalIdleTimeoutMin: politica.clinicalIdleTimeoutMin, require2faClinical: politica.require2faClinical },
    });
    return res.json(politica);
  });

  router.patch("/clinic/visibility", async (req, res) => {
    if (!gestao(req)) return res.status(403).json(SO_GESTAO);
    const escopo = String(req.body?.professionalScope || "").trim();
    if (!ESCOPOS.includes(escopo)) {
      return res.status(400).json({ error: "Escolha 'clinic' (toda a clínica) ou 'own' (só a própria carteira).", code: "INVALID_SCOPE" });
    }
    await db.run("UPDATE clinics SET professional_scope = ?, updated_at = ? WHERE id = ?", [escopo, new Date().toISOString(), req.clinic.id]);
    await audit(db, req, "clinic.visibility.updated", { status: 200, meta: { professionalScope: escopo } });
    return res.json({ professionalScope: escopo });
  });

  router.get("/audit-logs", async (req, res) => {
    if (!gestao(req)) return res.status(403).json(SO_GESTAO);
    const clinicId = req.clinic.id;
    const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit)) || 50));
    const offset = Math.min(1_000_000, Math.max(0, Math.floor(Number(req.query.offset)) || 0));
    const acao = String(req.query.action || "").trim().slice(0, 80);
    const soQuebraDeVidro = req.query.onlyBreakGlass === "1" || req.query.onlyBreakGlass === "true";
    const userId = String(req.query.userId || "").trim().slice(0, 80);
    const patientId = String(req.query.patientId || "").trim().slice(0, 80);

    const cond = ["a.clinic_id = ?"];
    const params = [clinicId];
    if (soQuebraDeVidro) cond.push("a.action IN ('patient.break_glass', 'patient.read_break_glass')");
    else if (acao) {
      cond.push("a.action = ?");
      params.push(acao);
    }
    if (userId) {
      cond.push("a.user_id = ?");
      params.push(userId);
    }
    if (patientId) {
      // Sem LIKE: o id nao vira curinga.
      cond.push("(strpos(a.meta_json, ?) > 0 OR strpos(a.path, ?) > 0)");
      params.push(patientId, patientId);
    }
    const where = cond.join(" AND ");
    const total = Number((await db.one(`SELECT COUNT(*) AS n FROM audit_log a WHERE ${where}`, params))?.n || 0);
    const linhas = await db.all(
      `SELECT a.id, a.seq, a.prev_hash, a.entry_hash, a.user_id, a.action, a.method, a.path, a.status, a.ip, a.meta_json, a.created_at,
              u.name AS user_name, u.email AS user_email
         FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
        WHERE ${where}
        ORDER BY a.created_at DESC, a.seq DESC NULLS LAST
        LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const items = linhas.map((r) => {
      const meta = metaLimpa(r.meta_json);
      return {
        id: r.id,
        seq: r.seq ?? null,
        prevHash: r.prev_hash || "",
        entryHash: r.entry_hash || "",
        userId: r.user_id || null,
        userName: r.user_name || null,
        userEmail: r.user_email || null,
        action: r.action,
        method: r.method,
        path: r.path,
        status: r.status,
        // O IP de quem e da equipe da plataforma (acesso de suporte) nao vai para a clinica.
        ip: meta.suporte ? "" : r.ip || "",
        meta,
        createdAt: r.created_at,
      };
    });

    let activeBreakGlass = [];
    if (await temQuebraDeVidro(db)) {
      activeBreakGlass = (
        await db.all(
          `SELECT bg.id, bg.user_id, bg.patient_id, bg.reason, bg.created_at, bg.expires_at, u.name AS user_name, p.name AS patient_name
             FROM break_glass_access bg
             LEFT JOIN users u ON u.id = bg.user_id
             LEFT JOIN patients p ON p.id = bg.patient_id AND p.clinic_id = bg.clinic_id
            WHERE bg.clinic_id = ? AND bg.expires_at > ?
            ORDER BY bg.created_at DESC LIMIT 50`,
          [clinicId, new Date().toISOString()],
        )
      ).map((bg) => ({
        id: bg.id,
        userId: bg.user_id,
        userName: bg.user_name || null,
        patientId: bg.patient_id,
        patientName: bg.patient_name || null,
        reason: bg.reason,
        createdAt: bg.created_at,
        expiresAt: bg.expires_at,
      }));
    }

    const cabeca = await db.one("SELECT seq, entry_hash FROM audit_log WHERE COALESCE(clinic_id, '') = ? AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1", [clinicId]);
    return res.json({
      items,
      total,
      limit,
      offset,
      activeBreakGlass,
      chainHead: { seq: Number(cabeca?.seq || 0), entryHash: cabeca?.entry_hash || "" },
    });
  });

  router.get("/audit-logs/verify", async (req, res) => {
    if (!gestao(req)) return res.status(403).json(SO_GESTAO);
    return res.json(await verifyAuditChain(db, { clinicId: req.clinic.id }));
  });

  return router;
}
