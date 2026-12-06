/**
 * `wa.inbound`: mensagens recebidas pelo webhook do WhatsApp (Meta, gateways), já normalizadas
 * pela rota (spec §4.3, M3-T4). Grava na ordem, distribui para a equipe e chama a IA (que agenda
 * `ai.reply`), esperando os ganchos para o job só terminar com tudo feito. A repetição do mesmo
 * waId é ignorada, então a retentativa do job não duplica mensagem.
 *
 * @param {{ wa: { processInbound: (clinicId: string, messages: any[], opts?: object) => Promise<number> } }} deps
 */
export function createWaInboundHandler({ wa }) {
  return async ({ clinicId, messages }) => {
    const gravadas = await wa.processInbound(clinicId, Array.isArray(messages) ? messages : [], { esperarGanchos: true });
    return { gravadas };
  };
}
