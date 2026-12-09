import express from "express";
import { createActiveClinicMiddleware, createRequireAuth } from "./auth.mjs";
import { buildClinicSusRadar } from "./sus-clinica.mjs";
import {
  GRUPOS_SIGTAP,
  computeCompetenciaDiff,
  getProcedureDetail,
  getSusStatus,
  listLocalPackages,
  listMunicipios,
  listRemotePackages,
  openSusDatabase,
  resolveDatasusDir,
  resolveSusDbPath,
  searchSusCatalog,
  simulateMunicipalityContract,
  syncDatasusPackage,
  validateAntiGlosa,
} from "./datasus.mjs";
import { lockResource } from "./data/locks.mjs";
import { searchCiap2 } from "./interoperabilidade.mjs"; // [upstream-pront]
import { QUEUES } from "./jobs/boss.mjs";
import { SUS_SYNC_KEY } from "./jobs/handlers/sus-sync.mjs";
import { assinar, assinaturaConfere } from "./secrets.mjs";

/** Estado do job pg-boss -> estado para a tela. */
const ESTADO_SYNC = { created: "queued", retry: "queued", active: "running", completed: "done", failed: "failed", cancelled: "failed" };

/**
 * Revisao M11 (filas, I-1): no SaaS a base SUS e da plataforma. A clinica so pede a mais nova
 * (`source: auto`) e no maximo um pedido entra na fila a cada 6 h, somando todas as clinicas e o
 * cron. Quem pede dentro da janela recebe o job que ja existe (na fila, rodando ou terminado).
 */
export const SUS_SYNC_JANELA_S = 6 * 3600;

/** Andamento do job do sus.sync para a tela (a falha da importacao termina `completed` com `{ falhou }`). */
export function estadoDoSync(job) {
  const falhou = job.state === "completed" && job.output?.falhou === true;
  return falhou ? "failed" : ESTADO_SYNC[job.state] || job.state;
}

/**
 * Pedido de sincronizacao de uma clinica no SaaS: so `auto`, sem `filename` nem `force`, um por
 * janela de 6 h. A trava consultiva serializa os pedidos simultaneos (o `exclusive` da fila so
 * barra dois jobs vivos, nao um atras do outro).
 * @param {import("./data/types.mjs").Db} db
 * @param {import("./jobs/boss.mjs").Jobs} jobs
 * @returns {Promise<{ id: string, state: string, output: any, reaproveitado: boolean, proximoEm: string }>}
 */
export async function pedirSyncLimitado(db, jobs) {
  return db.tx(async (tx) => {
    await lockResource(tx, "sus-sync", "plataforma");
    const ultimo = await tx.one(
      `SELECT id::text AS id, state, output, created_on FROM pgboss.job
        WHERE name = ? AND created_on > now() - (? * interval '1 second') ORDER BY created_on DESC LIMIT 1`,
      [QUEUES.SUS_SYNC, SUS_SYNC_JANELA_S],
    );
    if (ultimo) {
      const proximoEm = new Date(new Date(ultimo.created_on).getTime() + SUS_SYNC_JANELA_S * 1000).toISOString();
      return { id: String(ultimo.id), state: ultimo.state, output: ultimo.output ?? null, reaproveitado: true, proximoEm };
    }
    // O enqueue usa o pool do pg-boss (mesmo Postgres); a trava so segura os outros pedidos.
    const id = await jobs.enqueue(QUEUES.SUS_SYNC, { filename: null, source: "auto", force: false }, { singletonKey: SUS_SYNC_KEY });
    const job = await jobs.getJob(QUEUES.SUS_SYNC, id);
    return {
      id,
      state: job?.state || "created",
      output: job?.output ?? null,
      reaproveitado: false,
      proximoEm: new Date(Date.now() + SUS_SYNC_JANELA_S * 1000).toISOString(),
    };
  });
}

/**
 * Ticket do sus.sync devolvido a clinica: `<id do job>.<assinatura(clinica, id)>`. A fila e uma
 * so (base SUS global, singletonKey): duas clinicas pedindo juntas caem no mesmo job, mas cada
 * uma recebe o proprio ticket, e o ticket de uma nao abre o andamento na outra.
 */
function ticketDoSync(clinicId, jobId) {
  return `${jobId}.${assinar(`sus.sync|${clinicId}|${jobId}`)}`;
}

