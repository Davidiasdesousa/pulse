// Origem dos links que vao para o paciente (M8-T4, spec D14): `publicOriginFor(clinic)` substitui
// a origem global. Com PULSO_ROOT_DOMAIN: o dominio proprio ativo e ja roteado pelo Traefik
// (`routed_at`, marcado pelo domains.sync; revisao M8, I-2) da clinica (o verificado ha mais
// tempo), senao `<slug>.<raiz>`, no esquema e porta da PULSO_PUBLIC_URL. Sem a raiz, a origem de
// sempre: a do painel em pedido logado (origemDoPainel) ou a do app (origemDoApp).
// Nada aqui vem do Host cru do pedido (revisao M6a).
import { configDeHosts } from "./hosts.mjs";
import { origemDoApp, origemDoPainel } from "./security.mjs";

/**
 * @param {import("./data/types.mjs").Db} db
 * @param {{id: string, slug?: string} | string | null | undefined} clinic clinica (ou id)
 * @param {{req?: any, env?: Record<string, string|undefined>}} [opts] `req`: pedido logado do painel
 * @returns {Promise<string>} origem sem barra final (ex.: https://clinica.bioleitura.com.br)
 */
export async function publicOriginFor(db, clinic, { req, env = process.env } = {}) {
  const cfg = configDeHosts(env);
  if (!cfg) return req ? origemDoPainel(req, env) : origemDoApp(db, env);
  const id = typeof clinic === "string" ? clinic : clinic?.id;
  if (!id) return cfg.appOrigin;
  const mapa = await publicOriginsFor(db, [typeof clinic === "string" ? { id } : clinic], { env });
  return mapa.get(id) || cfg.appOrigin;
}

/**
 * Varias clinicas de uma vez (listas do Modo Agencia): uma consulta de dominios para todas.
 * @param {import("./data/types.mjs").Db} db
 * @param {Array<{id: string, slug?: string}>} clinics
 * @param {{req?: any, env?: Record<string, string|undefined>}} [opts]
 * @returns {Promise<Map<string, string>>}
 */
export async function publicOriginsFor(db, clinics, { req, env = process.env } = {}) {
  const out = new Map();
  const lista = (clinics || []).filter((c) => c && c.id);
  if (!lista.length) return out;
  const cfg = configDeHosts(env);
  if (!cfg) {
    const o = req ? origemDoPainel(req, env) : await origemDoApp(db, env);
    for (const c of lista) out.set(c.id, o);
    return out;
  }
  const ids = [...new Set(lista.map((c) => c.id))];
  const marcas = ids.map(() => "?").join(", ");
  const semSlug = lista.filter((c) => !c.slug).map((c) => c.id);
  const slugs = new Map(lista.filter((c) => c.slug).map((c) => [c.id, c.slug]));
  if (semSlug.length) {
    for (const r of await db.all(`SELECT id, slug FROM clinics WHERE id IN (${semSlug.map(() => "?").join(", ")})`, semSlug)) slugs.set(r.id, r.slug);
  }
  const dominios = await db.all(
    `SELECT clinic_id, domain FROM clinic_domains WHERE clinic_id IN (${marcas}) AND status = 'active' AND routed_at IS NOT NULL ORDER BY verified_at ASC, domain ASC`,
    ids,
  );
  for (const d of dominios) if (!out.has(d.clinic_id)) out.set(d.clinic_id, cfg.origem(d.domain));
  for (const id of ids) if (!out.has(id) && slugs.get(id)) out.set(id, cfg.origem(`${slugs.get(id)}.${cfg.root}`));
  return out;
}

/** Caminho da pagina da clinica: `/` no host da clinica (com a raiz), `/c/<slug>` sem ela. */
export function caminhoDoSite(clinic, env = process.env) {
  return configDeHosts(env) ? "/" : `/c/${clinic.slug}`;
}
