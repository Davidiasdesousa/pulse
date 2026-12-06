// Dominio proprio da clinica (M8-T2, spec D14). Montado em /api/admin/domains (gestao da
// clinica ativa; o roleGuard nega os outros acessos e o suporte).
//
// - GET    /                  dominios da clinica com as instrucoes de DNS (TXT e CNAME).
// - POST   /                  {domain} cadastra `pending` com um token novo. O mesmo nome pode estar
//                              pendente em varias clinicas; so um fica ativo (revisao M8, I-1).
// - DELETE /:domain           remove (se estava ativo, o Traefik perde o router no proximo sync).
// - POST   /:domain/verify    consulta o TXT `_pulso.<dominio>` E busca o desafio HTTP
//                              `http://<dominio>/.well-known/pulso/<token>` (servido pelo proprio
//                              app, server/host-gate.mjs); com os dois, vira `active` (revisao M8, I-2).
//
// So dominio ativo serve o site (classifyHost); so ativo e ja roteado (`routed_at`, marcado pelo
// domains.sync no worker depois de gravar o YAML) entra nos links (publicOriginFor). A consulta DNS
// e o desafio rodam fora da tx (spec §4.1); a tx rele a linha com trava e so ativa se o token
// ainda e o mesmo. O cron do domains.sync reverifica os ativos (`checarDominio`).
import crypto from "node:crypto";
import dns from "node:dns";
import express from "express";
import { createActiveClinicMiddleware, createRequireAuth } from "./auth.mjs";
import { forNoKeyUpdate, lockResource } from "./data/locks.mjs";
import { configDeHosts, dominioValido } from "./hosts.mjs";
import { safeFetch } from "./net-guard.mjs";
import { audit } from "./security.mjs";

/** Dominios por clinica (cadastrados, ativos ou nao). */
export const MAX_DOMINIOS_POR_CLINICA = 3;
/** Pendente expira (revisao M8, I-1): o nome nao fica preso por quem nunca provou ser dono. */
export const PENDENTE_DIAS = 7;

const limitePendente = (agora) => new Date(agora.getTime() - PENDENTE_DIAS * 86_400_000).toISOString();

/**
 * Housekeeping (cron `domains.sync`): apaga os pendentes ha mais de 7 dias. Devolve quantos.
 * @param {import("./data/types.mjs").Db} db
 */
export async function expirarPendentes(db, agora = new Date()) {
  const r = await db.run("DELETE FROM clinic_domains WHERE status = 'pending' AND pending_since < ?", [limitePendente(agora)]);
  return Number(r?.changes ?? 0);
}
const PREFIXO_TXT = "_pulso";

/** Resolvedor padrao: TXT pelo DNS do sistema, com tempo maximo. */
export async function resolverTxtPadrao(nome, { timeoutMs = 5000 } = {}) {
  const r = new dns.promises.Resolver({ timeout: timeoutMs, tries: 2 });
  return r.resolveTxt(nome);
}

/** Caminho do desafio HTTP (o portao por host serve para dominios cadastrados). */
export const CAMINHO_DESAFIO = "/.well-known/pulso/";

/**
 * Desafio HTTP padrao: GET http://<dominio>/.well-known/pulso/<token>, tempo curto, so endereco
 * publico (net-guard), redirecionamento so dentro do proprio dominio (http -> https). Devolve o
 * corpo (ate 4 KB) ou lanca.
 */
export async function verificarHttpPadrao(dominio, token, { timeoutMs = 5000 } = {}) {
  const { res } = await safeFetch(`http://${dominio}${CAMINHO_DESAFIO}${encodeURIComponent(token)}`, {
    timeoutMs,
    maxRedirects: 2,
    maxBytes: 4096,
    allowHosts: [dominio],
    headers: { "User-Agent": "BioLeitura-Dominios/1.0" },
  });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: "HTTP_STATUS" });
  return (await res.text()).trim();
}

/**
 * TXT `_pulso.<dominio>` = token E desafio HTTP com o `http_proof` da linha. Sem trava: roda fora
 * da tx (DNS e rede). Devolve `{ok: true}` ou `{ok: false, falha}`.
 * @param {{domain: string, verification_token: string, http_proof?: string|null}} row
 * @param {{resolverTxt: (nome: string) => Promise<string[][]>, verificarHttp: (dominio: string, token: string) => Promise<string>}} deps
 */
export async function checarDominio(row, { resolverTxt, verificarHttp }) {
  try {
    const registros = await resolverTxt(`${PREFIXO_TXT}.${row.domain}`);
    const valores = (registros || []).map((partes) => (Array.isArray(partes) ? partes.join("") : String(partes)).trim());
    if (!valores.includes(row.verification_token)) return { ok: false, falha: valores.length ? "TXT_MISMATCH" : "TXT_NOT_FOUND" };
  } catch (e) {
    const code = /** @type {any} */ (e)?.code;
    return { ok: false, falha: code === "ENOTFOUND" || code === "ENODATA" ? "TXT_NOT_FOUND" : "DNS_ERROR" };
  }
  if (!row.http_proof) return { ok: false, falha: "HTTP_NOT_ROUTED" };
  try {
    const corpo = await verificarHttp(row.domain, row.verification_token);
    const a = Buffer.from(String(corpo || ""));
    const b = Buffer.from(String(row.http_proof));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, falha: "HTTP_NOT_ROUTED" };
  } catch {
    return { ok: false, falha: "HTTP_NOT_ROUTED" };
  }
  return { ok: true };
}

