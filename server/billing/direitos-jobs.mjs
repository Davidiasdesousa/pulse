// Direitos da conta (M7-T2) nos jobs do worker (integracao das trilhas). As rotas HTTP ja passam
// pelo `direitosGuard`; o que roda sozinho no worker (resposta automatica da IA e mensagens de
// regra do WhatsApp) confere aqui. Fail-closed como as rotas: erro ao ler os direitos = nao roda.
//
// Decisao (BACKLOG): em somente leitura nada automatico sai para o paciente (nem a IA nem as
// regras); o envio humano ja e barrado pela rota (423). M10y: o `wa.send` (recurso `whatsapp`) e o
// `webhook.deliver` (recurso `api`) tambem conferem; mensagem que estava na fila quando a conta
// ficou somente leitura vira "nao enviada" com o motivo, e o webhook nao entrega (motivo no log).
import { getEntitlements } from "./entitlements.mjs";

/**
 * @param {import("../data/types.mjs").Db} db
 * @param {string} clinicId
 * @param {string[]} recursos recursos do plano exigidos (todos)
 * @param {{env?: Record<string, string|undefined>}} [opts]
 * @returns {Promise<{ok: true} | {ok: false, motivo: string}>}
 */
export async function direitosDoJob(db, clinicId, recursos, { env = process.env } = {}) {
  try {
    const c = await db.one("SELECT account_id FROM clinics WHERE id = ?", [String(clinicId || "")]);
    if (!c) return { ok: false, motivo: "clinica_inexistente" };
    if (!c.account_id) return env.PULSO_SAAS === "1" ? { ok: false, motivo: "sem_conta" } : { ok: true };
    const ent = await getEntitlements(db, c.account_id, { env });
    if (ent.readOnly) return { ok: false, motivo: `somente_leitura:${ent.readOnlyReason}` };
    const falta = recursos.find((r) => !ent.features.has(r));
    if (falta) return { ok: false, motivo: `fora_do_plano:${falta}` };
    return { ok: true };
  } catch (e) {
    console.error?.(`[direitos] job da clinica ${clinicId} negado por erro: ${/** @type {any} */ (e)?.message || e}`);
    return { ok: false, motivo: "direitos_indisponiveis" };
  }
}
