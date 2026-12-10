// Chaves do Turnstile (captcha do cadastro). Nomes do projeto (PULSO_TURNSTILE_*) ou os que o
// InstaCloud da Bio Leitura usa (TURNSTILE_KEY e TURNSTILE_SECRET). Sem dependencias: e lido por
// security.mjs, contas.mjs e auth-conta.mjs.

/** Chave do site (vai para a tela). */
export function turnstileSiteKey(env = process.env) {
  return String(env.PULSO_TURNSTILE_SITE_KEY || env.TURNSTILE_KEY || env.TURNSTILE_SITE_KEY || "").trim();
}

/** Chave secreta (so no servidor). Sem ela o captcha fica desligado. */
export function turnstileSecret(env = process.env) {
  return String(env.PULSO_TURNSTILE_SECRET || env.TURNSTILE_SECRET || env.TURNSTILE_SECRET_KEY || "").trim();
}
