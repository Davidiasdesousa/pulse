/**
 * Stub da trilha A (M5-T2/M5-T6) para o limite por plano `assertLimit(accountId, recurso)`, que a
 * trilha B implementa na M7-T3 (`whatsapp_numbers`, `clinics`...). Aqui e no-op: a rota ja chama
 * no ponto certo (antes de criar a instancia na Evolution). Na integracao, trocar o import por o
 * modulo real da trilha B e apagar este arquivo.
 *
 * @param {string|null|undefined} _accountId
 * @param {string} _recurso
 * @returns {Promise<void>}
 */
export async function assertLimit(_accountId, _recurso) {}
