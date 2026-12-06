// Contas (D11): uma conta tem 1+ clinicas, a cobranca e por conta e o dono da conta
// (accounts.owner_user_id) e quem cria e clona clinicas nela (Modo Agencia, M6-T5).
import net from "node:net";
import { makeId } from "./db.mjs";
import { emailRealConfigurado } from "./email/index.mjs";
import { turnstileSecret, turnstileSiteKey } from "./turnstile-env.mjs";

/** Modo SaaS (PULSO_SAAS=1): cadastro aberto, sem /api/auth/setup. */
export function isSaasMode() {
  return process.env.PULSO_SAAS === "1";
}

/**
 * Configuracao obrigatoria do modo SaaS, conferida no boot. Sem PULSO_PUBLIC_URL os links dos
 * e-mails e das rotas publicas dependeriam do Host do pedido (forjavel).
 */
export function validarConfigSaas(env = process.env, log = console) {
  if (env.PULSO_SAAS !== "1") return;
  if (turnstileSecret(env) && !turnstileSiteKey(env)) {
    throw new Error("PULSO_TURNSTILE_SECRET sem PULSO_TURNSTILE_SITE_KEY: o cadastro ficaria sem captcha na tela e recusaria todos");
  }
  if (!emailRealConfigurado(env)) {
    log.error?.(
      "[pulso] ATENCAO: PULSO_SAAS=1 sem e-mail configurado (PULSO_SMTP_HOST ou SMTP2GO_API_KEY). Nenhum e-mail sai (verificacao, redefinicao de senha);" +
        ' a tela de login nao oferece "Esqueci minha senha". Configure o e-mail antes de abrir o cadastro.',
    );
  }
  let url = null;
  try {
    url = new URL(String(env.PULSO_PUBLIC_URL || ""));
  } catch {
    url = null;
  }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new Error("PULSO_SAAS=1 exige PULSO_PUBLIC_URL (ex.: https://app.pulso.com.br)");
  }
  // Revisao M11 (publico menor 1): em producao a chave mestra vem do ambiente. Sem ela cada
  // processo gera a sua em data/.pulso-secret.key: com API e worker em containers separados, o
  // link da exportacao assinado pelo worker nao abre na API e o worker nao le os segredos que a
  // API cifrou.
  if (env.NODE_ENV === "production" && !chaveMestraValida(env.PULSO_SECRET_KEY)) {
    throw new Error(
      "PULSO_SAAS=1 em producao exige PULSO_SECRET_KEY (32 bytes: 64 caracteres hex ou base64), a mesma na api e no worker",
    );
  }
  // Revisao de seguranca M10-T5: em producao o app fica atras do Traefik do Coolify, que nao e
  // loopback. Sem "trust proxy", req.secure e falso (cookie de sessao sem Secure nem __Host-, sem
  // HSTS) e req.ip e o do proxy (os limitadores por IP viram um balde so: 30 senhas erradas de
  // qualquer um travam o login de todos). Fail-closed no boot.
  if (env.NODE_ENV === "production" && url.protocol === "https:" && !String(env.PULSO_TRUST_PROXY || "").trim()) {
    throw new Error(
      "PULSO_SAAS=1 em producao com https exige PULSO_TRUST_PROXY (a rede do proxy reverso, ex.: 10.0.0.0/8 ou o numero de saltos, ex.: 1)",
    );
  }
  if (env.NODE_ENV === "production" && String(env.PULSO_TRUST_PROXY || "").trim() && !trustProxyValido(env.PULSO_TRUST_PROXY)) {
    throw new Error(
      `PULSO_SAAS=1 em producao: PULSO_TRUST_PROXY=${JSON.stringify(String(env.PULSO_TRUST_PROXY).slice(0, 40))} invalido. Use o numero de saltos (ex.: 1) ou a rede do proxy (IP/CIDR separados por virgula, ex.: 10.0.0.0/8); "true" confiaria no X-Forwarded-For de qualquer cliente`,
    );
  }
}

/** Chave mestra no formato que `server/secrets.mjs` aceita (64 hex ou base64 de 32 bytes). */
function chaveMestraValida(valor) {
  const v = String(valor || "").trim();
  if (!v) return false;
  if (/^[0-9a-f]{64}$/i.test(v)) return true;
  return /^[A-Za-z0-9+/_-]+={0,2}$/.test(v) && Buffer.from(v, "base64").length === 32;
}

/** Nomes de rede que o `trust proxy` do Express aceita (sub-redes, nunca "qualquer um"). */
const REDES_DO_EXPRESS = new Set(["loopback", "linklocal", "uniquelocal"]);

/**
 * Revisao M11 (contas menor 2): `PULSO_TRUST_PROXY` util em producao: numero de saltos (inteiro
 * >= 1) ou lista de IP/CIDR (ou loopback, linklocal, uniquelocal) separada por virgula. `true`
 * confiaria no X-Forwarded-For mandado pelo cliente (req.ip forjavel: limitadores contornaveis).
 * @param {string} valor
 */
export function trustProxyValido(valor) {
  const v = String(valor || "").trim();
  if (/^\d+$/.test(v)) return Number(v) >= 1;
  const itens = v.split(",").map((x) => x.trim());
  return itens.length > 0 && itens.every((item) => {
    if (REDES_DO_EXPRESS.has(item.toLowerCase())) return true;
    const [ip, prefixo, ...resto] = item.split("/");
    const tipo = net.isIP(ip);
    if (!tipo || resto.length) return false;
    if (prefixo === undefined) return true;
    if (!/^\d{1,3}$/.test(prefixo)) return false;
    return Number(prefixo) <= (tipo === 4 ? 32 : 128);
  });
}

