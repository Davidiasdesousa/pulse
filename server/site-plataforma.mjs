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

/**
 * O pedido e para a raiz da plataforma? Com PULSO_ROOT_DOMAIN, quando o host e a raiz. No SaaS
 * sem dominio raiz (um host so, ex.: o endereco do InstaCloud), o host do app tambem e a raiz.
 * @param {{hostInfo?: {kind?: string}, hostCfg?: unknown}} req
 */
export function ehRaizDaPlataforma(req, env = process.env) {
  if (req?.hostInfo?.kind === "root") return true;
  return env.PULSO_SAAS === "1" && !req?.hostCfg;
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

const escHtml = (t) => String(t || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/**
 * Slug de `/c/<slug>` decodificado, ou null se o escape for invalido (`/c/%E0`). Revisao M11
 * (publico menor 2): o decodeURIComponent lancava URIError e o pedido virava 500 com stack no log.
 * @param {string} bruto
 */
export function slugDoCaminho(bruto) {
  try {
    return decodeURIComponent(String(bruto || ""));
  } catch {
    return null;
  }
}

/**
 * index.html do site da clinica: titulo, previa do link (og:) e descricao com o nome dela, e o
 * icone pela logo da propria midia. Revisao M11 (publico menor 3): substituicao por funcao, entao
 * `$&`, `$'` e `` $` `` no nome ou no slogan sao texto (antes expandiam pedacos do modelo).
 * @param {string} html
 * @param {{name?: string, city?: string, state?: string, tagline?: string, specialty?: string, logo_url?: string}} clinic
 */
export function htmlDoSiteDaClinica(html, clinic) {
  const lugar = [clinic.city, clinic.state].filter(Boolean).join("/");
  const titulo = escHtml(lugar ? `${clinic.name} · ${lugar}` : clinic.name);
  const desc = escHtml(clinic.tagline || clinic.specialty || `Agende sua consulta na ${clinic.name}.`);
  const logoPropria = /^\/midia\/[\w-]+\/img_[\w-]+\.(png|jpg|webp)$/.test(clinic.logo_url || "");
  return String(html)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${titulo}</title>\n    <meta property="og:title" content="${titulo}" />\n    <meta property="og:description" content="${desc}" />`)
    .replace(/<meta name="description" content="[^"]*" \/>/, () => `<meta name="description" content="${desc}" />`)
    .replace(/<link rel="icon"[^>]*\/>/, (tag) => (logoPropria ? `<link rel="icon" href="${escHtml(clinic.logo_url)}" />` : tag));
}
