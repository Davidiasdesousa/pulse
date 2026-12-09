import { createMidiaRouter, createMidiaStatic } from "./midia.mjs";
import { createGestaoRouter } from "./routes-gestao.mjs";
import { createSegurancaAdminRouter } from "./routes-seguranca.mjs"; // [upstream-seg]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import { createActiveClinicMiddleware, createAuthRouter, createRateLimiter, createRequireAuth, hardenInstallation } from "./auth.mjs";
import { createClinicalRedactor, createFilaRouter } from "./fila.mjs";
import { createProntuarioRouter } from "./prontuario.mjs"; // [upstream-pront]
import { backfillClinicMembers } from "./db.mjs";
import { createPgDb } from "./data/pg.mjs";
import { migrate } from "./migrate.mjs";
import { createAdminRouter } from "./routes-admin.mjs";
import { createGrowthAdminRouter, createPublicApiV1Router } from "./routes-growth.mjs";
import { createPublicRouter } from "./routes-public.mjs";
import { createSusAdminRouter } from "./routes-sus.mjs";
import { createWhatsAppAdminRouter, createWhatsAppWebhookBodyParser, createWhatsAppWebhookRouter } from "./routes-whatsapp.mjs";
import { createWhatsAppService } from "./whatsapp.mjs";
import { createAiService } from "./ai.mjs";
import { createAtendimentoService } from "./atendimento.mjs";
import { seedDatabase } from "./seed.mjs";
import { createContaAuthRouter } from "./auth-conta.mjs"; // [trilha B]
import { createMailer } from "./email/index.mjs"; // [trilha B]
import { createPlatformRouter } from "./platform/routes.mjs"; // [trilha B]
import { validarConfigSaas } from "./contas.mjs"; // [trilha B]
import { createMinhaContaRouter } from "./minha-conta.mjs"; // [trilha B]
import { validarPlanoPadrao } from "./billing/planos.mjs"; // [trilha B]
import { createBillingWebhookRouter } from "./billing/webhook.mjs"; // [trilha B]
import { createBillingRouter } from "./billing/checkout.mjs"; // [trilha B]
import { createSitePublicoGuard } from "./billing/site-publico.mjs"; // [trilha B]
import { validarConfigHosts } from "./hosts.mjs"; // [trilha B]
import { createHostGate } from "./host-gate.mjs"; // [trilha B]
import { createDomainsRouter } from "./dominios.mjs"; // [trilha B]
import { criarDisparoSync, registerDomainJobs } from "./dominios-traefik.mjs"; // [trilha B]
import { registerBillingCrons } from "./billing/crons.mjs"; // [trilha B] M7-T7
import { asaasConfigurado, createAsaasClient } from "./billing/asaas.mjs"; // [trilha B] M7-T4
import { ehRaizDaPlataforma, htmlDaPlataforma, htmlDoSiteDaClinica, slugDoCaminho } from "./site-plataforma.mjs"; // [trilha B]
import { createExportacaoPublicaRouter } from "./lgpd/rotas.mjs"; // [M10] exportacao total (download pelo link assinado)
// [trilha A] fila de jobs (M3)
import { createJobs, vincularJobs } from "./jobs/boss.mjs";
import { registrarCrons, registrarHandlers } from "./jobs/handlers/index.mjs";
import { estadoDoWorker, iniciarBatimento } from "./jobs/batimento.mjs"; // [M11-REV] batimento do worker
// [trilha A] arquivos em object storage (M4)
import { createStorage } from "./storage/index.mjs";
import { createPrimeiroAcessoRouter } from "./primeiro-acesso.mjs";
import {
  buildAllowedOrigins,
  createAuditMiddleware,
  createCsrfGuard,
  getTrustProxySetting,
  isCorsOriginAllowed,
  isDemoEnabled,
  securityHeaders,
} from "./security.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
const CLINICA_ASSETS_DIR = path.join(PUBLIC_DIR, "clinica");
const DIST_DIR = path.join(PROJECT_ROOT, "dist");

