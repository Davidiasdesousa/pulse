// Site da plataforma na raiz (M8-T6, marca Bio Leitura, D21): planos publicos, cadastro e entrar.
// Textos de venda sao placeholder (DUVIDAS Q2). Termos, DPA e privacidade: /legal/*.html (M10-T7).
import { lerFeatures, lerLimites } from "./billing/catalogo.mjs";
import { configDeHosts } from "./hosts.mjs";

/** Plano publico e ativo -> vitrine (sem codigo interno, contas ou datas). Plano com JSON quebrado fica de fora. */
function planoDaVitrine(r) {
  try {
    return {
      id: r.id,
      name: r.name,
      description: r.description || "",
      priceCents: Number(r.price_cents || 0),
      billingInterval: r.billing_interval,
      features: lerFeatures(r.features_json),
      limits: lerLimites(r.limits_json),
    };
  } catch {
    return null;
  }
}

/** @param {import("./data/types.mjs").Db} db */
export async function sitePlataforma(db, env = process.env) {
  const cfg = configDeHosts(env);
  const app = cfg ? cfg.appOrigin : "";
  const rows = await db.all(
    "SELECT id, name, description, price_cents, billing_interval, features_json, limits_json FROM plans WHERE public = 1 AND active = 1 ORDER BY sort_order, price_cents, id",
  );
  return {
    kind: "platform",
    brand: { name: "Bio Leitura", logoUrl: "/brand/logo.png" },
    signupUrl: `${app}/cadastro`,
    loginUrl: `${app}/admin`,
    plans: rows.map(planoDaVitrine).filter(Boolean),
  };
}

/**
 * index.html da SPA na raiz: titulo e descricao da plataforma e a marca `pulso-host=root` (a SPA
 * mostra o site da plataforma em vez da landing de uma clinica).
 * @param {string} html
 */
export function htmlDaPlataforma(html) {
  const titulo = "Bio Leitura · Site, agenda e WhatsApp para a sua clínica";
  const desc = "Site com agendamento, confirmação pelo WhatsApp, prontuário e cobrança num lugar só. Teste grátis.";
  return String(html)
    .replace(/<title>[^<]*<\/title>/, `<title>${titulo}</title>
    <meta name="pulso-host" content="root" />
    <meta property="og:title" content="${titulo}" />
    <meta property="og:description" content="${desc}" />`)
    .replace(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${desc}" />`);
}
