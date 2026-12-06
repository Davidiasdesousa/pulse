// Limites do plano (M7-T3): `assertLimit(db, accountId, key)` nos pontos de criacao. Chame
// dentro da tx da criacao: a trava `account-limit` por (conta, limite) serializa as criacoes
// concorrentes ate o commit (D20), entao duas criacoes no ultimo lugar nao passam juntas.
//
// Uso por limite (sempre somado na conta inteira, D11):
// - clinics: clinicas da conta, fora as de exemplo do seed (marca propria `exemplo = 1`).
//   `is_demo` nao entra na conta (revisao M7a, I2): o clone do Modo Agencia grava `is_demo = 1`
//   e escaparia do limite.
// - professionals: profissionais ativos nas clinicas da conta.
// - members: pessoas distintas (users) nas equipes das clinicas da conta.
// - whatsapp_numbers: clinicas da conta com conexao de WhatsApp CONFIGURADA (`WA_CONFIGURADA`).
//   So abrir a tela cria a linha em wa_connections (getConnection), entao a linha sozinha nao
//   conta (revisao M7a). Reconectar a mesma clinica nao conta (opts.clinicId). O ponto de
//   checagem e da trilha A (M5-T6): se o Evolution gravar o status em outra coluna, e so trocar
//   `WA_CONFIGURADA`.
// - storage_mb: calculado, soma de anexos.size_bytes da conta, mais `opts.bytes` do envio.
import { lockResource } from "../data/locks.mjs";
import { LIMITES } from "./catalogo.mjs";
import { getEntitlements } from "./entitlements.mjs";

const MB = 1024 * 1024;

/** Condicao SQL (alias `w` de wa_connections) de conexao que ocupa um numero do plano. */
export const WA_CONFIGURADA = "w.config_enc <> ''";

/** Par (namespace, id) da trava do limite, para `lockResources` junto com outras travas consultivas. */
export function chaveLimite(accountId, key) {
  return /** @type {[string, string]} */ (["account-limit", `${accountId}:${key}`]);
}

/**
 * Pega a trava do limite antes de qualquer trava de linha da tx (regra da M2-T5: consultivas
 * primeiro). O `assertLimit` de depois pega a mesma trava de novo (reentrante na sessao).
 * @param {import("../data/types.mjs").Db} tx
 */
export async function travarLimite(tx, accountId, key) {
  if (accountId) await lockResource(tx, ...chaveLimite(accountId, key));
}

const ROTULO = {
  clinics: "clínicas",
  professionals: "profissionais ativos",
  members: "pessoas na equipe",
  whatsapp_numbers: "números de WhatsApp",
  storage_mb: "MB de arquivos",
};

/** Erro de limite: o handler global devolve `status` e `code`. */
export function erroLimite(key, limite, uso) {
  const msg =
    key === "storage_mb"
      ? `O plano da conta permite ${limite} MB de arquivos e este envio passaria do limite. Troque de plano ou apague arquivos antigos.`
      : `O plano da conta permite até ${limite} ${ROTULO[key]}. Troque de plano para cadastrar mais.`;
  return Object.assign(new Error(msg), { status: 403, code: "LIMIT_REACHED", limit: limite, key, used: uso });
}

/**
 * Uso atual da conta no limite. `storage_mb` volta em bytes.
 * @param {import("../data/types.mjs").Db} db
 */
export async function usoAtual(db, accountId, key) {
  const n = async (sql) => Number((await db.one(sql, [accountId]))?.n || 0);
  switch (key) {
    case "clinics":
      return n("SELECT COUNT(*) AS n FROM clinics WHERE account_id = ? AND exemplo = 0");
    case "professionals":
      return n("SELECT COUNT(*) AS n FROM professionals p JOIN clinics c ON c.id = p.clinic_id WHERE c.account_id = ? AND p.active = 1");
    case "members":
      return n("SELECT COUNT(DISTINCT m.user_id) AS n FROM clinic_members m JOIN clinics c ON c.id = m.clinic_id WHERE c.account_id = ?");
    case "whatsapp_numbers":
      return n(`SELECT COUNT(*) AS n FROM wa_connections w JOIN clinics c ON c.id = w.clinic_id WHERE c.account_id = ? AND ${WA_CONFIGURADA}`);
    case "storage_mb":
      return n("SELECT COALESCE(SUM(a.size_bytes), 0) AS n FROM anexos a JOIN clinics c ON c.id = a.clinic_id WHERE c.account_id = ?");
    default:
      throw new Error(`limite desconhecido: ${key}`);
  }
}

/**
 * Lanca `LIMIT_REACHED` (403) se a criacao passar do limite do plano da conta. Sem limite no
 * plano (ou fora do SaaS sem plano), passa. Erro ao ler os direitos nega (503).
 *
 * @param {import("../data/types.mjs").Db} db de preferencia a tx da criacao
 * @param {string|null|undefined} accountId
 * @param {'clinics'|'professionals'|'members'|'whatsapp_numbers'|'storage_mb'} key
 * @param {{adicionar?: number, userId?: string|null, clinicId?: string|null, bytes?: number}} [opts]
 *   adicionar: quantos entram (padrao 1; clone de clinica copia N profissionais);
 *   userId (members): pessoa que ja esta em outra clinica da conta nao conta de novo;
 *   clinicId (whatsapp_numbers): a clinica que ja tem conexao nao conta de novo;
 *   bytes (storage_mb): tamanho do envio.
 * @returns {Promise<void>}
 */
export async function assertLimit(db, accountId, key, opts = {}) {
  if (!LIMITES.includes(key)) throw new Error(`limite desconhecido: ${key}`);
  if (!accountId) {
    if (process.env.PULSO_SAAS === "1") throw semDireitos(new Error("clinica sem conta"));
    return; // instalacao propria com dado antigo: sem conta, sem limite
  }
  await lockResource(db, ...chaveLimite(accountId, key));
  let ent;
  try {
    ent = await getEntitlements(db, accountId);
  } catch (e) {
    throw semDireitos(e);
  }
  const limite = ent.limits[key];
  if (limite === undefined || limite === null) return;
  const uso = await usoAtual(db, accountId, key);

  if (key === "storage_mb") {
    const bytes = Math.max(0, Number(opts.bytes) || 0);
    if (uso + bytes > limite * MB) throw erroLimite(key, limite, Math.ceil(uso / MB));
    return;
  }
  let adicionar = Number.isInteger(opts.adicionar) && opts.adicionar >= 0 ? opts.adicionar : 1;
  if (key === "members" && opts.userId) {
    const ja = await db.one(
      "SELECT 1 AS x FROM clinic_members m JOIN clinics c ON c.id = m.clinic_id WHERE c.account_id = ? AND m.user_id = ? LIMIT 1",
      [accountId, opts.userId],
    );
    if (ja) adicionar = 0;
  }
  if (key === "whatsapp_numbers" && opts.clinicId) {
    if (await db.one(`SELECT 1 AS x FROM wa_connections w WHERE w.clinic_id = ? AND ${WA_CONFIGURADA}`, [opts.clinicId])) adicionar = 0;
  }
  if (adicionar > 0 && uso + adicionar > limite) throw erroLimite(key, limite, uso);
}

function semDireitos(e) {
  console.error?.(`[limites] negado por erro: ${/** @type {any} */ (e)?.message || e}`);
  return Object.assign(new Error("Não foi possível conferir o plano da conta agora. Tente de novo em instantes."), {
    status: 503,
    code: "ENTITLEMENTS_UNAVAILABLE",
  });
}
