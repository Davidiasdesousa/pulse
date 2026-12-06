/**
 * Stub da trilha A (M5-T2/M5-T6) para o limite por plano, com a MESMA assinatura do real da
 * trilha B (`server/billing/limites.mjs`, M7-T3): `assertLimit(db, accountId, key, opts)`.
 * Aqui e no-op. O ponto de chamada ja e o definitivo: `server/whatsapp.mjs`, dentro da tx que
 * grava a conexao (`connectManaged` e `saveConfig`), com `{ clinicId }` (reconectar a mesma
 * clinica nao conta de novo).
 *
 * Na integracao: trocar o import em `server/whatsapp.mjs` por `./billing/limites.mjs` e apagar
 * este arquivo.
 *
 * @param {import("../data/types.mjs").Db} _db a tx da gravacao da conexao
 * @param {string|null|undefined} _accountId
 * @param {'clinics'|'professionals'|'members'|'whatsapp_numbers'|'storage_mb'} _key
 * @param {{adicionar?: number, userId?: string|null, clinicId?: string|null, bytes?: number}} [_opts]
 * @returns {Promise<void>}
 */
export async function assertLimit(_db, _accountId, _key, _opts = {}) {}
