// Portao por host (M8-T1): classifica o host de todo pedido (`req.hostInfo`) e responde 404 a
// host desconhecido (fora da raiz, slug inexistente, dominio que nao esta ativo). Sem
// PULSO_ROOT_DOMAIN todo host e o app e nada muda.
import { normalizarCaminho } from "./billing/feature-map.mjs";
import { classifyHost, configDeHosts } from "./hosts.mjs";

/** Healthcheck do Coolify/Docker chega pelo IP ou pelo nome do container: nunca passa pelo host. */
const LIVRE_DE_HOST = new Set(["/api/health"]);

function naoEncontrado(req, res) {
  const p = normalizarCaminho(req.path);
  if (p === "/api" || p.startsWith("/api/")) return res.status(404).json({ error: "Endpoint nao encontrado.", code: "NOT_FOUND" });
  return res.status(404).type("text/plain; charset=utf-8").send("Endereço não encontrado.");
}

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
    if (LIVRE_DE_HOST.has(normalizarCaminho(req.path))) return next();
    let info;
    try {
      info = await classifyHost(db, req.headers.host, { cfg });
    } catch (err) {
      return next(err);
    }
    req.hostInfo = info;
    req.hostCfg = cfg;
    if (info.kind === "unknown") return naoEncontrado(req, res);
    return next();
  };
}
