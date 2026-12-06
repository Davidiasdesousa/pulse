// Funil de pacientes do CRM (etapas e promocao). Fica fora de routes-admin.mjs para o aceite de
// proposta pelo link publico (routes-public.mjs) usar a mesma regra do painel sem importacao
// circular (DUVIDAS Q31, resolvida na revisao M11).
import { safeJsonParse } from "./db.mjs";
import { forNoKeyUpdate } from "./data/locks.mjs";

export const PATIENT_STAGES = [
  { key: "lead_site", label: "Lead do Site", order: 0 },
  { key: "agendado", label: "Agendado", order: 1 },
  { key: "confirmado", label: "Confirmado (Pix)", order: 2 },
  { key: "avaliado", label: "Avaliado", order: 3 },
  { key: "em_tratamento", label: "Em Tratamento", order: 4 },
  { key: "retorno_vip", label: "Retorno VIP", order: 5 },
];

export const STAGE_KEYS = new Set(PATIENT_STAGES.map((s) => s.key));
export const STAGE_ORDER = Object.fromEntries(PATIENT_STAGES.map((s) => [s.key, s.order]));

export function appendStageHistory(currentJson, { from, stage, note = "", by = "admin" }) {
  const history = safeJsonParse(currentJson, []);
  const list = Array.isArray(history) ? [...history] : [];
  list.push({
    from: from || null,
    stage,
    at: new Date().toISOString(),
    note: String(note || "").slice(0, 240),
    by,
  });
  return JSON.stringify(list.slice(-50));
}

/**
 * Promove o paciente para `targetStage` se ela vem depois da etapa atual (nunca rebaixa; etapa
 * fora do funil conta como antes de todas). Devolve true se promoveu.
 * @param {import("./data/types.mjs").Db} db
 */
export async function promotePatientStage(db, patientId, targetStage, note, by = "sistema") {
  if (!patientId || !STAGE_KEYS.has(targetStage)) return false;
  // Leitura e escrita dependente na mesma transacao (D20).
  return await db.tx(async (tx) => {
    const row = await tx.one(`SELECT id, stage, stage_history_json FROM patients WHERE id = ? LIMIT 1${forNoKeyUpdate(tx)}`, [patientId]);
    if (!row) return false;
    const currentOrder = STAGE_ORDER[row.stage] ?? -1;
    const targetOrder = STAGE_ORDER[targetStage] ?? -1;
    if (targetOrder <= currentOrder) return false;

    const nowIso = new Date().toISOString();
    const nextHistory = appendStageHistory(row.stage_history_json, {
      from: row.stage,
      stage: targetStage,
      note,
      by,
    });
    await tx.run(
      "UPDATE patients SET stage = ?, stage_history_json = ?, updated_at = ? WHERE id = ?", [targetStage, nextHistory, nowIso, patientId]);
    return true;
  });
}