const erro = (res, status, error, code, extra = {}) => res.status(status).json({ error, code, ...extra });

/** Alvo do CNAME que a clinica cadastra no provedor de DNS dela. */
export function alvoCname(clinic, env = process.env) {
  const fixo = String(env.PULSO_DOMAIN_CNAME_TARGET || "").trim().toLowerCase();
  if (fixo) return fixo;
  const cfg = configDeHosts(env);
  return cfg ? `${clinic.slug}.${cfg.root}` : "";
}

function formatDominio(row, clinic, env) {
  return {
    domain: row.domain,
    status: row.status,
    verifiedAt: row.verified_at || null,
    // Ativo mas ainda sem o router no Traefik: os links seguem em <slug>.<raiz> ate o sync.
    routed: Boolean(row.routed_at),
    lastCheckAt: row.last_check_at || null,
    lastError: row.last_error || null,
    createdAt: row.created_at,
    dns: {
      txt: { name: `${PREFIXO_TXT}.${row.domain}`, value: row.verification_token },
      cname: { name: row.domain, value: alvoCname(clinic, env) },
    },
  };
}

/**
 * @param {import("./data/types.mjs").Db} db
 * @param {{resolverTxt?: (nome: string) => Promise<string[][]>, aoMudar?: (motivo: string) => (void | Promise<void>), env?: Record<string, string|undefined>, agora?: () => Date}} [opts]
 *   resolverTxt: os testes injetam um resolvedor falso. aoMudar: dispara o `domains.sync` (M8-T3).
 */
