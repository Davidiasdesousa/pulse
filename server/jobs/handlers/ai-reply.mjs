import { direitosDoJob } from "../../billing/direitos-jobs.mjs";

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
 * @param {{ ai: { processReplyJob: (data: any) => Promise<any> }, db?: import("../../data/types.mjs").Db, log?: any }} deps
 */
export function createAiReplyHandler({ ai, db, log = console }) {
  return async (data) => {
    if (db) {
      const recursos = data?.kind === "rule" ? ["whatsapp"] : ["whatsapp", "ia"];
      const d = await direitosDoJob(db, data?.clinicId, recursos);
      if (!d.ok) {
        log.info?.(`[ia] ${data?.kind || "reply"} da clinica ${data?.clinicId} nao sai: ${d.motivo}`);
        return { descartado: true, motivo: d.motivo };
      }
    }
    return ai.processReplyJob(data);
  };
}