/** Numero inteiro positivo de uma env, ou o padrao. Com `aceitaZero`, 0 vale (ex.: desligado). */
function envInt(name, padrao, { aceitaZero = false } = {}) {
  const bruto = process.env[name];
  if (bruto === undefined || String(bruto).trim() === "") return padrao;
  const n = Number(bruto);
  return Number.isInteger(n) && (n > 0 || (aceitaZero && n === 0)) ? n : padrao;
}

/**
 * Pool do Postgres do app. Padroes de producao (D20): 10 conexoes por processo, 10 s de espera
 * por conexao livre, conexao ociosa fecha em 30 s e tx parada ha 60 s e derrubada pelo banco.
 */
export function pgPoolOptions(log = console) {
  return {
    max: envInt("PULSO_PG_POOL_MAX", 10),
    connectionTimeoutMillis: envInt("PULSO_PG_CONNECTION_TIMEOUT_MS", 10_000),
    idleTimeoutMillis: envInt("PULSO_PG_IDLE_TIMEOUT_MS", 30_000),
    // 0 desliga o limite no Postgres.
    idle_in_transaction_session_timeout: envInt("PULSO_PG_IDLE_IN_TX_TIMEOUT_MS", 60_000, { aceitaZero: true }),
    onIdleError: (err) => log.error?.(`[pg] conexao ociosa do pool caiu: ${err?.message || err}`),
  };
}

/**
 * Banco do app (so Postgres): `db` pronto (Db de `createPgDb`, ja migrado) ou
 * `databaseUrl` (padrao: `DATABASE_URL` do ambiente). Sem nenhum dos dois, erro.
 * Com URL o app abre o pool e, fora de producao (`NODE_ENV !== "production"`), roda `migrate`
 * no boot. Em producao o schema vem de `npm run migrate` (`node server/migrate.mjs`) antes de
 * subir o app. A fila (pg-boss) mora no mesmo banco: `jobs` pronto, ou o app abre a dele pela URL
 * (a do `db` pronto, `db.url`); fechar o `db` do app tambem para essa fila.
 */
