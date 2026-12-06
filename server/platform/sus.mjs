// Revisao M11 (filas, I-1): no SaaS a base SUS (sus.sqlite, uma para todas as clinicas) e da
// plataforma. So o dono da plataforma forca a sincronizacao com pacote (`filename`), origem e
// `force`, com motivo e auditoria; a clinica so pede a mais nova, uma vez a cada 6 h (routes-sus).
import { BDSIA_FILENAME_RE } from "../datasus.mjs";
import { QUEUES } from "../jobs/boss.mjs";
import { SUS_SYNC_KEY } from "../jobs/handlers/sus-sync.mjs";
import { estadoDoSync } from "../routes-sus.mjs";
import { auditarPlataforma } from "./audit.mjs";

const erro = (res, status, error, code) => res.status(status).json({ error, code });

/**
 * POST /sus/sync { reason, filename?, source?, force? } e GET /sus/sync/:jobId.
 * @param {any} router
 * @param {import("../data/types.mjs").Db} db
 * @param {{ soDono: any, motivoDe: (req: any) => string, jobs: import("../jobs/boss.mjs").Jobs|null }} deps
 */
export function montarRotasSusPlataforma(router, db, { soDono, motivoDe, jobs }) {
  router.post("/sus/sync", soDono, async (req, res) => {
    const reason = motivoDe(req);
    if (!reason) return erro(res, 400, "Informe o motivo (pelo menos 3 caracteres).", "REASON_REQUIRED");
    if (!jobs) return erro(res, 503, "Fila indisponível neste servidor.", "JOBS_UNAVAILABLE");
    const body = req.body || {};
    const filename = body.filename ? String(body.filename).trim() : null;
    if (filename && !BDSIA_FILENAME_RE.test(filename)) return erro(res, 400, "Nome de pacote BDSIA inválido (ex.: BDSIA202611a.exe).", "INVALID_FILENAME");
    const source = ["auto", "local", "ftp"].includes(String(body.source || "auto")) ? String(body.source || "auto") : "auto";
    const force = Boolean(body.force);
    // Fila `exclusive`: com uma sincronizacao na fila ou rodando, devolve o id dela.
    const jobId = await jobs.enqueue(QUEUES.SUS_SYNC, { filename, source, force }, { singletonKey: SUS_SYNC_KEY });
    await auditarPlataforma(db, req, { action: "sus.sync", targetType: "platform", targetId: "sus", reason, meta: { jobId, filename, source, force } });
    const job = await jobs.getJob(QUEUES.SUS_SYNC, jobId);
    return res.status(202).json({ ok: true, jobId, status: job ? estadoDoSync(job) : "queued" });
  });

  router.get("/sus/sync/:jobId", async (req, res) => {
    const job = jobs ? await jobs.getJob(QUEUES.SUS_SYNC, String(req.params.jobId || "")) : null;
    if (!job) return erro(res, 404, "Sincronização não encontrada.", "SUS_SYNC_NOT_FOUND");
    const status = estadoDoSync(job);
    return res.json({
      jobId: job.id,
      status,
      createdAt: job.createdOn,
      startedAt: job.startedOn,
      finishedAt: job.completedOn,
      sync: status === "done" ? job.output : null,
      error: status === "failed" ? String(job.output?.message || job.output?.value?.message || job.output?.value || "Falha ao sincronizar pacote DATASUS.") : null,
    });
  });
}
