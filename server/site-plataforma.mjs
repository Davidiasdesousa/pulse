// Site da plataforma na raiz (M8-T6, marca Bio Leitura, D21): planos publicos, cadastro e entrar.
// Textos de venda, termos e privacidade sao placeholder (DUVIDAS Q2/Q16).
import { configDeHosts } from "./hosts.mjs";

/** @param {import("./data/types.mjs").Db} db */
export async function sitePlataforma(db, env = process.env) {
  const cfg = configDeHosts(env);
  const app = cfg ? cfg.appOrigin : "";
  return {
    kind: "platform",
    brand: { name: "Bio Leitura", logoUrl: "/brand/logo.png" },
    signupUrl: `${app}/cadastro`,
    loginUrl: `${app}/admin`,
    plans: [],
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
