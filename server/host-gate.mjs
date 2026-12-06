// Portao por host (M8-T1/T5/T8): classifica o host de todo pedido (`req.hostInfo`), responde 404 a
// host desconhecido (fora da raiz, slug inexistente, dominio que nao esta ativo) e separa o que
// cada host serve. Sem PULSO_ROOT_DOMAIN todo host e o app e nada muda.
//
// Com a raiz:
//  - app (`app.<raiz>`): painel, API, cadastro. `/` vai para `/admin`; `/c/<slug>` e
//    `/agendar/<slug>` vao para o site da clinica. Links antigos de paciente (confirmar, triagem,
//    proposta, TV) seguem abrindo aqui. Com PULSO_PLATFORM_HOST, `/superadmin` e `/api/platform`
//    saem do app (M8-T8).
//  - clinica (`<slug>.<raiz>` ou dominio proprio ativo): o site e as paginas do paciente; so
//    `/api/public` (da propria clinica). Paginas do painel redirecionam para o app.
//  - raiz (`<raiz>`, `www.<raiz>`): o site da plataforma; so `/api/public/site`. Painel e cadastro
//    redirecionam para o app.
//  - plataforma (PULSO_PLATFORM_HOST, M8-T8): so `/superadmin`, `/api/platform` e `/api/auth`.
//
// Redirecionamento so para origens conhecidas (app, plataforma, site de uma clinica que existe),
// nunca para o Host do pedido.
import { normalizarCaminho } from "./billing/feature-map.mjs";
import { CAMINHO_DESAFIO } from "./dominios.mjs";
import { SUBDOMINIOS_RESERVADOS, classifyHost, configDeHosts, normalizarHost } from "./hosts.mjs";

/**
 * Healthcheck do Coolify/Docker e o /api/ready do balanceador (trilha A, M3-T9) chegam pelo IP ou
 * pelo nome do container: nunca passam pelo host. O /api/ready so diz ok/falhou.
 */
const LIVRE_DE_HOST = new Set(["/api/health", "/api/ready"]);
/** Paginas do painel e da conta: so no app. */
const PAGINAS_DO_APP = /^\/(admin|cadastro|criar-conta|verificar-email|esqueci-senha|redefinir-senha|conta|minha-conta)(\/|$)/;
const PAGINAS_DA_PLATAFORMA = /^\/superadmin(\/|$)/;
const SITE_POR_SLUG = /^\/(c|agendar)\/([^/]+)$/;

const ehApi = (p) => p === "/api" || p.startsWith("/api/");

function naoEncontrado(req, res) {
  if (ehApi(normalizarCaminho(req.path))) return res.status(404).json({ error: "Endpoint nao encontrado.", code: "NOT_FOUND" });
  return res.status(404).type("text/plain; charset=utf-8").send("Endereço não encontrado.");
}

/** Caminho + query do pedido (sem o host), para redirecionar para outra origem. */
const caminhoDoPedido = (req) => (String(req.originalUrl || "/").startsWith("/") ? String(req.originalUrl || "/") : "/");

/**
 * @param {import("./data/types.mjs").Db} db
 * @param {{env?: Record<string, string|undefined>}} [opts]
 */
