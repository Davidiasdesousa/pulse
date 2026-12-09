// Trilha de auditoria encadeada (frente SEG, porte do projeto original: AUDIT_GENESIS_HASH e
// computeAuditEntryHash). Cada linha leva `seq`, o hash da anterior (`prev_hash`) e o proprio
// (`entry_hash` = SHA-256 de uma forma canonica da linha). Mudar, apagar ou inserir uma linha no
// meio quebra a cadeia, e a verificacao aponta onde.
//
// Diferenca do original (SQLite, uma cadeia so, SAVEPOINT): no fork a cadeia e POR CLINICA
// (`COALESCE(clinic_id, '')`), com indice unico (cadeia, seq): varias instancias da API nao
// repetem o numero (insercao otimista e, sob muita disputa, a trava consultiva
// `audit-seq:<clinica>`, D20), e o pedido de uma clinica nao espera a trilha de outra. A
// verificacao de uma clinica le so as linhas dela, entao nao revela nada de outra.
import crypto from "node:crypto";
import { lockResource } from "./data/locks.mjs";

export const AUDIT_GENESIS_HASH = "GENESIS";

/**
 * Selo SHA-256 canonico de uma linha do audit_log, encadeado ao da anterior (`prev_hash`).
 * Mesma forma do projeto original.
 * @param {Record<string, any>} row
 */
