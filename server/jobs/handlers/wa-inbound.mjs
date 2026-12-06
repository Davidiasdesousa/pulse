/**
 * `wa.inbound`: mensagens recebidas pelo webhook do WhatsApp (Meta, gateways), já normalizadas
 * pela rota (spec §4.3, M3-T4). Grava na ordem, distribui para a equipe e chama a IA (que só
 * agenda `ai.reply`, inclusive as mensagens de regra), esperando os ganchos para o job só
 * terminar com tudo feito; nada de envio ao provedor dentro deste job. Um job por contato, no
 * grupo do contato (ordem por conversa). A repetição do mesmo waId é ignorada, então a
 * retentativa do job não duplica mensagem (e refaz os ganchos dela).
 *
 * @param {{ wa: { processInbound: (clinicId: string, messages: any[], opts?: object) => Promise<number> } }} deps
 */
export function createWaInboundHandler({ wa }) {
  return async ({ clinicId, messages }, job) => {
    // Na retentativa, mensagem ja gravada dispara os ganchos de novo (podem nao ter rodado).
    const refazerGanchos = Number(job?.retryCount) > 0;
    const gravadas = await wa.processInbound(clinicId, Array.isArray(messages) ? messages : [], { esperarGanchos: true, refazerGanchos });
    return { gravadas };
  };
}
