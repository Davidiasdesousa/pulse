import { assertKey } from "../../storage/common.mjs";
import { chaveEmUso } from "../../storage/limpeza.mjs";

/**
 * `storage.del` (revisão do M4, M1): apaga um objeto do storage. `seSemUso`: guarda de upload,
 * só apaga se nenhuma linha do banco aponta para a chave (o upload cuja tx não chegou ao commit).
 * Falha do storage lança e a fila tenta de novo.
 *
 * @param {{ db: import("../../data/types.mjs").Db, storage: import("../../storage/common.mjs").Storage }} deps
 */
export function createStorageDelHandler({ db, storage }) {
  return async ({ key, seSemUso = false } = {}) => {
    const k = assertKey(key);
    if (seSemUso && (await chaveEmUso(db, k))) return { emUso: true };
    await storage.del(k);
    return { apagado: true };
  };
}
