// Hosts da plataforma (M8, spec D14, DUVIDAS Q1): `app.<raiz>` e o painel e a API,
// `<slug>.<raiz>` e o site da clinica, `<raiz>` (e `www.<raiz>`) e o site da plataforma, e um
// dominio proprio ativo (M8-T2) e o site da clinica dona dele.
//
// Variaveis de ambiente:
//  - PULSO_ROOT_DOMAIN   dominio raiz (ex.: bioleitura.com.br; em dev, `localhost`). Sem ela,
//                        nada muda: todo host e o app (instalacao propria e testes antigos).
//  - PULSO_APP_HOST      host do painel e da API (padrao `app.<raiz>`).
//  - PULSO_PLATFORM_HOST host proprio do superadmin (M8-T8; sem ela, o superadmin segue no app).
//  - PULSO_PUBLIC_URL    origem do app; com a raiz, o host dela tem que ser o PULSO_APP_HOST.
//                        O esquema e a porta dela valem para todas as origens geradas aqui
//                        (em dev: http://app.localhost:4320 -> http://<slug>.localhost:4320).
//
// O Host do pedido so escolhe entre hosts conhecidos (a raiz, o app, um slug que existe, um
// dominio ativo no banco). Nenhuma origem e montada a partir do Host cru (revisao M6a:
// envenenamento por Host).

/** Subdominios que nunca sao de clinica (o slug da clinica tambem nao pode ser um deles). */
export const SUBDOMINIOS_RESERVADOS = new Set([
  "app", "admin", "www", "api", "mail", "smtp", "static", "cdn", "assets", "status", "suporte", "superadmin", "plataforma", "staging", "dev",
]);

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Host em forma canonica (minusculo, sem porta, sem ponto final) ou "" se nao for um nome DNS
 * valido. IP literal e IPv6 viram "" (nunca sao host da plataforma).
 * @param {unknown} valor
 */
export function normalizarHost(valor) {
  let h = String(valor ?? "").trim().toLowerCase();
  if (!h || h.length > 260) return "";
  if (h.startsWith("[")) return "";
  h = h.replace(/:\d{1,5}$/, "").replace(/\.$/, "");
  if (!h || h.length > 253) return "";
  const labels = h.split(".");
  if (!labels.every((l) => LABEL.test(l))) return "";
  return h;
}

/** Nome de dominio proprio aceitavel: pelo menos dois rotulos e TLD com letra. */
export function dominioValido(valor) {
  const h = normalizarHost(valor);
  if (!h) return "";
  const labels = h.split(".");
  if (labels.length < 2 || !/[a-z]/.test(labels[labels.length - 1])) return "";
  return h;
}

/**
 * Configuracao de hosts lida do ambiente, ou null sem PULSO_ROOT_DOMAIN (modo de sempre).
 * Lanca se a configuracao for incoerente (conferida no boot por `validarConfigHosts`).
 * @param {Record<string, string|undefined>} [env]
 */