export function createHostGate(db, { env = process.env } = {}) {
  return async function hostGate(req, res, next) {
    const cfg = configDeHosts(env);
    if (!cfg) {
      req.hostInfo = { kind: "app", host: "" };
      return next();
    }
    const p = normalizarCaminho(req.path);
    if (LIVRE_DE_HOST.has(p)) return next();
    // Desafio HTTP do dominio proprio (revisao M8, I-2): responde antes da classificacao (o
    // pendente e "desconhecido"), so para o Host que e o proprio dominio cadastrado com esse token.
    if ((req.method === "GET" || req.method === "HEAD") && req.path.startsWith(CAMINHO_DESAFIO)) {
      let token = "";
      try {
        token = decodeURIComponent(req.path.slice(CAMINHO_DESAFIO.length));
      } catch {
        token = "";
      }
      const host = normalizarHost(req.headers.host);
      let row = null;
      try {
        row = host && /^[\w-]{1,200}$/.test(token) ? await db.one("SELECT http_proof FROM clinic_domains WHERE domain = ? AND verification_token = ? LIMIT 1", [host, token]) : null;
      } catch (err) {
        return next(err);
      }
      res.setHeader("Cache-Control", "no-store");
      if (!row?.http_proof) return res.status(404).type("text/plain; charset=utf-8").send("Endereço não encontrado.");
      return res.status(200).type("text/plain; charset=utf-8").send(row.http_proof);
    }
    let info;
    try {
      info = await classifyHost(db, req.headers.host, { cfg });
    } catch (err) {
      return next(err);
    }
    req.hostInfo = info;
    req.hostCfg = cfg;
    const api = ehApi(p);
    const pagina = !api && (req.method === "GET" || req.method === "HEAD");
    const ir = (origem, caminho) => res.redirect(302, `${origem}${caminho}`);

    /** `/c/<slug>` e `/agendar/<slug>` fora do host da clinica: para o site dela, se existe. */
    async function siteDaClinica() {
      const m = SITE_POR_SLUG.exec(p);
      if (!m) return false;
      let slug;
      try {
        slug = decodeURIComponent(m[2]);
      } catch {
        return false;
      }
      const clinic = await db.one("SELECT id, slug FROM clinics WHERE slug = ? LIMIT 1", [slug]);
      if (!clinic || SUBDOMINIOS_RESERVADOS.has(clinic.slug) || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(clinic.slug)) return false;
      // Sempre <slug>.<raiz>, nunca o dominio proprio (revisao M8, menor 3): o subdominio e da
      // plataforma e sempre roteia; o dominio proprio depende do DNS da clinica.
      ir(cfg.origem(`${clinic.slug}.${cfg.root}`), m[1] === "agendar" ? "/agendar" : "/");
      return true;
    }

    try {
      switch (info.kind) {
        case "unknown":
          return naoEncontrado(req, res);
        case "app":
          if (cfg.platformHost && /^\/api\/platform(\/|$)/.test(p)) return naoEncontrado(req, res);
          if (cfg.platformHost && pagina && PAGINAS_DA_PLATAFORMA.test(p)) return ir(cfg.platformOrigin, caminhoDoPedido(req));
          if (pagina && p === "/") return ir(cfg.appOrigin, "/admin");
          if (pagina && (await siteDaClinica())) return;
          return next();
        case "platform":
          if (api) return /^\/api\/(platform|auth)(\/|$)/.test(p) ? next() : naoEncontrado(req, res);
          if (pagina && p === "/") return ir(cfg.platformOrigin, "/superadmin");
          if (pagina && PAGINAS_DO_APP.test(p)) return ir(cfg.appOrigin, caminhoDoPedido(req));
          return next();
        case "root":
          if (api) return p === "/api/public/site" ? next() : naoEncontrado(req, res);
          if (pagina && PAGINAS_DO_APP.test(p)) return ir(cfg.appOrigin, caminhoDoPedido(req));
          if (pagina && PAGINAS_DA_PLATAFORMA.test(p)) return ir(cfg.platformOrigin || cfg.appOrigin, caminhoDoPedido(req));
          if (pagina && (await siteDaClinica())) return;
          return next();
        default:
          // clinic | custom
          if (api) return /^\/api\/public(\/|$)/.test(p) ? next() : naoEncontrado(req, res);
          if (pagina && PAGINAS_DO_APP.test(p)) return ir(cfg.appOrigin, caminhoDoPedido(req));
          if (pagina && PAGINAS_DA_PLATAFORMA.test(p)) return ir(cfg.platformOrigin || cfg.appOrigin, caminhoDoPedido(req));
          return next();
      }
    } catch (err) {
      return next(err);
    }
  };
}
