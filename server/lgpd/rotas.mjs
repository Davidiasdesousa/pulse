// Rotas da exportacao total (M10-T3): pedido do dono em "Minha conta", pedido do superadmin
// (motivo obrigatorio, auditado) e o download publico pelo link assinado de 72 h.
import express from "express";
import { auditarPlataforma } from "../platform/audit.mjs";
import { origemDoApp } from "../security.mjs";
import { isNotFound, pipeToResponse } from "../storage/index.mjs";
import { formatarExportacao, linkConfere, solicitarExportacao } from "./exportacao.mjs";

const erro = (res, status, error, code) => res.status(status).json({ error, code });

async function listar(db, accountId) {
  return db.all(
    `SELECT e.*, c.name AS clinic_name FROM tenant_exports e LEFT JOIN clinics c ON c.id = e.clinic_id
      WHERE e.account_id = ? ORDER BY e.created_at DESC, e.id LIMIT 20`,
    [accountId],
  );
}

/**
 * "Minha conta" (dono da conta da clinica ativa): GET lista os pacotes (com o link enquanto
 * vale), POST pede um novo. Livre no somente leitura (Q7: exportar por 90 dias depois de cancelar).
 * @param {import("express").Router} router ja com requireAuth + activeClinic no caminho
 * @param {import("../data/types.mjs").Db} db
 * @param {{ jobs?: any, middlewares: any[] }} deps
 */
export function montarRotasExportacaoConta(router, db, { jobs = null, middlewares }) {
  async function contaDoDono(req, res) {
    const conta = req.clinic?.account_id ? await db.one("SELECT id, owner_user_id FROM accounts WHERE id = ?", [req.clinic.account_id]) : null;
    if (!conta || conta.owner_user_id !== req.user.id) {
      erro(res, 403, "Só o dono da conta exporta os dados da conta.", "ACCOUNT_FORBIDDEN");
      return null;
    }
    return conta;
  }

  router.get("/exportacao", ...middlewares, async (req, res) => {
    const conta = await contaDoDono(req, res);
    if (!conta) return undefined;
    const origem = await origemDoApp(db);
    return res.json({ exports: (await listar(db, conta.id)).map((r) => formatarExportacao(r, { origem })) });
  });

  router.post("/exportacao", ...middlewares, async (req, res) => {
    const conta = await contaDoDono(req, res);
    if (!conta) return undefined;
    const r = await solicitarExportacao(db, jobs, { accountId: conta.id, origem: "owner", solicitante: req.user.id, motivo: "pedido do dono da conta" });
    if (r.emExclusao) return erro(res, 409, "Os dados desta conta estão sendo apagados.", "ACCOUNT_PURGING");
    if (r.emAndamento) return erro(res, 409, "Já tem uma exportação sendo gerada. Aguarde o e-mail com o link.", "EXPORT_IN_PROGRESS");
    if (r.semClinicas) return erro(res, 404, "A conta não tem clínicas para exportar.", "NO_CLINICS");
    const origem = await origemDoApp(db);
    return res.status(202).json({ ok: true, exports: (await listar(db, conta.id)).map((x) => formatarExportacao(x, { origem })) });
  });
}

/**
 * Superadmin: pede a exportacao de uma conta (so o dono da plataforma, motivo obrigatorio). O
 * link vai para o e-mail do dono da conta; a resposta nao traz link (a plataforma nao baixa dado
 * clinico, Q17). Auditado em platform_audit.
 * @param {import("express").Router} router
 * @param {import("../data/types.mjs").Db} db
 * @param {{ soDono: any, motivoDe: (req: any) => string, jobs?: any }} deps
 */