export function configDeHosts(env = process.env) {
  const brutoRaiz = String(env.PULSO_ROOT_DOMAIN || "").trim();
  if (!brutoRaiz) return null;
  const root = normalizarHost(brutoRaiz);
  if (!root) throw new Error(`PULSO_ROOT_DOMAIN invalido: ${brutoRaiz}`);
  const appHost = normalizarHost(env.PULSO_APP_HOST) || `app.${root}`;
  const brutoPlataforma = String(env.PULSO_PLATFORM_HOST || "").trim();
  const platformHost = normalizarHost(brutoPlataforma) || null;
  let proto = "https:";
  let port = "";
  const pub = String(env.PULSO_PUBLIC_URL || "").trim();
  if (pub) {
    let u;
    try {
      u = new URL(pub);
    } catch {
      throw new Error(`PULSO_PUBLIC_URL invalida: ${pub}`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("PULSO_PUBLIC_URL precisa ser http(s)");
    if (normalizarHost(u.hostname) !== appHost) {
      throw new Error(`PULSO_PUBLIC_URL (${u.hostname}) precisa apontar para o host do app (${appHost}) quando PULSO_ROOT_DOMAIN esta definida`);
    }
    proto = u.protocol;
    port = u.port;
  }
  // M8-T8 (host proprio do superadmin) esta pendente: sem o cookie proprio da plataforma e a
  // passagem da impersonacao para o app, separar o host deixaria o suporte quebrado pela metade.
  // Fail-closed: o boot recusa a variavel ate a M8-T8 entrar. O portao (server/host-gate.mjs) ja
  // tem as regras do host da plataforma para quando ela entrar.
  // Vale o valor bruto: um valor que nao normaliza (porta, IP, lixo) nao pode cair em "sem host".
  if (brutoPlataforma) {
    throw new Error("PULSO_PLATFORM_HOST ainda nao e suportada (M8-T8 pendente): remova a variavel; o superadmin fica em /superadmin no host do app");
  }
  if (platformHost && (platformHost === appHost || platformHost === root)) {
    throw new Error("PULSO_PLATFORM_HOST precisa ser diferente do app e da raiz");
  }
  const origem = (host) => `${proto}//${host}${port ? `:${port}` : ""}`;
  return {
    root,
    appHost,
    platformHost,
    proto,
    port,
    origem,
    appOrigin: origem(appHost),
    platformOrigin: platformHost ? origem(platformHost) : null,
    rootOrigin: origem(root),
  };
}

/** Confere a configuracao no boot (lanca com a mensagem do problema). */
export function validarConfigHosts(env = process.env, log = console) {
  const cfg = configDeHosts(env);
  if (cfg) log?.info?.(`[hosts] raiz ${cfg.root}, app ${cfg.appHost}${cfg.platformHost ? `, plataforma ${cfg.platformHost}` : ""}`);
  return cfg;
}

/** Busca padrao de dominio proprio ativo (M8-T2). */
async function clinicaDoDominio(db, host) {
  return db.one(
    `SELECT c.id, c.slug, c.name, c.account_id FROM clinic_domains d JOIN clinics c ON c.id = d.clinic_id
      WHERE d.domain = ? AND d.status = 'active' LIMIT 1`,
    [host],
  );
}

/**
 * Classifica o host do pedido.
 * @param {import("./data/types.mjs").Db} db
 * @param {unknown} hostBruto valor do cabecalho Host
 * @param {{env?: Record<string, string|undefined>, cfg?: ReturnType<typeof configDeHosts>}} [opts]
 * @returns {Promise<{kind: 'app'|'platform'|'root'|'clinic'|'custom'|'unknown', host: string, clinic?: {id: string, slug: string, name: string, account_id: string|null}, motivo?: string}>}
 */
export async function classifyHost(db, hostBruto, { env = process.env, cfg } = {}) {
  const c = cfg === undefined ? configDeHosts(env) : cfg;
  const host = normalizarHost(hostBruto);
  if (!c) return { kind: "app", host };
  if (!host) return { kind: "unknown", host, motivo: "host_invalido" };
  if (host === c.appHost) return { kind: "app", host };
  if (c.platformHost && host === c.platformHost) return { kind: "platform", host };
  if (host === c.root || host === `www.${c.root}`) return { kind: "root", host };
  const sufixo = `.${c.root}`;
  if (host.endsWith(sufixo)) {
    const label = host.slice(0, -sufixo.length);
    if (label.includes(".") || SUBDOMINIOS_RESERVADOS.has(label)) return { kind: "unknown", host, motivo: "subdominio" };
    const clinic = await db.one("SELECT id, slug, name, account_id FROM clinics WHERE slug = ? LIMIT 1", [label]);
    if (!clinic) return { kind: "unknown", host, motivo: "slug" };
    return { kind: "clinic", host, clinic };
  }
  const clinic = await clinicaDoDominio(db, host);
  if (!clinic) return { kind: "unknown", host, motivo: "dominio" };
  return { kind: "custom", host, clinic };
}

/** Atalho para middlewares: classifica uma vez por pedido (fica em `req.hostInfo`). */
export async function hostDoPedido(db, req) {
  if (!req.hostInfo) req.hostInfo = await classifyHost(db, req.headers?.host);
  return req.hostInfo;
}