export function computeAuditEntryHash(row) {
  const canonical = JSON.stringify([
    Number(row.seq || 0),
    String(row.id || ""),
    row.user_id ?? null,
    row.clinic_id ?? null,
    String(row.action || ""),
    String(row.method || ""),
    String(row.path || ""),
    row.status ?? null,
    String(row.ip || ""),
    String(row.user_agent || ""),
    String(row.meta_json || "{}"),
    String(row.created_at || ""),
    String(row.prev_hash || ""),
  ]);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Chave da cadeia: a clinica, ou '' para o que nao e de clinica (login, plataforma). */
const chaveDaCadeia = (clinicId) => (clinicId == null ? "" : String(clinicId));

const INSERIR = `
  INSERT INTO audit_log (id, user_id, clinic_id, action, method, path, status, ip, user_agent, meta_json, created_at, seq, prev_hash, entry_hash)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT DO NOTHING`;
const CABECA = "SELECT seq, entry_hash FROM audit_log WHERE COALESCE(clinic_id, '') = ? AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1";

/** Tentativas otimistas antes de cair na trava. */
const TENTATIVAS_SEM_TRAVA = 6;

/** Monta a linha seguinte a `cabeca` e tenta gravar; true se entrou (o numero estava livre). */
async function tentarGravar(h, entry, cabeca) {
  const seq = Number(cabeca?.seq || 0) + 1;
  const prevHash = cabeca?.entry_hash || AUDIT_GENESIS_HASH;
  const entryHash = computeAuditEntryHash({ ...entry, seq, prev_hash: prevHash });
  const r = await h.run(INSERIR, [
    entry.id,
    entry.user_id,
    entry.clinic_id,
    entry.action,
    entry.method,
    entry.path,
    entry.status,
    entry.ip,
    entry.user_agent,
    entry.meta_json,
    entry.created_at,
    seq,
    prevHash,
    entryHash,
  ]);
  return r.changes === 1;
}

/**
 * Grava a linha no fim da cadeia da clinica dela. Lanca se nao conseguir (quem chama decide).
 *
 * Otimista primeiro: le a cabeca e insere o numero seguinte; o indice unico (cadeia, seq) recusa
 * (ON CONFLICT DO NOTHING, sem erro: nao aborta uma tx de fora) se outra instancia chegou antes, e
 * tenta de novo com a cabeca nova. Cada tentativa sao dois comandos soltos, sem conexao parada
 * esperando trava (a auditoria roda em todo pedido de /api/admin e no login). Com muita disputa,
 * cai na tx com a trava consultiva `audit-seq:<clinica>` (D20). Como a linha anterior e unica por
 * numero e nao muda (gatilho de UPDATE), o `prev_hash` gravado e sempre o da linha anterior.
 * @param {import("./data/types.mjs").Db} db
 * @param {{id: string, user_id: string|null, clinic_id: string|null, action: string, method: string, path: string,
 *   status: number|null, ip: string, user_agent: string, meta_json: string, created_at: string}} entry
 */
export async function gravarNaCadeia(db, entry) {
  const cadeia = chaveDaCadeia(entry.clinic_id);
  for (let i = 0; i < TENTATIVAS_SEM_TRAVA; i++) {
    if (await tentarGravar(db, entry, await db.one(CABECA, [cadeia]))) return;
    // O id pode ter entrado (corrida com uma retentativa nossa): nada a fazer.
    if (await db.one("SELECT 1 AS ok FROM audit_log WHERE id = ?", [entry.id])) return;
  }
  // Sob a trava so os retardatarios disputam entre si; os otimistas ainda podem passar na frente,
  // entao continua tentando (cada volta e um numero que alguem de fato gravou).
  await db.tx(async (tx) => {
    await lockResource(tx, "audit-seq", cadeia);
    for (let i = 0; i < 100; i++) {
      if (await tentarGravar(tx, entry, await tx.one(CABECA, [cadeia]))) return;
      if (await tx.one("SELECT 1 AS ok FROM audit_log WHERE id = ?", [entry.id])) return;
    }
    throw new Error("audit_log: a cadeia nao parou de andar");
  });
}

const LOTE_VERIFICACAO = 2000;

/**
 * Revalida a cadeia de uma clinica (ou a '' com `clinicId` nulo): sequencia sem buraco, cada
 * `prev_hash` igual ao `entry_hash` anterior e cada `entry_hash` recalculado. Le em lotes (keyset
 * por seq), sem carregar a trilha inteira. Linhas sem `seq` (de antes da cadeia) so sao contadas.
 * @param {import("./data/types.mjs").Db} db
 * @param {{clinicId?: string|null}} [opts]
 */
export async function verifyAuditChain(db, { clinicId = null } = {}) {
  const cadeia = chaveDaCadeia(clinicId);
  let prevHash = AUDIT_GENESIS_HASH;
  let esperado = 1;
  let total = 0;
  /** @type {null | {seq: number|null, id: string, expectedSeq: number, reason: string}} */
  let brokenAt = null;
  let ultima = null;
  let depois = 0;
  for (;;) {
    const linhas = await db.all(
      `SELECT id, seq, user_id, clinic_id, action, method, path, status, ip, user_agent, meta_json, created_at, prev_hash, entry_hash
         FROM audit_log WHERE COALESCE(clinic_id, '') = ? AND seq IS NOT NULL AND seq > ? ORDER BY seq LIMIT ?`,
      [cadeia, depois, LOTE_VERIFICACAO],
    );
    for (const row of linhas) {
      total += 1;
      const seq = Number(row.seq);
      if (!brokenAt) {
        if (!row.entry_hash) brokenAt = { seq, id: row.id, expectedSeq: esperado, reason: "MISSING_HASH" };
        else if (seq !== esperado) brokenAt = { seq, id: row.id, expectedSeq: esperado, reason: "SEQ_GAP" };
        else if (row.prev_hash !== prevHash) brokenAt = { seq, id: row.id, expectedSeq: esperado, reason: "PREV_HASH_MISMATCH" };
        else if (computeAuditEntryHash(row) !== row.entry_hash) brokenAt = { seq, id: row.id, expectedSeq: esperado, reason: "ENTRY_HASH_MISMATCH" };
      }
      prevHash = row.entry_hash || "";
      esperado = seq + 1;
      ultima = row;
    }
    if (linhas.length < LOTE_VERIFICACAO) break;
    depois = Number(linhas[linhas.length - 1].seq);
  }
  const foraDaCadeia = Number(
    (await db.one("SELECT COUNT(*) AS n FROM audit_log WHERE COALESCE(clinic_id, '') = ? AND seq IS NULL", [cadeia]))?.n || 0,
  );
  const gatilho = await db.one(
    "SELECT 1 AS ok FROM pg_trigger WHERE tgname = 'trg_audit_log_no_update' AND tgrelid = 'audit_log'::regclass AND tgenabled <> 'D'",
  );
  return {
    valid: !brokenAt,
    totalEntries: total,
    clinicEntries: total,
    unchainedEntries: foraDaCadeia,
    headSeq: Number(ultima?.seq || 0),
    headHash: ultima?.entry_hash || AUDIT_GENESIS_HASH,
    genesisHash: AUDIT_GENESIS_HASH,
    immutableTriggersActive: Boolean(gatilho),
    brokenAt,
    verifiedAt: new Date().toISOString(),
  };
}