export function montarRotasExportacaoPlataforma(router, db, { soDono, motivoDe, jobs = null }) {
  router.post("/accounts/:id/export", soDono, async (req, res) => {
    const reason = motivoDe(req);
    if (!reason) return erro(res, 400, "Informe o motivo (pelo menos 3 caracteres).", "REASON_REQUIRED");
    const id = String(req.params.id);
    const conta = await db.one("SELECT id FROM accounts WHERE id = ?", [id]);
    if (!conta) return erro(res, 404, "Conta não encontrada.", "NOT_FOUND");
    const r = await solicitarExportacao(db, jobs, { accountId: id, origem: "platform", solicitante: req.user.id, motivo: reason });
    if (r.emExclusao) return erro(res, 409, "Os dados desta conta estão sendo apagados.", "ACCOUNT_PURGING");
    if (r.emAndamento) return erro(res, 409, "Já tem uma exportação dessa conta sendo gerada.", "EXPORT_IN_PROGRESS");
    if (r.semClinicas) return erro(res, 404, "A conta não tem clínicas para exportar.", "NO_CLINICS");
    const ids = (r.exportacoes || []).map((e) => e.id);
    await auditarPlataforma(db, req, { action: "account.export", targetType: "account", targetId: id, reason, meta: { exportIds: ids } });
    return res.status(202).json({ ok: true, exports: (await listar(db, id)).map((x) => formatarExportacao(x)) });
  });
}

/**
 * GET /api/public/exportacao/:id?ate=<ms>&ass=<assinatura>: o pacote por stream. Assinatura
 * errada ou link de outra geracao: 403; vencido: 410; pacote que nao existe mais: 404.
 * @param {import("../data/types.mjs").Db} db
 * @param {{ storage: any, log?: any, agora?: () => number }} deps
 */
export function createExportacaoPublicaRouter(db, { storage, log = console, agora = Date.now }) {
  const router = express.Router();
  router.get("/:id", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const id = String(req.params.id || "");
    const ate = String(req.query.ate || "");
    const ass = String(req.query.ass || "");
    if (!/^exp_[\w-]{1,40}$/.test(id) || !linkConfere(id, ate, ass)) return erro(res, 403, "Link inválido.", "LINK_INVALID");
    if (agora() > Number(ate)) return erro(res, 410, "O link venceu. Peça uma nova exportação em Minha conta.", "LINK_EXPIRED");
    const row = await db.one(
      "SELECT e.id, e.clinic_id, e.status, e.storage_key, e.expires_at, e.created_at, c.slug FROM tenant_exports e LEFT JOIN clinics c ON c.id = e.clinic_id WHERE e.id = ?",
      [id],
    );
    // O link vale para esta geracao do pacote (a mesma validade gravada). No host de uma clinica
    // (subdominio ou dominio proprio) so sai o pacote dela, como as rotas por token (M10-T1): o
    // link de outra clinica responde igual a um link invalido. O link do e-mail aponta para o app.
    const doHost = /** @type {any} */ (req).hostInfo?.clinic;
    if (!row || Date.parse(row.expires_at) !== Number(ate) || (doHost && doHost.id !== row.clinic_id)) {
      return erro(res, 403, "Link inválido.", "LINK_INVALID");
    }
    if (row.status !== "ready" || !row.storage_key) return erro(res, 404, "Esta exportação não está mais disponível.", "EXPORT_NOT_FOUND");
    let obj;
    try {
      obj = await storage.getStream(row.storage_key);
    } catch (e) {
      if (isNotFound(e)) return erro(res, 404, "Esta exportação não está mais disponível.", "EXPORT_NOT_FOUND");
      log.error?.(`[exportacao] download de ${id}: ${/** @type {any} */ (e)?.message || e}`);
      return erro(res, 503, "Não foi possível ler o arquivo agora. Tente de novo em instantes.", "STORAGE_UNAVAILABLE");
    }
    await db.run("UPDATE tenant_exports SET downloads = downloads + 1, last_download_at = ? WHERE id = ?", [new Date().toISOString(), id]).catch(() => {});
    const nome = `bioleitura-${String(row.slug || "clinica").replace(/[^\w-]/g, "")}-${String(row.created_at).slice(0, 10)}.zip`;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${nome}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    return pipeToResponse(res, obj);
  });
  return router;
}
