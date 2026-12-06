/**
 * `ai.reply`: resposta da IA agendada pelo debounce (startAfter = debounceSec). O serviço de IA
 * confere wa_contacts.ai_ticket e descarta o job se chegou mensagem mais nova (ou um humano
 * respondeu) depois do agendamento.
 *
 * @param {{ ai: { processReplyJob: (data: any) => Promise<any> } }} deps
 */
export function createAiReplyHandler({ ai }) {
  return (data) => ai.processReplyJob(data);
}
