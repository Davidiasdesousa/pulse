import express from "express";
import { createActiveClinicMiddleware, createRequireAuth, hasAccess } from "./auth.mjs";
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
import { forNoKeyUpdate, lockResource } from "./data/locks.mjs";
import { searchCiap2 } from "./interoperabilidade.mjs"; // [upstream-pront]
// [upstream-sus] BPA automático
import { audit } from "./security.mjs";
import { normalizeCns } from "./cns.mjs";
import { CAMPOS_MAPEAVEIS, salvarConfigPrefeitura } from "./prefeituras.mjs";
import { BpaSerializationError } from "./bpa-serializer.mjs";
import {
  arquivoDaRemessa,
  buildBpaIExport,
  buildProducao,
  isCompetencia,
  marcarEnviada,
  marcarFora,
  resumoProducao,
  salvarRegra,
  salvarRemessa,
  validCns,
  voltarAoLote,
} from "./bpa.mjs";
import { createStorage, isNotFound, pipeToResponse } from "./storage/index.mjs";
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
 * @param {{ susDbPath?: string, packagesDir?: string, jobs?: import("./jobs/boss.mjs").Jobs|null, storage?: any, log?: any }} [opts]
 *   `jobs`: com fila (o app), a sincronização vira job `sus.sync` no worker e a API só lê
 *   sus.sqlite; sem fila (scripts), sincroniza na própria requisição como antes.
 */