/** Id do job se o ticket foi emitido para esta clinica; senao null. */
function idDoTicket(clinicId, ticket) {
  const i = ticket.lastIndexOf(".");
  if (i <= 0) return null;
  const id = ticket.slice(0, i);
  return assinaturaConfere(`sus.sync|${clinicId}|${id}`, ticket.slice(i + 1)) ? id : null;
}

/**
 * @param {any} db
 * @param {{ susDbPath?: string, packagesDir?: string, jobs?: import("./jobs/boss.mjs").Jobs|null }} [opts]
 *   `jobs`: com fila (o app), a sincronização vira job `sus.sync` no worker e a API só lê
 *   sus.sqlite; sem fila (scripts), sincroniza na própria requisição como antes.
 */
export function createSusAdminRouter(
  db,
  { susDbPath = resolveSusDbPath(), packagesDir = resolveDatasusDir(), jobs = null } = {},
) {
  const router = express.Router();
  const requireAuth = createRequireAuth(db);

  router.use(requireAuth);
  router.use(createActiveClinicMiddleware(db));

  // Com fila, a API só lê a base SUS (quem escreve é o worker, M3-T7).
  const getSus = () => openSusDatabase(susDbPath, { readOnly: Boolean(jobs) });

  // GET /api/admin/sus/clinica — os serviços e contratos desta clínica na tabela SUS.
  router.get("/clinica", async (req, res) => {
    try {
      res.json(await buildClinicSusRadar(db, getSus(), req.clinic.id));
    } catch (err) {
      res.status(500).json({ error: err.message || "Não foi possível ler a tabela SUS.", code: "SUS_CLINIC_ERROR" });
    }
  });

  // GET /api/admin/sus/status
  router.get("/status", (_req, res) => {
    try {
      const susDb = getSus();
      const status = getSusStatus(susDb, packagesDir);
      res.json({
        ...status,
        grupos: Object.entries(GRUPOS_SIGTAP).map(([code, label]) => ({ code, label })),
      });
    } catch (err) {
      res.status(500).json({
        error: err.message || "Falha ao ler status da base DATASUS.",
        code: "SUS_STATUS_ERROR",
      });
    }
  });

  // GET /api/admin/sus/packages?remote=1
  router.get("/packages", async (req, res) => {
    const susDb = getSus();
    const localPackages = listLocalPackages(packagesDir);
    const importedRows = susDb
      .prepare("SELECT filename, competencia, revision, source, imported_at, competencias_json, stats_json FROM sus_packages ORDER BY imported_at DESC")
      .all();
    const importedMap = new Map(importedRows.map((r) => [r.filename.toLowerCase(), r]));

    const checkRemote = req.query.remote !== "0" && req.query.remote !== "false";
    let remotePackages = [];
    let ftpAvailable = false;
    let ftpError = null;

    if (checkRemote) {
      try {
        remotePackages = await listRemotePackages({ timeoutMs: 6500 });
        ftpAvailable = true;
      } catch (err) {
        ftpError = err.message || "Não foi possível consultar o FTP oficial do DATASUS.";
      }
    }

    const localSet = new Set(localPackages.map((p) => p.filename.toLowerCase()));

    res.json({
      ftpAvailable,
      ftpError,
      localPackages: localPackages.map((p) => {
        const imp = importedMap.get(p.filename.toLowerCase());
        return {
          ...p,
          indexed: Boolean(imp),
          importedAt: imp?.imported_at || null,
          competencias: imp ? JSON.parse(imp.competencias_json || "[]") : [],
        };
      }),
      remotePackages: remotePackages.slice(0, 24).map((p) => {
        const imp = importedMap.get(p.filename.toLowerCase());
        return {
          ...p,
          downloaded: localSet.has(p.filename.toLowerCase()),
          indexed: Boolean(imp),
          importedAt: imp?.imported_at || null,
        };
      }),
      remoteTotalCount: remotePackages.length,
    });
  });

  // POST /api/admin/sus/sync — com fila: 202 { jobId } (acompanhar em GET /sync/:jobId). Um
  // pedido com outro já na fila ou rodando recebe o id do que está lá (uma sincronização por vez).
  router.post("/sync", async (req, res) => {
    try {
      const body = req.body || {};
      const filename = body.filename ? String(body.filename).trim() : null;
      const source = ["auto", "local", "ftp"].includes(String(body.source || "auto"))
        ? String(body.source || "auto")
        : "auto";
      const force = Boolean(body.force);

      if (jobs && process.env.PULSO_SAAS === "1") {
        // Revisao M11 (filas, I-1): `filename`, `source` e `force` do corpo nao valem no SaaS.
        const r = await pedirSyncLimitado(db, jobs);
        return res.status(202).json({
          ok: true,
          jobId: ticketDoSync(req.clinic.id, r.id),
          status: estadoDoSync(r),
          reused: r.reaproveitado,
          nextAllowedAt: r.proximoEm,
        });
      }

      if (jobs) {
        const id = await jobs.enqueue(QUEUES.SUS_SYNC, { filename, source, force }, { singletonKey: SUS_SYNC_KEY });
        return res.status(202).json({ ok: true, jobId: ticketDoSync(req.clinic.id, id), status: "queued" });
      }

      const result = await syncDatasusPackage({
        filename,
        source,
        force,
        susDbPath,
        packagesDir,
      });

      const status = getSusStatus(getSus(), packagesDir);
      res.json({
        ok: true,
        sync: result,
        status,
      });
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao sincronizar pacote DATASUS.",
        code: "SUS_SYNC_ERROR",
      });
    }
  });

  // GET /api/admin/sus/sync/:jobId — andamento da sincronização pedida.
  router.get("/sync/:jobId", async (req, res) => {
    if (!jobs) return res.status(404).json({ error: "Sincronização sem fila neste servidor.", code: "NOT_FOUND" });
    // O ticket e o id do job assinado para a clinica que pediu: id de outra clinica (ou inventado) da 404.
    const id = idDoTicket(req.clinic.id, String(req.params.jobId || ""));
    const job = id ? await jobs.getJob(QUEUES.SUS_SYNC, id) : null;
    if (!job) return res.status(404).json({ error: "Sincronização não encontrada.", code: "SUS_SYNC_NOT_FOUND" });
    // A falha da sincronização termina o job com { falhou, message } (sem retentativa).
    const status = estadoDoSync(job);
    return res.json({
      jobId: String(req.params.jobId),
      status,
      createdAt: job.createdOn,
      startedAt: job.startedOn,
      finishedAt: job.completedOn,
      sync: status === "done" ? job.output : null,
      error: status === "failed" ? String(job.output?.message || "Falha ao sincronizar pacote DATASUS.") : null,
    });
  });

  // GET /api/admin/sus/diff?from=202610&to=202611&q=&group=&limit=120
  router.get("/diff", (req, res) => {
    try {
      const susDb = getSus();
      const diff = computeCompetenciaDiff(susDb, {
        from: req.query.from ? String(req.query.from).trim() : null,
        to: req.query.to ? String(req.query.to).trim() : null,
        search: req.query.q ? String(req.query.q) : "",
        group: req.query.group ? String(req.query.group) : "",
        limit: req.query.limit ? Number(req.query.limit) : 120,
      });
      res.json(diff);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao calcular diff de competências.",
        code: "SUS_DIFF_ERROR",
      });
    }
  });

  // GET /api/admin/sus/search?q=...&type=all|sigtap|cid|cbo&competencia=...&onlyPriced=1&limit=25
  router.get("/search", (req, res) => {
    try {
      const susDb = getSus();
      const result = searchSusCatalog(susDb, {
        q: req.query.q ? String(req.query.q) : "",
        type: req.query.type ? String(req.query.type).toLowerCase() : "all",
        competencia: req.query.competencia ? String(req.query.competencia).trim() : null,
        group: req.query.group ? String(req.query.group) : "",
        financiamento: req.query.financiamento ? String(req.query.financiamento) : "",
        complexidade: req.query.complexidade ? String(req.query.complexidade) : "",
        onlyPriced: req.query.onlyPriced === "1" || req.query.onlyPriced === "true",
        limit: req.query.limit ? Number(req.query.limit) : 25,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha na busca do catálogo SUS.",
        code: "SUS_SEARCH_ERROR",
      });
    }
  });

  // [upstream-pront] GET /api/admin/sus/ciap2?q=&limit=20 — tabela CIAP-2 (PEC/e-SUS APS), catalogo global.
  router.get("/ciap2", (req, res) => {
    const items = searchCiap2(String(req.query.q || "").slice(0, 80), req.query.limit ? Number(req.query.limit) : 20);
    res.json({ items });
  });

  // GET /api/admin/sus/cids/:codigo — o CID e os procedimentos que o SUS aceita com ele.
  router.get("/cids/:codigo", (req, res) => {
    try {
      const susDb = getSus();
      const code = String(req.params.codigo || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
      const cid = susDb.prepare("SELECT codigo, descricao, restr_sexo, estadio FROM sus_cids WHERE codigo = ? ORDER BY is_current DESC LIMIT 1").get(code);
      if (!cid) return res.status(404).json({ error: "CID não encontrado.", code: "SUS_CID_NOT_FOUND" });
      const cmp = susDb.prepare("SELECT MAX(competencia) AS c FROM sus_procedimentos").get()?.c || null;
      const rows = cmp
        ? susDb
            .prepare(`SELECT p.codigo, p.descricao, p.valor_amb_cents, p.valor_total_cents, pc.principal
                      FROM sus_pacid pc JOIN sus_procedimentos p ON p.competencia = pc.competencia AND p.codigo9 = pc.codigo9
                      WHERE pc.competencia = ? AND pc.cid = ? ORDER BY pc.principal DESC, p.codigo LIMIT 80`)
            .all(cmp, code)
        : [];
      const total = cmp ? susDb.prepare("SELECT COUNT(*) AS n FROM sus_pacid WHERE competencia = ? AND cid = ?").get(cmp, code).n : 0;
      const sexo = { M: "Só masculino", F: "Só feminino" }[cid.restr_sexo] || "Ambos os sexos";
      return res.json({
        codigo: cid.codigo,
        descricao: cid.descricao,
        sexoLabel: sexo,
        competencia: cmp,
        total,
        procedures: rows.map((r) => ({
          codigo: r.codigo,
          codigoFormatado: r.codigo.replace(/^(\d{2})(\d{2})(\d{2})(\d{3})(\d)$/, "$1.$2.$3.$4-$5"),
          descricao: r.descricao,
          cents: r.valor_amb_cents > 0 ? r.valor_amb_cents : r.valor_total_cents,
          principal: r.principal === "S",
        })),
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "Falha ao carregar o CID.", code: "SUS_CID_ERROR" });
    }
  });

  // GET /api/admin/sus/procedures/:codigo?competencia=202611
  router.get("/procedures/:codigo", (req, res) => {
    try {
      const susDb = getSus();
      const detail = getProcedureDetail(susDb, req.params.codigo, {
        competencia: req.query.competencia ? String(req.query.competencia).trim() : null,
      });
      if (!detail) {
        return res.status(404).json({
          error: "Procedimento SIGTAP não encontrado na competência solicitada.",
          code: "SUS_PROCEDURE_NOT_FOUND",
        });
      }
      return res.json(detail);
    } catch (err) {
      return res.status(400).json({
        error: err.message || "Falha ao carregar detalhe do procedimento.",
        code: "SUS_PROCEDURE_ERROR",
      });
    }
  });

  // POST /api/admin/sus/validate
  router.post("/validate", (req, res) => {
    try {
      const susDb = getSus();
      const report = validateAntiGlosa(susDb, req.body || {});
      res.json(report);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao validar regras anti-glosa.",
        code: "SUS_VALIDATE_ERROR",
      });
    }
  });

  // POST /api/admin/sus/simulate
  router.post("/simulate", (req, res) => {
    try {
      const susDb = getSus();
      const simulation = simulateMunicipalityContract(susDb, req.body || {});
      res.json(simulation);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao simular credenciamento municipal.",
        code: "SUS_SIMULATE_ERROR",
      });
    }
  });

  // GET /api/admin/sus/municipios?q=&uf=&condicao=&sort=teto_desc&limit=40&offset=0
  router.get("/municipios", (req, res) => {
    try {
      const susDb = getSus();
      const result = listMunicipios(susDb, {
        q: req.query.q ? String(req.query.q) : "",
        uf: req.query.uf ? String(req.query.uf) : "",
        condicao: req.query.condicao ? String(req.query.condicao) : "",
        sort: req.query.sort ? String(req.query.sort) : "teto_desc",
        limit: req.query.limit ? Number(req.query.limit) : 40,
        offset: req.query.offset ? Number(req.query.offset) : 0,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao consultar municípios IBGE.",
        code: "SUS_MUNICIPIOS_ERROR",
      });
    }
  });

  return router;
}
