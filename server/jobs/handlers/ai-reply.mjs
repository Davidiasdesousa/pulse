import { direitosDoJob } from "../../billing/direitos-jobs.mjs";
import { QUEUES } from "../boss.mjs";

/** Motivo que a conversa mostra quando a resposta da IA foi cortada no meio (revisao M11, I-2). */
export const MOTIVO_IA_INTERROMPIDA = "Resposta da IA interrompida (o servidor reiniciou). Confira a conversa e responda o paciente.";
/** Janela da varredura dos `ai.reply` interrompidos (o job falho some em 1 dia, `deleteAfterSeconds`). */
export const IA_INTERROMPIDA_HORAS = 24;

/**
 * Manda para a equipe a conversa de um `ai.reply` que nao chegou ao fim. So quando ainda faz
 * sentido: resposta (`reply`) com o mesmo ticket (mensagem mais nova ou humano trocam o ticket e
 * outro job cuida) e sem saida na conversa depois de `desde` (alguem ja respondeu).
 * @param {import("../../data/types.mjs").Db} db
 * @param {any} data payload do job ({ kind?, clinicId, contactId, ticket? })
 * @param {string} desde ISO: criacao (ou inicio) do job
 * @returns {Promise<boolean>} se marcou
 */
async function escalarInterrompido(db, data, desde) {
  const contactId = String(data?.contactId || "");
  const clinicId = String(data?.clinicId || "");
  if (!contactId || !clinicId) return false;
  const regra = data?.kind === "rule";
  const r = await db.run(
    `UPDATE wa_contacts c SET needs_human = 1, ai_error = ?
      WHERE c.id = ? AND c.clinic_id = ? AND (?::boolean OR c.ai_ticket = ?)
        AND NOT EXISTS (SELECT 1 FROM wa_messages m WHERE m.contact_id = c.id AND m.direction = 'out' AND m.created_at > ?)`,
    [MOTIVO_IA_INTERROMPIDA, contactId, clinicId, regra, regra ? 0 : Number(data?.ticket) || 0, desde],
  );
  return r.changes > 0;
}

/**
 * Housekeeping (revisao M11, I-2): `ai.reply` que terminou `failed` por parada do worker
 * (`failWip`: "pg-boss shut down while active") ou por expiracao (`job timed out`, heartbeat) nas
 * ultimas 24 h. A IA nao respondeu e o handler nao chegou a escalar: a conversa vai para a equipe.
 * Cada job e marcado no proprio `output` (`pulsoEscalado`) na mesma tx, entao conta uma vez so.
 * @param {import("../../data/types.mjs").Db} db
 * @param {{ horas?: number }} [opts]
 * @returns {Promise<number>} conversas marcadas
 */
export async function escalarRespostasInterrompidas(db, { horas = IA_INTERROMPIDA_HORAS } = {}) {
  return db.tx(async (tx) => {
    const jobs = await tx.all(
      `UPDATE pgboss.job SET output = COALESCE(output, '{}'::jsonb) || '{"pulsoEscalado": true}'::jsonb
        WHERE name = ? AND state = 'failed' AND completed_on > now() - (? * interval '1 hour')
          AND (output IS NULL OR output->'pulsoEscalado' IS NULL)
          AND (output->>'value' LIKE 'pg-boss shut down%' OR output->>'message' LIKE 'pg-boss shut down%'
               OR output->'value'->>'message' IN ('job timed out', 'job heartbeat timeout'))
        RETURNING data, created_on`,
      [QUEUES.AI_REPLY, horas],
    );
    let marcadas = 0;
    for (const j of jobs) if (await escalarInterrompido(tx, j.data, new Date(j.created_on).toISOString())) marcadas += 1;
    return marcadas;
  });
}

/**
 * `ai.reply`: resposta da IA agendada pelo debounce (startAfter = debounceSec). O serviço de IA
 * confere wa_contacts.ai_ticket e descarta o job se chegou mensagem mais nova (ou um humano
 * respondeu) depois do agendamento.
 *
 * Integração das trilhas (M7-T2 no worker): antes de responder, confere os direitos da conta da
 * clínica. Resposta da IA exige os recursos `whatsapp` e `ia`; mensagem de regra (boas-vindas,
 * palavra-chave, fora do horário), `whatsapp`. Conta em somente leitura não manda nada
 * automático. Negado (ou erro ao ler os direitos): o job termina sem enviar, com o motivo.
 *
 * Revisao M11 (I-2): `parar()` (ligado ao `aoParar` da fila, antes do `boss.stop`) manda para a
 * equipe as conversas com resposta em andamento neste processo. Melhor esforço: a resposta que
 * ainda terminar nos 8 s de graça deixa a conversa marcada à toa (a equipe confere e segue).
 *
 * @param {{ ai: { processReplyJob: (data: any) => Promise<any> }, db?: import("../../data/types.mjs").Db, log?: any }} deps
 */
export function createAiReplyHandler({ ai, db, log = console }) {
  /** @type {Set<{ data: any, desde: string }>} */
  const emAndamento = new Set();
  /** @param {any} data */
  const handler = async (data) => {
    const item = { data, desde: new Date().toISOString() };
    emAndamento.add(item);
    try {
      if (db) {
        const recursos = data?.kind === "rule" ? ["whatsapp"] : ["whatsapp", "ia"];
        const d = await direitosDoJob(db, data?.clinicId, recursos);
        if (!d.ok) {
          log.info?.(`[ia] ${data?.kind || "reply"} da clinica ${data?.clinicId} nao sai: ${d.motivo}`);
          return { descartado: true, motivo: d.motivo };
        }
      }
      return await ai.processReplyJob(data);
    } finally {
      emAndamento.delete(item);
    }
  };
  handler.parar = async () => {
    if (!db) return;
    for (const { data, desde } of [...emAndamento]) {
      try {
        if (await escalarInterrompido(db, data, desde)) log.log?.(`[ia] resposta interrompida pela parada: conversa ${data?.contactId} foi para a equipe`);
      } catch (err) {
        log.error?.(`[ia] nao marcou a conversa interrompida ${data?.contactId}: ${err?.message || err}`);
      }
    }
  };
  return handler;
}
