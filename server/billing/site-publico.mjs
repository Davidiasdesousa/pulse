// Site publico e agendamento da clinica desligados quando a conta nao esta ativa (M7-T8, spec
// §6.2): somente leitura (read_only, teste ou carencia vencidos), suspensa, cancelada, ou plano
// sem o recurso `site`. Montado em /api/public antes do router publico; as rotas por token do
// paciente (confirmar, triagem, proposta, ICS) seguem funcionando.
//
// Fail-closed: erro ao ler os direitos tambem deixa o site indisponivel (503).
import { getEntitlements } from "./entitlements.mjs";

const ROTA_SITE = /^\/clinic(?:\/([^/]+))?(?:\/(slots|book))?\/?$/i;

/** Mesma escolha do router publico (findClinicBySlugOrDefault). */
async function clinicaDaRota(db, slug) {
  if (slug && slug !== "default") return db.one("SELECT id, slug, name, account_id FROM clinics WHERE slug = ? OR id = ? LIMIT 1", [slug, slug]);
  return db.one("SELECT id, slug, name, account_id FROM clinics ORDER BY is_demo DESC, created_at ASC LIMIT 1");
}

/**
 * Motivo do site estar fora do ar, ou null se esta no ar.
 * @param {import("../data/types.mjs").Db} db
 * @param {{account_id?: string|null}} clinica
 */
export async function siteIndisponivel(db, clinica, { env = process.env } = {}) {
  if (!clinica?.account_id) return env.PULSO_SAAS === "1" ? "sem_conta" : null;
  let ent;
  try {
    ent = await getEntitlements(db, clinica.account_id, { env });
  } catch {
    return "erro";
  }
  if (ent.readOnly) return ent.readOnlyReason || "read_only";
  if (!ent.features.has("site")) return "sem_site";
  return null;
}

/** @param {import("../data/types.mjs").Db} db */
export function createSitePublicoGuard(db, { env = process.env } = {}) {
  return async function sitePublico(req, res, next) {
    const m = ROTA_SITE.exec(req.path);
    if (!m) return next();
    let slug = m[1];
    try {
      slug = slug ? decodeURIComponent(slug) : slug;
    } catch {
      return next();
    }
    const clinica = await clinicaDaRota(db, slug);
    if (!clinica) return next(); // o router publico responde 404
    const motivo = await siteIndisponivel(db, clinica, { env });
    if (!motivo) return next();
    res.setHeader("Retry-After", "3600");
    return res.status(503).json({
      error: "O site desta clínica está temporariamente indisponível. Para falar com a clínica, use o telefone ou o WhatsApp de costume.",
      code: "CLINIC_UNAVAILABLE",
      clinic: { name: clinica.name, slug: clinica.slug },
    });
  };
}
