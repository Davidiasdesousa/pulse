import { assertKey } from "../../storage/common.mjs";
import { GUARDA_UPLOAD_S, chaveEmUso } from "../../storage/limpeza.mjs";
import { QUEUES, jobsDoDb } from "../boss.mjs";

const MIDIA_WA_RE = /^clinics\/([\w-]+)\/whatsapp\/([\w.-]+)$/;

/**
 * Midia do WhatsApp ainda esperando o `wa.inbound` gravar a mensagem (revisao do M5a, I-1): o
 * webhook da Evolution sobe o base64 antes de enfileirar, e o job pode viver mais que a guarda
 * (retentativas ate ~5 min cada, expiracao). Job pendente com o nome do arquivo no payload = em uso.
 * @param {import("../../data/types.mjs").Db} db
 * @param {string} key
 */
export async function midiaEsperandoEntrada(db, key) {
  const m = MIDIA_WA_RE.exec(key);
  if (!m) return false;
  const [, clinica, nome] = m;
  // Revisao da M5b (M-7): continencia no jsonb (exata; o LIKE de antes tratava `_` do nome como
  // curinga). Payload do wa.inbound: { clinicId, messages: [{ meta: { media: { file } } }] }.
  const alvo = JSON.stringify({ clinicId: clinica, messages: [{ meta: { media: { file: nome } } }] });
  const row = await db.one(
    "SELECT 1 AS ok FROM pgboss.job WHERE name = ? AND state IN ('created', 'retry', 'active') AND data @> ?::jsonb LIMIT 1",
    [QUEUES.WA_INBOUND, alvo],
  );
  return Boolean(row);
}

/**
 * `storage.del` (revisão do M4, M1): apaga um objeto do storage. `seSemUso`: guarda de upload,
 * só apaga se nenhuma linha do banco aponta para a chave (o upload cuja tx não chegou ao commit).
 * Mídia do WhatsApp com `wa.inbound` ainda pendente: a guarda é reagendada (I-1 do M5a).
 * Falha do storage lança e a fila tenta de novo.
 *
 * @param {{ db: import("../../data/types.mjs").Db, storage: import("../../storage/common.mjs").Storage }} deps
 */
export function createStorageDelHandler({ db, storage }) {
  return async ({ key, seSemUso = false } = {}) => {
    const k = assertKey(key);
    if (seSemUso && (await chaveEmUso(db, k))) return { emUso: true };
    if (seSemUso && (await midiaEsperandoEntrada(db, k))) {
      const jobs = jobsDoDb(db);
      // Sem fila para reagendar: na duvida, nao apaga.
      if (jobs) await jobs.enqueue(QUEUES.STORAGE_DEL, { key: k, seSemUso: true }, { startAfter: GUARDA_UPLOAD_S });
      return { adiado: true };
    }
    await storage.del(k);
    return { apagado: true };
  };
}
