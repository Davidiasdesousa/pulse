// /api/platform (D12): API do superadmin. Login normal + TOTP (M6-T6); contas, auditoria e
// sistema (M6-T7). Tudo grava em platform_audit. O superadmin nunca ve dado clinico (Q17):
// aqui so contagens por clinica, nada de paciente.
import express from "express";
import { forNoKeyUpdate, lockResource } from "../data/locks.mjs";
import { safeJsonParse } from "../db.mjs";
import { auditarPlataforma } from "./audit.mjs";
import { parseCookies } from "../auth.mjs";
import { createPlatformAuthRouter, requirePlatformAdmin } from "./auth.mjs";
import { clearSuporteCookie, encerrarImpersonacao, iniciarImpersonacao, lerCookieSuporte, setSuporteCookie } from "./impersonacao.mjs";
import { LIMITES, estimarMrr, lerEvolution, lerFilas, planoExiste } from "./sistema.mjs";
import { montarRotasPlanos } from "../billing/planos.mjs";
import { montarRotasCobranca } from "../billing/plataforma.mjs";
import { DIAS_TESTE_REATIVACAO, temAssinaturaViva } from "../billing/estado.mjs";
import { formatarExportacao } from "../lgpd/exportacao.mjs";
import { montarRotasExportacaoPlataforma } from "../lgpd/rotas.mjs";
import { montarRotasSusPlataforma } from "./sus.mjs";
import { estadoDoWorker, lerBatimentos } from "../jobs/batimento.mjs";

const STATUS = ["trial", "active", "overdue", "read_only", "suspended", "cancelled"];
const POR_PAGINA = 25;
const DIA = 86_400_000;

const erro = (res, status, error, code, extra = {}) => res.status(status).json({ error, code, ...extra });

/** Motivo obrigatorio das acoes sobre contas (3 a 500 caracteres). */
function motivoDe(req) {
  const r = String(req.body?.reason || "").trim();
  return r.length >= 3 ? r.slice(0, 500) : "";
}

function pagina(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : 1;
}