export function createSusAdminRouter(
  db,
  { susDbPath = resolveSusDbPath(), packagesDir = resolveDatasusDir(), jobs = null, storage = null, log = console } = {},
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

  /* ---------- [upstream-sus] BPA automático (faturamento SUS para prefeitura) ---------- */
  const getStorage = () => storage || (storage = createStorage());
  const susOrNull = () => {
    try {
      return getSus();
    } catch {
      return null;
    }
  };
  const onlyGestao = (req, res) => {
    if (hasAccess(req, "gestao")) return true;
    res.status(403).json({ error: "O faturamento SUS é só da gestão.", code: "FORBIDDEN" });
    return false;
  };

  // GET /api/admin/sus/bpa-professionals — CNS e CBO de quem atende (para o BPA-I)
  router.get("/bpa-professionals", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!onlyGestao(req, res)) return;
    const professionals = await db.all(
      "SELECT id, name, cns, cbo_code AS \"cboCode\" FROM professionals WHERE clinic_id = ? ORDER BY active DESC, name, id",
      [req.clinic.id],
    );
    return res.json({ professionals });
  });

  // PATCH /api/admin/sus/bpa-professionals/:id { cns } — CNS do profissional (vazio tira)
  router.patch("/bpa-professionals/:id", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    const cns = normalizeCns(req.body?.cns);
    const cnsInvalido = cns === null || (cns && !validCns(cns));
    const out = await db.tx(async (tx) => {
      // O profissional e conferido antes da validacao: id de outra clinica da 404, nunca 400.
      if (!(await tx.one("SELECT id FROM professionals WHERE clinic_id = ? AND id = ?", [req.clinic.id, req.params.id]))) {
        return { status: 404, body: { error: "Profissional não encontrado.", code: "NOT_FOUND" } };
      }
      if (cnsInvalido) return { status: 400, body: { error: "Informe um CNS com 15 dígitos ou deixe o campo vazio.", code: "INVALID_CNS" } };
      // Trava consultiva do documento antes da linha (D20).
      if (cns) await lockResource(tx, "profissional-doc", `${req.clinic.id}:cns:${cns}`);
      const prof = await tx.one(`SELECT id FROM professionals WHERE clinic_id = ? AND id = ?${forNoKeyUpdate(tx)}`, [req.clinic.id, req.params.id]);
      if (!prof) return { status: 404, body: { error: "Profissional não encontrado.", code: "NOT_FOUND" } };
      if (cns) {
        const outro = await tx.one("SELECT name FROM professionals WHERE clinic_id = ? AND cns = ? AND id != ? LIMIT 1", [req.clinic.id, cns, prof.id]);
        if (outro) return { status: 409, body: { error: `Esse CNS já está no cadastro de ${outro.name}.`, code: "DUPLICATE_PROFESSIONAL_DOC" } };
      }
      await tx.run("UPDATE professionals SET cns = ? WHERE clinic_id = ? AND id = ?", [cns, req.clinic.id, prof.id]);
      return { status: 200 };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    await audit(db, req, "sus.professional.cns_updated", {
      userId: req.user?.id, clinicId: req.clinic.id, status: 200,
      meta: { professionalId: req.params.id, changedFields: ["cns"] },
    });
    res.set("Cache-Control", "no-store");
    return res.json({ cns });
  });

  // GET /api/admin/sus/bpa-settings — órgão responsável e destino da remessa
  router.get("/bpa-settings", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    const settings = await db.one(`
      SELECT bpa_responsible_name AS "responsibleName",
             bpa_responsible_acronym AS "responsibleAcronym",
             bpa_responsible_document AS "responsibleDocument",
             bpa_destination_name AS "destinationName",
             bpa_destination_indicator AS "destinationIndicator",
             bpa_system_version AS "systemVersion"
        FROM clinics WHERE id = ?
    `, [req.clinic.id]);
    res.set("Cache-Control", "no-store");
    return res.json({ settings });
  });

  router.put("/bpa-settings", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    const textField = (value, max) => {
      const text = String(value || "").trim();
      return text.length > 0 && text.length <= max && Array.from(text).every((char) => {
        const code = char.codePointAt(0) || 0;
        return code >= 32 && code <= 255;
      }) ? text : null;
    };
    const responsibleName = textField(req.body?.responsibleName, 30);
    const responsibleAcronym = textField(req.body?.responsibleAcronym, 6);
    const responsibleDocument = String(req.body?.responsibleDocument || "").replace(/\D/g, "");
    const destinationName = textField(req.body?.destinationName, 40);
    const destinationIndicator = String(req.body?.destinationIndicator || "").trim().toUpperCase();
    const systemVersion = textField(req.body?.systemVersion, 10);
    if (!responsibleName || !responsibleAcronym || ![11, 14].includes(responsibleDocument.length)
      || !destinationName || !["M", "E"].includes(destinationIndicator)
      || !systemVersion || !/^[A-Za-z0-9]+$/.test(systemVersion)) {
      return res.status(400).json({
        error: "Revise os dados do órgão responsável, documento, destino, tipo de gestão e versão do sistema.",
        code: "INVALID_BPA_SETTINGS",
      });
    }
    await db.run(`
      UPDATE clinics SET bpa_responsible_name = ?, bpa_responsible_acronym = ?,
        bpa_responsible_document = ?, bpa_destination_name = ?,
        bpa_destination_indicator = ?, bpa_system_version = ?, updated_at = ?
      WHERE id = ?
    `, [responsibleName, responsibleAcronym, responsibleDocument, destinationName,
      destinationIndicator, systemVersion, new Date().toISOString(), req.clinic.id]);
    await audit(db, req, "sus.bpa.settings_updated", {
      userId: req.user?.id, clinicId: req.clinic.id, status: 200,
      meta: { changedFields: ["responsibleName", "responsibleAcronym", "responsibleDocument", "destinationName", "destinationIndicator", "systemVersion"] },
    });
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true });
  });

  // GET /api/admin/sus/export/bpa-i?competencia=AAAAMM&format=json|txt — exportação BPA-I (SIA/SUS), arquivo único
  router.get("/export/bpa-i", async (req, res) => {
    if (!hasAccess(req, "gestao", "profissional")) {
      return res.status(403).json({ error: "Exportação BPA-I restrita à gestão ou profissional de saúde.", code: "FORBIDDEN" });
    }
    res.set("Cache-Control", "no-store");
    try {
      const result = await buildBpaIExport(db, req.clinic.id, {
        competencia: isCompetencia(req.query.competencia) ? String(req.query.competencia) : undefined,
      });
      await audit(db, req, "sus.export.bpa_i", {
        userId: req.user?.id,
        clinicId: req.clinic.id,
        status: 200,
        meta: { competencia: result.competencia, readyCount: result.summary.readyCount, pendingCount: result.summary.pendingCount },
      });
      if (String(req.query.format || "").toLowerCase() === "txt") {
        res.setHeader("Content-Type", "text/plain; charset=iso-8859-1");
        res.setHeader("Content-Disposition", `attachment; filename="BPA-I-${result.competencia}.txt"`);
        return res.send(Buffer.from(result.txt, "latin1"));
      }
      return res.json(result);
    } catch (err) {
      return res.status(400).json({ error: err.message || "Falha ao gerar BPA-I.", code: "SUS_BPAI_ERROR" });
    }
  });

  // GET /api/admin/sus/bpa?competencia=AAAAMM&contrato= — produção do mês montada das evoluções
  router.get("/bpa", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    res.set("Cache-Control", "no-store");
    try {
      const comp = isCompetencia(req.query.competencia) ? String(req.query.competencia) : undefined;
      const contractId = req.query.contrato ? String(req.query.contrato) : undefined;
      const producao = await buildProducao(db, req.clinic.id, comp, { susDb: susOrNull(), contractId });
      return res.json({ ...(await resumoProducao(db, producao)), campos: CAMPOS_MAPEAVEIS });
    } catch (err) {
      return res.status(400).json({ error: err.message || "Falha ao montar a produção.", code: "BPA_ERROR" });
    }
  });

  // PUT /api/admin/sus/bpa/cnes { cnes } — CNES da clínica (7 dígitos), direto do BPA
  router.put("/bpa/cnes", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    const cnes = String(req.body?.cnes || "").replace(/\D/g, "");
    if (!/^\d{7}$/.test(cnes)) return res.status(400).json({ error: "O CNES tem 7 dígitos.", code: "INVALID_CNES" });
    await db.run("UPDATE clinics SET cnes = ?, updated_at = ? WHERE id = ?", [cnes, new Date().toISOString(), req.clinic.id]);
    await audit(db, req, "sus.bpa.cnes_updated", { userId: req.user?.id, clinicId: req.clinic.id, status: 200, meta: { changedFields: ["cnes"] } });
    return res.json({ cnes });
  });

  // PUT /api/admin/sus/bpa/regras/:sigtap — caráter, serviço/classificação e quantidade fixos do procedimento
  router.put("/bpa/regras/:sigtap", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    const out = await salvarRegra(db, req.clinic.id, req.params.sigtap, req.body || {});
    if (out.error) return res.status(400).json({ error: out.error, code: "INVALID_BPA_RULE" });
    await audit(db, req, "sus.bpa.rule_saved", { userId: req.user?.id, clinicId: req.clinic.id, status: 200, meta: { sigtap: req.params.sigtap } });
    return res.json(out);
  });

  // PUT /api/admin/sus/bpa/prefeituras/:id — destino do arquivo e mapeamento dos campos deste contrato
  router.put("/bpa/prefeituras/:id", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    const out = await salvarConfigPrefeitura(db, req.clinic.id, req.params.id, req.body || {});
    if (out.error) return res.status(out.status || 400).json({ error: out.error, code: out.status === 404 ? "NOT_FOUND" : "INVALID_BPA_PREFEITURA" });
    await audit(db, req, "sus.bpa.prefeitura_saved", { userId: req.user?.id, clinicId: req.clinic.id, status: 200, meta: { contractId: req.params.id } });
    return res.json(out);
  });

  // POST /api/admin/sus/bpa/fora/:noteId — tira o atendimento do lote (com motivo)
  router.post("/bpa/fora/:noteId", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    if (!(await marcarFora(db, req.clinic.id, req.params.noteId, req.body?.reason, req.user?.id))) {
      return res.status(404).json({ error: "Atendimento não encontrado.", code: "NOT_FOUND" });
    }
    await audit(db, req, "sus.bpa.note_excluded", { userId: req.user?.id, clinicId: req.clinic.id, status: 200, meta: { noteId: req.params.noteId } });
    return res.json({ ok: true });
  });

  // DELETE /api/admin/sus/bpa/fora/:noteId — volta para o lote
  router.delete("/bpa/fora/:noteId", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    if (!(await voltarAoLote(db, req.clinic.id, req.params.noteId))) {
      return res.status(404).json({ error: "Atendimento não encontrado.", code: "NOT_FOUND" });
    }
    await audit(db, req, "sus.bpa.note_included", { userId: req.user?.id, clinicId: req.clinic.id, status: 200, meta: { noteId: req.params.noteId } });
    return res.json({ ok: true });
  });

  // POST /api/admin/sus/bpa/remessas { competencia, contrato } — gera e guarda o arquivo (nova versão)
  router.post("/bpa/remessas", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    const comp = String(req.body?.competencia || "");
    if (!isCompetencia(comp)) return res.status(400).json({ error: "Competência inválida (AAAAMM).", code: "INVALID_COMPETENCIA" });
    try {
      const contractId = req.body?.contrato ? String(req.body.contrato) : undefined;
      const producao = await buildProducao(db, req.clinic.id, comp, { susDb: susOrNull(), contractId });
      if (contractId && producao.prefeitura?.id !== contractId) {
        return res.status(404).json({ error: "Contrato com prefeitura não encontrado.", code: "NOT_FOUND" });
      }
      const remessa = await salvarRemessa(db, getStorage(), req.clinic.id, producao, req.user?.id, log);
      await audit(db, req, "sus.export.bpa_i", {
        userId: req.user?.id, clinicId: req.clinic.id, status: 201,
        meta: { competencia: comp, versao: remessa.versao, records: remessa.recordCount, contractId: producao.prefeitura?.id || null },
      });
      return res.status(201).json({ remessa });
    } catch (err) {
      if (!(err instanceof BpaSerializationError)) log.error?.(`[bpa] remessa nao gerada: ${err?.message || err}`);
      return res.status(400).json({ error: err instanceof BpaSerializationError ? err.message : "Falha ao gerar o arquivo BPA.", code: "SUS_BPAI_ERROR" });
    }
  });

  // GET /api/admin/sus/bpa/remessas/:id/arquivo — o arquivo exatamente como foi gerado (Latin-1)
  router.get("/bpa/remessas/:id/arquivo", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    const file = await arquivoDaRemessa(db, req.clinic.id, req.params.id);
    if (!file) return res.status(404).json({ error: "Remessa não encontrada.", code: "NOT_FOUND" });
    let obj;
    try {
      obj = await getStorage().getStream(file.storage_key);
    } catch (err) {
      if (isNotFound(err)) return res.status(404).json({ error: "O arquivo desta remessa não está mais no armazenamento.", code: "NOT_FOUND" });
      log.error?.(`[bpa] storage falhou ao ler ${file.storage_key}: ${err?.message || err}`);
      return res.status(503).json({ error: "O arquivo não está disponível agora. Tente de novo em instantes.", code: "STORAGE_UNAVAILABLE" });
    }
    await audit(db, req, "sus.bpa.file_downloaded", { userId: req.user?.id, clinicId: req.clinic.id, status: 200, meta: { remessaId: req.params.id } });
    res.set("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", "text/plain; charset=iso-8859-1");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", `attachment; filename="${String(file.file_name).replace(/[^\w.-]/g, "_")}"`);
    return pipeToResponse(res, obj);
  });

  // POST /api/admin/sus/bpa/remessas/:id/enviada — marca que foi entregue à prefeitura
  router.post("/bpa/remessas/:id/enviada", async (req, res) => {
    if (!onlyGestao(req, res)) return;
    if (!(await marcarEnviada(db, req.clinic.id, req.params.id, req.user?.id))) {
      return res.status(404).json({ error: "Remessa não encontrada ou já marcada.", code: "NOT_FOUND" });
    }
    await audit(db, req, "sus.bpa.sent", { userId: req.user?.id, clinicId: req.clinic.id, status: 200, meta: { remessaId: req.params.id } });
    return res.json({ ok: true });
  });

  return router;
}
