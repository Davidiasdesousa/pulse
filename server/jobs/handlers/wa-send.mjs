/** Tentativas do `wa.send` (retryLimit da fila + 1). */
export const WA_SEND_TENTATIVAS = 3;

/**
 * `wa.send` (M5-T4): uma mensagem para o WhatsApp gerenciado (Evolution). O job sai com startAfter
 * na vez reservada da instância (1 mensagem/s) e no grupo da instância (um envio por vez entre os
 * workers). Instância fechada falha na hora (reconectando: volta para a fila); prazo estourado deixa a mensagem "incerta" sem
 * retentar (revisão do M5a, I-3). Outra falha lança e a fila tenta de novo (3 tentativas); a última marca a
 * mensagem como não enviada, com o motivo, na conversa.
 *
 * Ordem na retentativa (revisão do M5a, menor 6, decisão documentada): a retentativa NÃO reserva
 * a vez de novo. Ela volta à fila depois do retryDelay (5 s, 10 s) e, como o grupo da instância só
 * garante um envio por vez, as mensagens seguintes que já tinham vez podem sair antes dela. Na
 * conversa do Pulso a ordem continua a de criação; no celular do paciente a mensagem que falhou
 * pode chegar depois das seguintes. Aceito: falha de envio é rara (instância fora do ar já falha
 * na hora, I-3) e reservar de novo exigiria reordenar os jobs que já estão na fila.
 *
 * @param {{ wa: { processarEnvio: (clinicId: string, messageId: string, opts?: object) => Promise<any> } }} deps
 */
export function createWaSendHandler({ wa }) {
  return async ({ clinicId, messageId, typing = false }, job) => {
    const tentativa = (Number(job?.retryCount) || 0) + 1;
    return await wa.processarEnvio(clinicId, messageId, { ultima: tentativa >= WA_SEND_TENTATIVAS, typing });
  };
}