/** LIKE com os curingas do texto escapados (portavel: ESCAPE explicito). */
function padraoLike(q) {
  return `%${String(q).toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function formatConta(r) {
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    planId: r.plan_id || null,
    trialEndsAt: r.trial_ends_at || null,
    graceUntil: r.grace_until || null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    owner: r.owner_user_id
      ? { id: r.owner_user_id, name: r.owner_name || "", email: r.owner_email || "", emailVerified: Boolean(r.owner_verified) }
      : null,
    clinics: Number(r.clinics || 0),
  };
}

const SELECT_CONTA = `
  SELECT a.*, u.name AS owner_name, u.email AS owner_email, u.email_verified_at AS owner_verified,
         (SELECT COUNT(*) FROM clinics c WHERE c.account_id = a.id) AS clinics
    FROM accounts a
    LEFT JOIN users u ON u.id = a.owner_user_id`;

/**
 * @param {import("../data/types.mjs").Db} db
 * @param {{log?: any, mfaLimiter?: any, asaas?: any, evolution?: any, jobs?: any}} [opts]
 *   evolution: cliente da Evolution da plataforma (M5), para o estado ao vivo no /system.
 *   jobs: fila do app (M10-T3: exportacao total pedida pelo superadmin).
 */
export function createPlatformRouter(db, { mfaLimiter, asaas = null, evolution = null, jobs = null, log = console } = {}) {
  const router = express.Router();
  router.use("/auth", createPlatformAuthRouter(db, mfaLimiter ? { mfaLimiter } : {}));

  // Encerrar o acesso de suporte (M6-T9): o proprio cookie de suporte e a prova de posse, entao
  // funciona mesmo com o 2FA vencido ou a impersonacao ja expirada (so limpa o cookie).
  router.post("/impersonate/end", async (req, res) => {
    const raw = lerCookieSuporte(parseCookies(req), req);
    const fim = raw ? await encerrarImpersonacao(db, req, raw) : null;
    clearSuporteCookie(req, res);
    return res.json({ ok: true, ended: fim ? fim.id : null });
  });

  // Daqui para baixo: admin da plataforma com 2FA valido nesta sessao.
  router.use(requirePlatformAdmin(db));
  const soDono = requirePlatformAdmin(db, "owner");
  const ver = (req, action, targetType = "", targetId = "", meta = {}) =>
    auditarPlataforma(db, req, { action, targetType, targetId, meta });

  router.get("/me", (req, res) => res.json({ user: req.user, role: req.platformAdmin.role }));

  router.get("/overview", async (req, res) => {
    const agora = new Date();
    const em7 = new Date(agora.getTime() + 7 * DIA).toISOString();
    const porStatus = Object.fromEntries(STATUS.map((s) => [s, 0]));
    for (const r of await db.all("SELECT status, COUNT(*) AS n FROM accounts GROUP BY status")) porStatus[r.status] = Number(r.n);
    const trials = await db.all(
      `${SELECT_CONTA} WHERE a.status = 'trial' AND a.trial_ends_at IS NOT NULL AND a.trial_ends_at >= ? AND a.trial_ends_at <= ?
        ORDER BY a.trial_ends_at ASC LIMIT 50`,
      [agora.toISOString(), em7],
    );
    const totais = await db.one(
      "SELECT (SELECT COUNT(*) FROM accounts) AS contas, (SELECT COUNT(*) FROM clinics) AS clinicas, (SELECT COUNT(*) FROM users WHERE active = 1) AS usuarios",
    );
    const novas30 = await db.one("SELECT COUNT(*) AS n FROM accounts WHERE created_at >= ?", [new Date(agora.getTime() - 30 * DIA).toISOString()]);
    await ver(req, "view.overview");
    return res.json({
      accounts: { total: Number(totais.contas), byStatus: porStatus, newLast30Days: Number(novas30.n) },
      clinics: Number(totais.clinicas),
      users: Number(totais.usuarios),
      trialsEndingSoon: trials.map(formatConta),
      mrr: await estimarMrr(db),
    });
  });

  router.get("/accounts", async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 120);
    const status = String(req.query.status || "").trim();
    if (status && !STATUS.includes(status)) return erro(res, 400, "Status desconhecido.", "INVALID_STATUS");
    const p = pagina(req.query.page);
    const onde = [];
    const params = [];
    if (status) {
      onde.push("a.status = ?");
      params.push(status);
    }
    if (q) {
      const like = padraoLike(q);
      onde.push(`(lower(a.name) LIKE ? ESCAPE '\\' OR lower(COALESCE(u.email, '')) LIKE ? ESCAPE '\\' OR a.id = ?
        OR EXISTS (SELECT 1 FROM clinics c WHERE c.account_id = a.id AND (lower(c.name) LIKE ? ESCAPE '\\' OR c.slug LIKE ? ESCAPE '\\' OR c.id = ?)))`);
      params.push(like, like, q, like, like, q);
    }
    const where = onde.length ? ` WHERE ${onde.join(" AND ")}` : "";
    const total = await db.one(`SELECT COUNT(*) AS n FROM accounts a LEFT JOIN users u ON u.id = a.owner_user_id${where}`, params);
    const rows = await db.all(`${SELECT_CONTA}${where} ORDER BY a.created_at DESC, a.id ASC LIMIT ? OFFSET ?`, [
      ...params,
      POR_PAGINA,
      (p - 1) * POR_PAGINA,
    ]);
    await ver(req, "view.accounts", "", "", { q, status, page: p });
    return res.json({ items: rows.map(formatConta), total: Number(total.n), page: p, pageSize: POR_PAGINA });
  });

  router.get("/accounts/:id", async (req, res) => {
    const id = String(req.params.id);
    const conta = await db.one(`${SELECT_CONTA} WHERE a.id = ?`, [id]);
    if (!conta) return erro(res, 404, "Conta não encontrada.", "NOT_FOUND");
    const desde30 = new Date(Date.now() - 30 * DIA).toISOString();
    // Uso por clinica: so contagens (o superadmin nao ve dado clinico, Q17).
    const clinicas = await db.all(
      `SELECT c.id, c.slug, c.name, c.city, c.state, c.is_demo, c.created_at,
              (SELECT COUNT(*) FROM patients p WHERE p.clinic_id = c.id) AS patients,
              (SELECT COUNT(*) FROM professionals pr WHERE pr.clinic_id = c.id AND pr.active = 1) AS professionals,
              (SELECT COUNT(*) FROM clinic_members m WHERE m.clinic_id = c.id) AS members,
              (SELECT COUNT(*) FROM appointments ap WHERE ap.clinic_id = c.id AND ap.starts_at >= ?) AS appointments30d
         FROM clinics c WHERE c.account_id = ? ORDER BY c.created_at ASC`,
      [desde30, id],
    );
    const ids = clinicas.map((c) => c.id);
    const marcas = ids.map(() => "?").join(", ");
    const eventos = await db.all(
      `SELECT pa.*, u.name AS admin_name, u.email AS admin_email FROM platform_audit pa LEFT JOIN users u ON u.id = pa.admin_user_id
        WHERE (pa.target_type = 'account' AND pa.target_id = ?)${ids.length ? ` OR (pa.target_type = 'clinic' AND pa.target_id IN (${marcas}))` : ""}
        ORDER BY pa.created_at DESC LIMIT 50`,
      [id, ...ids],
    );
    const suporte = ids.length
      ? await db.all(
          `SELECT i.*, u.name AS admin_name, u.email AS admin_email FROM impersonations i LEFT JOIN users u ON u.id = i.admin_user_id
            WHERE i.clinic_id IN (${marcas}) ORDER BY i.started_at DESC LIMIT 50`,
          ids,
        )
      : [];
    // M10-T3: exportacoes da conta (estado; o link so vai para o dono da conta).
    const exportacoes = await db.all(
      `SELECT e.*, c.name AS clinic_name FROM tenant_exports e LEFT JOIN clinics c ON c.id = e.clinic_id
        WHERE e.account_id = ? ORDER BY e.created_at DESC, e.id LIMIT 20`,
      [id],
    );
    await ver(req, "view.account", "account", id);
    return res.json({
      exports: exportacoes.map((e) => formatarExportacao(e)),
      purge: { startedAt: conta.purge_started_at || null, purgedAt: conta.purged_at || null, cancelledAt: conta.cancelled_at || null },
      account: formatConta(conta),
      subscription: {
        planId: conta.plan_id || null,
        status: conta.status,
        trialEndsAt: conta.trial_ends_at || null,
        graceUntil: conta.grace_until || null,
        asaasCustomerId: conta.asaas_customer_id || null,
      },
      overrides: {
        features: safeJsonParse(conta.features_override_json, {}),
        limits: safeJsonParse(conta.limits_override_json, {}),
      },
      clinics: clinicas.map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name,
        city: c.city || "",
        state: c.state || "",
        isDemo: Boolean(c.is_demo),
        createdAt: c.created_at,
        usage: {
          patients: Number(c.patients),
          professionals: Number(c.professionals),
          members: Number(c.members),
          appointments30d: Number(c.appointments30d),
        },
      })),
      events: eventos.map(formatEvento),
      supportAccess: suporte.map(formatImpersonacao),
    });
  });

  /**
   * Acao sobre uma conta: motivo obrigatorio, so o dono da plataforma, trava `billing-account`,
   * conta relida com FOR NO KEY UPDATE (accounts e pai de clinics) e auditoria na mesma tx do efeito.
   * @param {string} action
   * @param {(tx: any, conta: any, req: any) => Promise<{erro?: [number, string, string], set?: Record<string, any>, meta?: object}>} fn
   */
  function acao(action, fn) {
    return [
      soDono,
      async (req, res) => {
        const reason = motivoDe(req);
        if (!reason) return erro(res, 400, "Informe o motivo (pelo menos 3 caracteres).", "REASON_REQUIRED");
        const id = String(req.params.id);
        const out = await db.tx(async (tx) => {
          // Revisao M7b (Minor 8): mesma ordem do webhook, do checkout e dos crons (trava
          // consultiva da cobranca antes da trava de linha), sem deadlock entre eles.
          await lockResource(tx, "billing-account", id);
          const conta = await tx.one(`SELECT * FROM accounts WHERE id = ?${forNoKeyUpdate(tx)}`, [id]);
          if (!conta) return { erro: [404, "Conta não encontrada.", "NOT_FOUND"] };
          // M10-T4: com o purge comecado (storage ja sendo apagado) a conta nao muda mais.
          if (conta.purge_started_at || conta.purged_at) return { erro: [409, "A exclusão dos dados desta conta já começou.", "PURGE_IN_PROGRESS"] };
          const r = await fn(tx, conta, req);
          if (r.erro) return r;
          const set = { ...r.set, updated_at: new Date().toISOString() };
          const cols = Object.keys(set);
          await tx.run(`UPDATE accounts SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => set[c]), id]);
          await auditarPlataforma(tx, req, { action, targetType: "account", targetId: id, reason, meta: r.meta || {} });
          return {};
        });
        if (out.erro) return erro(res, out.erro[0], out.erro[1], out.erro[2]);
        const conta = await db.one(`${SELECT_CONTA} WHERE a.id = ?`, [id]);
        return res.json({ ok: true, account: formatConta(conta) });
      },
    ];
  }

  router.post(
    "/accounts/:id/suspend",
    ...acao("account.suspend", async (_tx, conta) => {
      if (conta.status === "suspended") return { erro: [409, "A conta já está suspensa.", "ALREADY_SUSPENDED"] };
      return { set: { status: "suspended" }, meta: { de: conta.status } };
    }),
  );

  // Volta para o teste se ele ainda vale e a conta nunca teve plano; com assinatura viva no
  // Asaas, ativa; sem ela (revisao M11, contas M1), teste de 7 dias: nada cobraria a conta ativa.
  router.post(
    "/accounts/:id/reactivate",
    ...acao("account.reactivate", async (tx, conta) => {
      if (!["suspended", "read_only", "overdue", "cancelled"].includes(conta.status)) {
        return { erro: [409, "A conta não está suspensa nem bloqueada.", "NOT_BLOCKED"] };
      }
      const testeVale = !conta.plan_id && conta.trial_ends_at && new Date(conta.trial_ends_at).getTime() > Date.now();
      // Revisao M8 (I-3): reativar zera as cobrancas em atraso.
      const zera = { grace_until: null, overdue_payment_ids: "[]" };
      if (testeVale) return { set: { status: "trial", ...zera }, meta: { de: conta.status, para: "trial" } };
      if (await temAssinaturaViva(tx, conta.id)) return { set: { status: "active", ...zera }, meta: { de: conta.status, para: "active" } };
      const fim = new Date(Date.now() + DIAS_TESTE_REATIVACAO * DIA).toISOString();
      return { set: { status: "trial", trial_ends_at: fim, ...zera }, meta: { de: conta.status, para: "trial", semAssinatura: true, trialEndsAt: fim } };
    }),
  );

  router.post(
    "/accounts/:id/extend-trial",
    ...acao("account.extend_trial", async (_tx, conta, req) => {
      const dias = Number(req.body?.days);
      if (!Number.isInteger(dias) || dias < 1 || dias > 90) return { erro: [400, "Informe de 1 a 90 dias.", "INVALID_DAYS"] };
      if (!["trial", "read_only"].includes(conta.status)) {
        return { erro: [409, "Só dá para estender o teste de conta em teste ou bloqueada pelo fim do teste.", "INVALID_STATUS"] };
      }
      const base = Math.max(Date.now(), conta.trial_ends_at ? new Date(conta.trial_ends_at).getTime() || 0 : 0);
      const fim = new Date(base + dias * DIA).toISOString();
      return { set: { status: "trial", trial_ends_at: fim }, meta: { de: conta.trial_ends_at, para: fim, dias, statusAntes: conta.status } };
    }),
  );

  router.post(
    "/accounts/:id/change-plan",
    ...acao("account.change_plan", async (tx, conta, req) => {
      const bruto = req.body?.planId;
      const planId = bruto === null || bruto === "" ? null : String(bruto ?? "").trim();
      if (planId !== null && !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(planId)) return { erro: [400, "Plano inválido.", "INVALID_PLAN"] };
      if (planId !== null && !(await planoExiste(tx, planId))) return { erro: [404, "Plano não encontrado.", "PLAN_NOT_FOUND"] };
      if ((conta.plan_id || null) === planId) return { erro: [409, "A conta já está nesse plano.", "SAME_PLAN"] };
      return { set: { plan_id: planId }, meta: { de: conta.plan_id || null, para: planId } };
    }),
  );

  // Recursos (liga/desliga) e limites (numero ou null = segue o plano) por conta. Substitui tudo.
  router.put(
    "/accounts/:id/overrides",
    ...acao("account.overrides", async (_tx, conta, req) => {
      const f = req.body?.features ?? {};
      const l = req.body?.limits ?? {};
      if (!f || typeof f !== "object" || Array.isArray(f) || !l || typeof l !== "object" || Array.isArray(l)) {
        return { erro: [400, "Envie features e limits como objetos.", "INVALID_OVERRIDES"] };
      }
      const features = {};
      for (const [k, v] of Object.entries(f)) {
        if (!/^[a-z][a-z0-9_]{0,39}$/.test(k) || typeof v !== "boolean") return { erro: [400, `Recurso inválido: ${k.slice(0, 40)}.`, "INVALID_OVERRIDES"] };
        features[k] = v;
      }
      if (Object.keys(features).length > 40) return { erro: [400, "Recursos demais.", "INVALID_OVERRIDES"] };
      const limits = {};
      for (const [k, v] of Object.entries(l)) {
        if (!LIMITES.includes(k)) return { erro: [400, `Limite desconhecido: ${k.slice(0, 40)}.`, "INVALID_OVERRIDES"] };
        if (v === null) continue;
        if (!Number.isInteger(v) || v < 0 || v > 1_000_000) return { erro: [400, `Limite inválido em ${k}.`, "INVALID_OVERRIDES"] };
        limits[k] = v;
      }
      return {
        set: { features_override_json: JSON.stringify(features), limits_override_json: JSON.stringify(limits) },
        meta: {
          de: { features: safeJsonParse(conta.features_override_json, {}), limits: safeJsonParse(conta.limits_override_json, {}) },
          para: { features, limits },
        },
      };
    }),
  );

  // Catalogo de planos (M7-T1).
  montarRotasPlanos(router, db, { soDono, motivoDe });
  // Cobranca (M7-T8): painel e forcar status.
  montarRotasCobranca(router, db, { soDono, motivoDe, asaas, log });
  // Exportacao total da conta (M10-T3): motivo obrigatorio, link so para o dono da conta.
  montarRotasExportacaoPlataforma(router, db, { soDono, motivoDe, jobs });
  // Revisao M11 (filas, I-1): sincronizacao do DATASUS forcada pela plataforma.
  montarRotasSusPlataforma(router, db, { soDono, motivoDe, jobs });

  // Impersonacao de suporte (M6-T9, Q17): 30 min, acesso de recepcao, prontuario redigido.
  router.post("/impersonate", async (req, res) => {
    const reason = motivoDe(req);
    if (!reason) return erro(res, 400, "Informe o motivo do acesso (pelo menos 3 caracteres).", "REASON_REQUIRED");
    const clinicId = String(req.body?.clinicId || "").trim().slice(0, 80);
    if (!clinicId) return erro(res, 400, "Informe a clínica.", "INVALID_CLINIC");
    const out = await iniciarImpersonacao(db, req, { adminUserId: req.platformAdmin.userId, clinicId, reason });
    if (!out) return erro(res, 404, "Clínica não encontrada.", "NOT_FOUND");
    setSuporteCookie(req, res, out.rawToken);
    return res.status(201).json({ ok: true, impersonation: out.impersonation, redirect: "/admin" });
  });

  router.get("/audit", async (req, res) => {
    const p = pagina(req.query.page);
    const onde = [];
    const params = [];
    const action = String(req.query.action || "").trim().slice(0, 80);
    const target = String(req.query.targetId || "").trim().slice(0, 80);
    const admin = String(req.query.adminId || "").trim().slice(0, 80);
    if (action) {
      onde.push("pa.action LIKE ? ESCAPE '\\'");
      params.push(`${action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (target) {
      onde.push("pa.target_id = ?");
      params.push(target);
    }
    if (admin) {
      onde.push("pa.admin_user_id = ?");
      params.push(admin);
    }
    const where = onde.length ? ` WHERE ${onde.join(" AND ")}` : "";
    const total = await db.one(`SELECT COUNT(*) AS n FROM platform_audit pa${where}`, params);
    const rows = await db.all(
      `SELECT pa.*, u.name AS admin_name, u.email AS admin_email FROM platform_audit pa LEFT JOIN users u ON u.id = pa.admin_user_id${where}
        ORDER BY pa.created_at DESC, pa.id DESC LIMIT ? OFFSET ?`,
      [...params, 50, (p - 1) * 50],
    );
    await ver(req, "view.audit", "", "", { action, targetId: target, page: p });
    return res.json({ items: rows.map(formatEvento), total: Number(total.n), page: p, pageSize: 50 });
  });

  router.get("/system", async (req, res) => {
    const emails = {};
    for (const r of await db.all("SELECT status, COUNT(*) AS n FROM email_outbox GROUP BY status")) emails[r.status] = Number(r.n);
    const falhas = await db.all(
      "SELECT id, template, error, attempts, created_at FROM email_outbox WHERE status = 'failed' ORDER BY created_at DESC LIMIT 10",
    );
    const agora = new Date().toISOString();
    const ativos = await db.all(
      `SELECT i.*, u.name AS admin_name, u.email AS admin_email FROM impersonations i LEFT JOIN users u ON u.id = i.admin_user_id
        WHERE i.ended_at IS NULL AND i.expires_at > ? ORDER BY i.started_at DESC`,
      [agora],
    );
    await ver(req, "view.system");
    return res.json({
      // Revisao M11 (filas, menor 6): batimento de cada processo do worker (stale sem batimento ha 2 min).
      worker: await lerWorker(db),
      queues: await lerFilas(db),
      evolution: await lerEvolution(db, { evolution }),
      email: {
        pending: emails.pending || 0,
        sent: emails.sent || 0,
        failed: emails.failed || 0,
        recentFailures: falhas.map((f) => ({ id: f.id, template: f.template, error: String(f.error || "").slice(0, 300), attempts: Number(f.attempts), createdAt: f.created_at })),
      },
      activeSupportSessions: ativos.map(formatImpersonacao),
      time: agora,
    });
  });

  router.use((_req, res) => res.status(404).json({ error: "Endpoint nao encontrado.", code: "NOT_FOUND" }));
  return router;
}

/** Estado do worker para o /system (falha de leitura vira `stale` com o motivo). */
async function lerWorker(db) {
  try {
    const instances = await lerBatimentos(db);
    return { status: await estadoDoWorker(db), lastSeenAt: instances[0]?.lastSeenAt || null, instances };
  } catch (e) {
    console.error?.(`[sistema] batimento ilegivel: ${/** @type {any} */ (e)?.message || e}`);
    return { status: "stale", lastSeenAt: null, instances: [], reason: "batimento indisponível" };
  }
}

function formatEvento(r) {
  return {
    id: r.id,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    reason: r.reason,
    meta: safeJsonParse(r.meta_json, {}),
    ip: r.ip,
    createdAt: r.created_at,
    admin: r.admin_user_id ? { id: r.admin_user_id, name: r.admin_name || "", email: r.admin_email || "" } : null,
  };
}

export function formatImpersonacao(r) {
  const agora = Date.now();
  const expirou = !r.ended_at && new Date(r.expires_at).getTime() <= agora;
  return {
    id: r.id,
    clinicId: r.clinic_id,
    reason: r.reason,
    startedAt: r.started_at,
    expiresAt: r.expires_at,
    endedAt: r.ended_at || (expirou ? r.expires_at : null),
    active: !r.ended_at && !expirou,
    admin: { id: r.admin_user_id, name: r.admin_name || "", email: r.admin_email || "" },
  };
}