export function createDomainsRouter(
  db,
  { resolverTxt = resolverTxtPadrao, verificarHttp = verificarHttpPadrao, aoMudar = () => {}, env = process.env, agora = () => new Date() } = {},
) {
  const router = express.Router();
  router.use(createRequireAuth(db), createActiveClinicMiddleware(db));

  /** Linha do dominio na clinica ativa (dominio de outra clinica = 404, igual a inexistente). */
  async function doClinic(req) {
    const domain = dominioValido(req.params.domain);
    if (!domain) return null;
    return db.one("SELECT * FROM clinic_domains WHERE domain = ? AND clinic_id = ?", [domain, req.clinic.id]);
  }

  router.get("/", async (req, res) => {
    const rows = await db.all("SELECT * FROM clinic_domains WHERE clinic_id = ? ORDER BY created_at ASC", [req.clinic.id]);
    const cfg = configDeHosts(env);
    return res.json({
      enabled: Boolean(cfg),
      subdomain: cfg ? `${req.clinic.slug}.${cfg.root}` : null,
      max: MAX_DOMINIOS_POR_CLINICA,
      domains: rows.map((r) => formatDominio(r, req.clinic, env)),
    });
  });

  router.post("/", async (req, res) => {
    const domain = dominioValido(req.body?.domain);
    if (!domain) return erro(res, 400, "Informe um domínio válido, como suaclinica.com.br.", "DOMAIN_INVALID");
    const cfg = configDeHosts(env);
    if (cfg && (domain === cfg.root || domain.endsWith(`.${cfg.root}`))) {
      return erro(res, 400, "Esse endereço já é da plataforma. Use um domínio seu.", "DOMAIN_INVALID");
    }
    const agoraIso = agora().toISOString();
    const token = `pulso-${crypto.randomBytes(18).toString("base64url")}`;
    const r = await db.tx(async (tx) => {
      // Trava do dominio (dois cadastros do mesmo nome) e da clinica (limite por clinica).
      await lockResource(tx, "clinic-domains", req.clinic.id);
      await lockResource(tx, "clinic-domain", domain);
      if (await tx.one("SELECT 1 AS ok FROM clinic_domains WHERE domain = ? AND clinic_id = ?", [domain, req.clinic.id])) {
        return { status: 409, code: "DOMAIN_EXISTS" };
      }
      // Pendente de outra clinica nao bloqueia (quem provar primeiro vence); ativo de outra, sim.
      if (await tx.one("SELECT 1 AS ok FROM clinic_domains WHERE domain = ? AND status = 'active'", [domain])) {
        return { status: 409, code: "DOMAIN_TAKEN" };
      }
      const n = await tx.one("SELECT COUNT(*) AS n FROM clinic_domains WHERE clinic_id = ?", [req.clinic.id]);
      if (Number(n?.n || 0) >= MAX_DOMINIOS_POR_CLINICA) return { status: 409, code: "DOMAIN_LIMIT" };
      await tx.run(
        "INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, http_proof, pending_since, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)",
        [domain, req.clinic.id, token, crypto.randomBytes(24).toString("base64url"), agoraIso, agoraIso, agoraIso],
      );
      return { status: 201 };
    });
    if (r.status === 409) {
      const msg = {
        DOMAIN_EXISTS: "Esse domínio já está cadastrado nesta clínica.",
        DOMAIN_TAKEN: "Esse domínio já está em uso.",
        DOMAIN_LIMIT: `Cada clínica pode ter até ${MAX_DOMINIOS_POR_CLINICA} domínios.`,
      }[r.code];
      return erro(res, 409, msg, r.code);
    }
    await audit(db, req, "domain.add", { meta: { domain } });
    // O worker grava o router do desafio HTTP (so o caminho /.well-known/pulso/) para o pendente.
    await aoMudar("add");
    const row = await db.one("SELECT * FROM clinic_domains WHERE domain = ? AND clinic_id = ?", [domain, req.clinic.id]);
    return res.status(201).json({ domain: formatDominio(row, req.clinic, env) });
  });

  router.delete("/:domain", async (req, res) => {
    const row = await doClinic(req);
    if (!row) return erro(res, 404, "Domínio não encontrado.", "DOMAIN_NOT_FOUND");
    const apagado = await db.tx(async (tx) => {
      await lockResource(tx, "clinic-domain", row.domain);
      const r = await tx.run("DELETE FROM clinic_domains WHERE domain = ? AND clinic_id = ?", [row.domain, req.clinic.id]);
      return Number(r?.changes ?? r?.rowCount ?? 0) > 0;
    });
    if (!apagado) return erro(res, 404, "Domínio não encontrado.", "DOMAIN_NOT_FOUND");
    await audit(db, req, "domain.remove", { meta: { domain: row.domain, status: row.status } });
    if (row.status === "active") await aoMudar("remove");
    return res.json({ ok: true });
  });

  router.post("/:domain/verify", async (req, res) => {
    const row = await doClinic(req);
    if (!row) return erro(res, 404, "Domínio não encontrado.", "DOMAIN_NOT_FOUND");
    if (row.status === "active") return res.json({ verified: true, domain: formatDominio(row, req.clinic, env) });
    if (row.pending_since && row.pending_since < limitePendente(agora())) {
      await db.run("DELETE FROM clinic_domains WHERE domain = ? AND clinic_id = ? AND status = 'pending'", [row.domain, req.clinic.id]);
      return erro(res, 404, `O prazo de ${PENDENTE_DIAS} dias para verificar acabou. Cadastre o domínio de novo.`, "DOMAIN_EXPIRED");
    }
    // DNS e desafio HTTP fora da tx.
    const checagem = await checarDominio(row, { resolverTxt, verificarHttp });
    const achou = checagem.ok;
    let falha = checagem.ok ? "" : checagem.falha;
    const agoraIso = agora().toISOString();
    const out = await db.tx(async (tx) => {
      await lockResource(tx, "clinic-domain", row.domain);
      const atual = await tx.one(`SELECT * FROM clinic_domains WHERE domain = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [row.domain, req.clinic.id]);
      if (!atual) return { gone: true };
      // Ativo em outra clinica (o outro provou primeiro): este nao ativa. A trava do dominio
      // serializa os verify concorrentes; o indice unico parcial e a ultima barreira.
      const tomado = await tx.one("SELECT 1 AS ok FROM clinic_domains WHERE domain = ? AND status = 'active' AND clinic_id <> ?", [row.domain, req.clinic.id]);
      if (tomado) falha = "DOMAIN_TAKEN";
      // O token mudou (removido e cadastrado de novo no meio): a resposta do DNS nao vale.
      const ativar = achou && !tomado && atual.status === "pending" && atual.verification_token === row.verification_token;
      if (ativar) {
        await tx.run(
          "UPDATE clinic_domains SET status = 'active', verified_at = ?, pending_since = NULL, routed_at = NULL, check_failures = 0, last_check_at = ?, last_error = NULL, updated_at = ? WHERE domain = ? AND clinic_id = ?",
          [agoraIso, agoraIso, agoraIso, row.domain, req.clinic.id],
        );
      } else if (atual.status === "pending") {
        await tx.run("UPDATE clinic_domains SET last_check_at = ?, last_error = ?, updated_at = ? WHERE domain = ? AND clinic_id = ?", [
          agoraIso,
          falha || "TXT_MISMATCH",
          agoraIso,
          row.domain,
          req.clinic.id,
        ]);
      }
      return { ativou: ativar, row: await tx.one("SELECT * FROM clinic_domains WHERE domain = ? AND clinic_id = ?", [row.domain, req.clinic.id]) };
    });
    if (out.gone) return erro(res, 404, "Domínio não encontrado.", "DOMAIN_NOT_FOUND");
    if (out.ativou) {
      await audit(db, req, "domain.verify", { meta: { domain: row.domain } });
      await aoMudar("verify");
    }
    return res.json({ verified: out.row.status === "active", reason: out.row.status === "active" ? null : out.row.last_error, domain: formatDominio(out.row, req.clinic, env) });
  });

  return router;
}