/** Campos de /api/auth/me ligados ao modo SaaS (tela de login e cadastro). */
export function metaConta() {
  return {
    signupOpen: isSaasMode(),
    turnstileSiteKey: turnstileSecret() ? turnstileSiteKey() : "",
    // So com e-mail de verdade (SMTP ou SMTP2GO): sem ele o link nunca chegaria (no SaaS o boot avisa alto).
    passwordResetAvailable: emailRealConfigurado(),
  };
}

/** Dias de teste gratis da conta nova (PULSO_TRIAL_DIAS, padrao 14). */
export function trialDias() {
  const n = Number(process.env.PULSO_TRIAL_DIAS);
  return Number.isInteger(n) && n > 0 ? n : 14;
}

/**
 * Cria uma conta. Chame dentro da tx que cria a primeira clinica dela.
 * @param {import("./data/types.mjs").Db} tx
 * @param {{name: string, ownerUserId?: string|null, status?: string, trialEndsAt?: string|null, now?: Date}} dados
 * @returns {Promise<string>} id da conta
 */
export async function criarConta(tx, { name, ownerUserId = null, status = "trial", trialEndsAt = null, now = new Date() }) {
  const id = makeId("acc");
  const iso = now.toISOString();
  await tx.run(
    `INSERT INTO accounts (id, name, owner_user_id, status, trial_ends_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, String(name || "").slice(0, 140), ownerUserId, status, trialEndsAt, iso, iso],
  );
  return id;
}

/**
 * Limite do plano (`clinics`, `professionals`, `members`, `whatsapp_numbers`, `storage_mb`):
 * regra real na M7-T3 (server/billing/limites.mjs). Chame dentro da tx da criacao; lanca 403
 * `LIMIT_REACHED`. Assinatura `(db, accountId, key, opts?)`.
 */
export { assertLimit } from "./billing/limites.mjs";

/**
 * Conta em que o usuario cria clinicas pelo Modo Agencia: a pedida (`accountId`) ou a da
 * clinica ativa. So o dono da conta pode. Devolve `{account}` ou `{erro: [status, corpo]}`.
 * @param {import("./data/types.mjs").Db} db
 * @param {{userId: string, accountId?: string|null, clinicAccountId?: string|null}} p
 */
export async function contaDoDono(db, { userId, accountId = null, clinicAccountId = null }) {
  const alvo = accountId || clinicAccountId;
  const account = alvo ? await db.one("SELECT * FROM accounts WHERE id = ?", [alvo]) : null;
  if (!account || account.owner_user_id !== userId) {
    return {
      erro: [403, { error: "Só o dono da conta pode criar ou remover clínicas nela.", code: "ACCOUNT_FORBIDDEN" }],
    };
  }
  return { account };
}

/** Resposta a quem tenta anexar um e-mail de fora da conta (revisao M11, C1). */
export const EMAIL_INDISPONIVEL = Object.freeze({ error: "Este e-mail já tem acesso em outra conta. Use outro e-mail.", code: "EMAIL_UNAVAILABLE" });

/**
 * Revisao M11 (contas C1): a pessoa e so desta conta? Falso para admin da plataforma, para quem
 * tem vinculo com clinica de outra conta e para o dono de outra conta (viva). Com `exigirVinculo`
 * (padrao), tambem precisa ser membro de alguma clinica desta conta: um usuario sem clinica nao
 * tem dono, entao nenhuma conta pode toma-lo. A gestao da clinica so anexa, troca a senha,
 * desativa e derruba a sessao de quem passa aqui.
 * @param {import("./data/types.mjs").Db} h
 * @param {string} userId
 * @param {string|null|undefined} accountId
 * @param {{exigirVinculo?: boolean}} [opts]
 */
export async function usuarioSoDestaConta(h, userId, accountId, { exigirVinculo = true } = {}) {
  const conta = String(accountId || "");
  const r = await h.one(
    `SELECT
       (SELECT COUNT(*) FROM clinic_members m JOIN clinics c ON c.id = m.clinic_id WHERE m.user_id = ? AND c.account_id = ?) AS dentro,
       (SELECT COUNT(*) FROM clinic_members m JOIN clinics c ON c.id = m.clinic_id WHERE m.user_id = ? AND c.account_id IS DISTINCT FROM ?) AS fora,
       (SELECT COUNT(*) FROM platform_admins WHERE user_id = ?) AS admin,
       (SELECT COUNT(*) FROM accounts WHERE owner_user_id = ? AND id <> ? AND purged_at IS NULL) AS dono`,
    [userId, conta, userId, conta, userId, userId, conta],
  );
  if (!r || Number(r.admin) > 0 || Number(r.fora) > 0 || Number(r.dono) > 0) return false;
  return !exigirVinculo || Number(r.dentro) > 0;
}

/**
 * Regra de produto (revisao do M6a): no SaaS, enquanto o e-mail do dono da conta nao for
 * confirmado, a conta nao cria chave de API nem cadastra/convida pessoas. Devolve o erro
 * `[403, corpo]` ou null.
 * @param {import("./data/types.mjs").Db} db
 * @param {{account_id?: string|null}} clinic
 */
export async function bloqueioEmailNaoVerificado(db, clinic) {
  if (!isSaasMode() || !clinic?.account_id) return null;
  const dono = await db.one(
    "SELECT u.email_verified_at FROM accounts a JOIN users u ON u.id = a.owner_user_id WHERE a.id = ?",
    [clinic.account_id],
  );
  if (!dono || dono.email_verified_at) return null;
  return [403, { error: "Confirme o e-mail do dono da conta para criar chaves de API e cadastrar pessoas.", code: "EMAIL_NOT_VERIFIED" }];
}