export async function createApp({
  db: providedDb = null,
  databaseUrl = process.env.DATABASE_URL,
  dbPath = undefined,
  susDbPath = process.env.PULSO_SUS_DB_PATH,
  datasusDir = process.env.PULSO_DATASUS_DIR,
  autoSeed = true,
  // [trilha A] sem limitador explicito: o do app conta na tabela rate_limits (M3-T5).
  rateLimiter = null,
  silent = false,
  whatsappDir = undefined,
  examesDir = process.env.PULSO_EXAMES_DIR || path.join(PROJECT_ROOT, "data", "exames"),
  midiaDir = process.env.PULSO_MIDIA_DIR || path.join(PROJECT_ROOT, "data", "midia"),
  billingAsaas = null, // [trilha B] M7-T5: fabrica do cliente Asaas (os testes injetam um servidor falso)
  resolverTxt = undefined, // [trilha B] M8-T2: resolvedor de TXT (os testes injetam um falso)
  // [trilha A] papel do processo (spec §4.2) e fila de jobs. `all`: API e worker no mesmo
  // processo; `api`: só enfileira; `worker`: consome. `jobs`: fila pronta (quem passa, fecha).
  role = "all",
  jobs: providedJobs = null,
  jobsOptions = {},
  // [trilha A] storage de arquivos (M4): pronto (`storage`) ou pelo ambiente (PULSO_STORAGE);
  // `storageDir` e a pasta do driver local (testes). `examesDir`, `midiaDir` e a `media/` do `whatsappDir` so
  // servem para ler (e apagar) arquivo antigo que ficou em disco antes do M4.
  storage: providedStorage = null,
  storageDir = undefined,
  // [trilha A] cliente da Evolution da plataforma (M5); padrao pelo ambiente (PULSO_EVOLUTION_URL).
  evolution = undefined,
  verificarHttp = undefined, // [trilha B] revisao M8 (I-2): desafio HTTP do dominio (os testes injetam)
} = {}) {
  const log = silent ? {} : console;
  validarConfigSaas(process.env, log); // [trilha B] M6: PULSO_SAAS=1 exige PULSO_PUBLIC_URL
  validarConfigHosts(process.env, log); // [trilha B] M8: PULSO_ROOT_DOMAIN coerente com PULSO_PUBLIC_URL
  if (dbPath !== undefined) {
    // O SQLite saiu na M2-T7: quem ainda pede um arquivo nao pode cair no DATABASE_URL da env.
    throw new Error("createApp: dbPath nao existe mais (SQLite removido na M2-T7); use databaseUrl ou DATABASE_URL");
  }
  const storage = providedStorage ?? createStorage(process.env, { dir: storageDir }); // [trilha A]
  const url = providedDb ? null : databaseUrl;
  let db;
  if (providedDb) {
    if (typeof providedDb.one !== "function") throw new Error("createApp: db precisa ser um Db (createPgDb)");
    db = providedDb;
  } else if (url) {
    db = createPgDb(url, pgPoolOptions(log));
    if (process.env.NODE_ENV !== "production") {
      try {
        await migrate(db);
      } catch (e) {
        await db.close().catch(() => {});
        throw e;
      }
    }
  } else {
    throw new Error(
      "DATABASE_URL nao definida: o Pulso roda em Postgres. Em dev: docker compose -f docker-compose.dev.yml up -d e DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/pulso (ver .env.example).",
    );
  }
  // [trilha A] fila (pg-boss, no mesmo Postgres). Com `db` pronto, a fila abre pela URL dele.
  let jobs = providedJobs;
  let wa;
  let ai;
  let team;
  let mailer;
  try {
    // [trilha A] storage alcancavel antes de subir: bucket que nao existe ou credencial sem
    // permissao derruba o boot com a causa, em vez de 503 em cada arquivo (revisao do M4, M2).
    try {
      await storage.check?.();
    } catch (e) {
      throw new Error(`storage indisponivel no boot: ${/** @type {any} */ (e)?.message || e}`);
    }
    if (!jobs) {
      const urlDaFila = url || providedDb?.url || null;
      if (!urlDaFila) throw new Error("createApp: a fila (pg-boss) precisa da URL do Postgres; passe `jobs` ou um `db` de createPgDb");
      jobs = await createJobs({ databaseUrl: urlDaFila, consume: role !== "api", log, ...jobsOptions });
      // Quem so fecha o db (testes, scripts) tambem encerra a fila, senao o processo nao sai.
      const fecharDb = db.close;
      const filaDoApp = jobs;
      db.close = async () => {
        await filaDoApp.stop().catch(() => {});
        await fecharDb.call(db);
      };
    }
    vincularJobs(db, jobs);
    if (autoSeed) {
      // A clinica de exemplo sempre e criada; o login demo (senha publica) so no modo demo.
      await seedDatabase(db, { withDemoUser: isDemoEnabled() });
    }
    await backfillClinicMembers(db);
    await validarPlanoPadrao(db); // [trilha B] M7: o plano padrao do SaaS existe
    await hardenInstallation(db, { log });
    wa = createWhatsAppService(db, { ...(whatsappDir ? { dataDir: whatsappDir } : {}), log, storage, ...(evolution !== undefined ? { evolution } : {}) }); // [trilha A] midia no storage (M4), Evolution (M5)
    ai = createAiService(db, wa, { log, jobs });
    team = createAtendimentoService(db, wa, { ai });
    mailer = createMailer(db, { log }); // [trilha B] M6-T2; [integração] smtp pela fila email.send
    registrarHandlers(jobs, { db, wa, ai, storage, mailer, log, susDbPath, datasusDir }); // [trilha A] storage.del (revisão M4)
    if (role !== "api") {
      await iniciarBatimento(db, jobs, { role, log }); // [M11-REV] batimento do worker (30 s; /api/ready e /system)
      await registrarCrons(jobs, { log }); // [trilha A] crons só em quem consome
      // [integração] crons da trilha B na mesma fila: cobrança diária 08:00 (M7-T7) e domínios a
      // cada 10 min (M8-T3). Erro no registro não derruba o boot (como os crons da trilha A).
      const asaasDoCron = billingAsaas || (asaasConfigurado(process.env) ? () => createAsaasClient({ env: process.env, log }) : null);
      await registerBillingCrons(jobs, { db, mailer, asaas: asaasDoCron, log }).catch((e) => log.error?.(`[jobs] cron billing.daily nao agendado: ${e?.message || e}`));
      await registerDomainJobs(jobs, { db, log, resolverTxt, verificarHttp }).catch((e) => log.error?.(`[jobs] cron domains.sync nao agendado: ${e?.message || e}`));
    }
  } catch (e) {
    // Boot falhou depois do migrate: o pool e a fila abertos aqui nao podem ficar pendurados.
    if (jobs && jobs !== providedJobs) await jobs.stop().catch(() => {});
    if (url) await db.close().catch(() => {});
    throw e;
  }

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", getTrustProxySetting());

  app.use(securityHeaders);
  // [trilha B] M8: host do pedido (app, site da clinica, raiz, dominio proprio); 404 se desconhecido.
  app.use(createHostGate(db));

  const extraOrigins = buildAllowedOrigins();
  app.use(
    cors({
      origin(origin, callback) {
        return callback(null, isCorsOriginAllowed(origin, extraOrigins));
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Clinic-Id", "X-API-Key"],
    }),
  );

  // Resultado de exame vem com o arquivo (ate 8 MB) dentro do JSON: limite proprio so nesta rota.
  app.use("/api/admin/exames", express.json({ limit: "12mb" }));
  app.use("/api/admin/anexos", express.json({ limit: "12mb" }));
  app.use("/api/admin/midia", express.json({ limit: "8mb" }));

  // [trilha A] M5-T3: webhook da instancia gerenciada (midia em base64) com corpo maior, so com token valido.
  app.use("/api/public/whatsapp", createWhatsAppWebhookBodyParser(db));

  // So JSON: sem parser de formulario, um <form> de outro site nao consegue postar na API.
  app.use(
    express.json({
      limit: "2mb",
      // Corpo cru do webhook do WhatsApp: a assinatura da Meta e conferida sobre ele.
      verify: (req, _res, buf) => {
        if (req.originalUrl.startsWith("/api/public/whatsapp/")) req.rawBody = buf;
      },
    }),
  );

  const csrfGuard = createCsrfGuard(extraOrigins);
  app.use("/api/auth", csrfGuard);
  app.use("/api/admin", csrfGuard);
  app.use("/api/admin", createAuditMiddleware(db));

  // Healthcheck
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, service: "pulso", time: new Date().toISOString() });
  });

  // [trilha B] contas, e-mail e cadastro (M6). Antes do router de auth: desliga o /setup no SaaS.
  app.use("/api/auth", createContaAuthRouter(db, { mailer, log }));
  // Superadmin (M6-T6..T9): login normal + TOTP; CSRF como no resto da API com cookie.
  app.use("/api/platform", csrfGuard);
  app.use("/api/platform", createPlatformRouter(db, { log, asaas: billingAsaas, evolution: wa.evolution, jobs })); // [integração] /system le a fila e a Evolution
  // "Minha conta" do dono no painel (M6-T10).
  app.use("/api/admin/conta", createMinhaContaRouter(db, { jobs })); // [M10] exportacao total pela fila
  // [M10] download do pacote da exportacao total pelo link assinado (72 h), sem login.
  app.use("/api/public/exportacao", createExportacaoPublicaRouter(db, { storage, log }));
  // Webhook do Asaas (M7-T6): token proprio no header, fora do CSRF (nao usa cookie).
  app.use("/api/public/billing", createBillingWebhookRouter(db, { mailer, log }));
  // Assinatura no painel e status para as faixas (M7-T5/T8): livre em somente leitura.
  app.use("/api/admin/billing", createBillingRouter(db, { asaas: billingAsaas, log }));
  // Site publico e agendamento fora do ar com a conta em somente leitura (M7-T8).
  app.use("/api/public", createSitePublicoGuard(db));
  // Dominio proprio da clinica (M8-T2): cadastro, verificacao por TXT e remocao.
  // Ativar ou remover dispara o domains.sync (M8-T3: YAML do Traefik).
  app.use("/api/admin/domains", createDomainsRouter(db, { resolverTxt, verificarHttp, aoMudar: criarDisparoSync(db, { log, enfileirar: (f, d, o) => jobs.enqueue(f, d, o) }) })); // [integração] domains.sync pela fila
  // [/trilha B]
  // [trilha A] Prontidão (spec D19, healthcheck do rollout no Coolify): o Postgres responde, a
  // fila está de pé e o storage alcança o bucket/pasta. 503 se não. O /api/health acima segue leve (liveness).
  app.get("/api/ready", async (_req, res) => {
    // Rota sem login: o corpo diz só ok/falhou; o detalhe do erro vai para o log (revisão do M3b, menor 3).
    const checar = async (nome, fn) => {
      let timer;
      try {
        await Promise.race([fn(), new Promise((_, falha) => { timer = setTimeout(() => falha(new Error("sem resposta em 3 s")), 3000); })]);
        return "ok";
      } catch (e) {
        log.error?.(`[ready] ${nome} falhou: ${String(/** @type {any} */ (e)?.message || e).slice(0, 300)}`);
        return "falhou";
      } finally {
        clearTimeout(timer);
      }
    };
    // Storage (revisao do M4, M3): HEAD do bucket no s3, acesso a pasta no local.
    const [banco, fila, arquivos] = await Promise.all([
      checar("db", () => db.one("SELECT 1 AS ok")),
      checar("jobs", () => jobs.ready()),
      checar("storage", async () => {
        await storage.check?.();
      }),
    ]);
    const ok = banco === "ok" && fila === "ok" && arquivos === "ok";
    // [M11-REV] worker parado ou travado (sem batimento ha 2 min): aparece, mas nao derruba a API.
    const worker = await estadoDoWorker(db).catch((e) => {
      log.error?.(`[ready] batimento do worker ilegivel: ${String(/** @type {any} */ (e)?.message || e).slice(0, 300)}`);
      return "stale";
    });
    res.status(ok ? 200 : 503).json({ ok, role, checks: { db: banco, jobs: fila, storage: arquivos }, worker, time: new Date().toISOString() });
  });

  // Rotas de autenticacao e rotas publicas
  app.use("/api/auth", createAuthRouter(db, { rateLimiter: rateLimiter ?? createRateLimiter({ db, scope: "demo" }) })); // [trilha A]
  app.use("/api/public/whatsapp", createWhatsAppWebhookRouter(db, wa, { jobs })); // [trilha A] wa.inbound
  app.use("/api/public", createPublicRouter(db));
  app.use("/api/admin", createClinicalRedactor());
  app.use(
    "/api/admin",
    createFilaRouter(db, { requireAuth: createRequireAuth(db), activeClinic: createActiveClinicMiddleware(db), examesDir, ai, storage, log }), // [trilha A] storage (M4)
  );
  app.use("/api/admin/primeiro-acesso", createPrimeiroAcessoRouter(db));
  app.use("/api/admin/whatsapp", createWhatsAppAdminRouter(db, wa, ai, team));
  app.use("/api/admin", createAdminRouter(db));
  app.use("/api/admin", createGrowthAdminRouter(db, { wa, jobs, log })); // [M11-REV] dados I-2: limpeza ao remover clinica
  app.use("/api/admin", createGestaoRouter(db));
  app.use("/api/admin", createProntuarioRouter(db)); // [upstream-pront] adendo, documentos/A1, alergias, remedios, consentimentos, quebra de vidro, DCB
  app.use("/api/admin", createSegurancaAdminRouter(db)); // [upstream-seg] politica, escopo e trilha
  app.use("/api/admin/midia", createMidiaRouter(db, { midiaDir, storage, log })); // [trilha A] storage (M4)
  app.use("/api/admin/sus", createSusAdminRouter(db, { susDbPath, packagesDir: datasusDir, jobs, storage, log })); // [trilha A] sus.sync pela fila; [upstream-sus] storage das remessas BPA
  app.use("/api/v1", createPublicApiV1Router(db));

  // 404 explicito para qualquer rota /api nao encontrada
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Endpoint nao encontrado.", code: "NOT_FOUND" });
  });

  // Fotos que a clínica sobe (logo, site, equipe): só imagem, servidas sem rodar nada.
  app.use("/midia", createMidiaStatic({ storage, midiaDir, log, db })); // [trilha A] storage, prefixo site/ (M4)

  // Arquivos estaticos de /clinica e favicon
  if (fs.existsSync(CLINICA_ASSETS_DIR)) {
    app.use(
      "/clinica",
      express.static(CLINICA_ASSETS_DIR, {
        maxAge: "7d",
        etag: true,
      }),
    );
  }
  // Build estatico do frontend (/dist) + SPA fallback
  if (fs.existsSync(DIST_DIR)) {
    app.use(
      express.static(DIST_DIR, {
        maxAge: "1h",
        index: false,
      }),
    );
    const indexHtml = path.join(DIST_DIR, "index.html");
    if (fs.existsSync(indexHtml)) {
      // Página pública da clínica: o título e a prévia do link já saem com o nome da clínica
      // (não "Pulso"). O painel (/admin) continua com o nome do sistema.
      // Relê o index.html quando o build muda (sem reiniciar o servidor).
      let htmlCache = { mtime: 0, text: "" };
      const lerHtml = () => {
        const mtime = fs.statSync(indexHtml).mtimeMs;
        if (mtime !== htmlCache.mtime) htmlCache = { mtime, text: fs.readFileSync(indexHtml, "utf8") };
        return htmlCache.text;
      };
      app.get(/^\/(?!api\/).*/, async (req, res) => {
        // [trilha B] M8-T5/T6: na raiz, o site da plataforma (a SPA le a marca <meta name="pulso-host">).
        // No SaaS sem dominio raiz (um host so), o "/" tambem e o site da plataforma.
        if (req.hostInfo?.kind === "root" || (req.path === "/" && ehRaizDaPlataforma(req))) {
          res.set("Cache-Control", "no-cache");
          return res.type("html").send(htmlDaPlataforma(lerHtml()));
        }
        const m = req.path.match(/^\/(?:c\/([^/]+)\/?)?$/);
        if (!m) return res.sendFile(indexHtml);
        // Revisao M11 (publico menor 2): slug com escape torto (/c/%E0) cai na SPA, sem 500.
        const slug = m[1] ? slugDoCaminho(m[1]) : null;
        if (m[1] && slug === null) return res.sendFile(indexHtml);
        const colunas = "SELECT name, city, state, tagline, specialty, logo_url FROM clinics";
        const clinic = m[1]
          ? await db.one(`${colunas} WHERE slug = ?`, [slug])
          : req.hostInfo?.clinic // [trilha B] M8-T5: no host da clinica, a propria
            ? await db.one(`${colunas} WHERE id = ?`, [req.hostInfo.clinic.id])
            : req.hostCfg
              ? null
              : await db.one(`${colunas} ORDER BY is_demo DESC, created_at ASC LIMIT 1`);
        if (!clinic) return res.sendFile(indexHtml);
        // Revisao M11 (publico menor 3): substituicao por funcao (`$` do nome e texto).
        const html = htmlDoSiteDaClinica(lerHtml(), clinic);
        res.set("Cache-Control", "no-cache");
        return res.type("html").send(html);
      });
    }
  } else {
    app.get("/", (_req, res) => {
      res.status(200).type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="pt-BR">
<head><meta charset="utf-8"><title>Bio Leitura API</title></head>
<body style="font-family:system-ui,sans-serif;max-width:600px;margin:48px auto;padding:0 20px;color:#111318;">
  <h1>Bio Leitura · Servidor ativo</h1>
  <p>A API esta rodando na porta 4320. Compile a interface com <code>npm run build</code> ou rode <code>npm run dev</code>.</p>
  <p><a href="/api/health">/api/health</a> · <a href="/api/public/clinic/dra-helena-vilar">/api/public/clinic/dra-helena-vilar</a></p>
</body>
</html>`);
    });
  }

  // Tratamento global de erros
  app.use((err, req, res, _next) => {
    if (err && err.type === "entity.parse.failed") {
      return res.status(400).json({
        error: "JSON invalido no corpo da requisicao.",
        code: "INVALID_JSON",
      });
    }
    const status = Number(err?.status || err?.statusCode) || 500;
    const isProd = process.env.NODE_ENV === "production";
    // Revisao ASVS (M10-T5, V7.1/V7.4): o 5xx vai para o log com metodo e caminho (sem corpo nem
    // query); para o cliente, em producao, so a mensagem generica (nem o codigo do driver do banco).
    if (status >= 500) log.error?.(`[http] ${req.method} ${req.path} -> ${status}: ${String(err?.stack || err?.message || err).slice(0, 2000)}`);
    if (req.path.startsWith("/api/")) {
      return res.status(status).json({
        error: status >= 500 && isProd ? "Erro interno no servidor." : String(err?.message || "Erro interno."),
        code: status >= 500 && isProd ? "INTERNAL_ERROR" : err?.code || "INTERNAL_ERROR",
      });
    }
    return res.status(status).type("text/plain").send("Erro interno no servidor.");
  });

  return { app, db, wa, ai, team, jobs, storage };
}

/**
 * [trilha A] Sobe a API (papel `all` ou `api`) e escuta na porta. SIGTERM/SIGINT fecham o
 * servidor, a fila (esperando os jobs em andamento) e o banco.
 */
export async function startServer({ role = "all", port = Number(process.env.PORT || 4320), host = process.env.HOST || "127.0.0.1" } = {}) {
  const { app, wa, db, jobs } = await createApp({ role });
  const server = app.listen(port, host, () => {
    console.log(`Pulso (${role}) rodando em http://${host}:${port}`);
    // [trilha A] M5-T5: no SaaS (PULSO_SAAS=1) nao ha Baileys a retomar.
    if (wa.baileysLigado) wa.resumeSavedSessions().catch((err) => console.error("[whatsapp] retomar sessões:", err?.message || err));
  });
  let encerrando = false;
  const encerrar = async (sinal) => {
    if (encerrando) return;
    encerrando = true;
    console.log(`[api] ${sinal}: encerrando`);
    await new Promise((ok) => {
      server.close(() => ok(undefined));
      server.closeIdleConnections();
    });
    // A fila para antes do WhatsApp: job em andamento ainda pode enviar pela sessão.
    await jobs.stop().catch(() => {});
    try { await wa.shutdown(); } catch {}
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.once("SIGTERM", () => void encerrar("SIGTERM"));
  process.once("SIGINT", () => void encerrar("SIGINT"));
  return server;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  await startServer({ role: "all" });
}
