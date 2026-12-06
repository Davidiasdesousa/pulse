/**
 * `email.send` (integração das trilhas): entrega uma linha da `email_outbox` (M6-T2) pelo
 * driver do ambiente (SMTP). A concessão por linha (`sending_until`) impede duas entregas
 * simultâneas do mesmo id; falha lança e a fila tenta de novo (política em boss.mjs). O payload
 * e o resultado do job não levam o conteúdo do e-mail, só o id.
 *
 * @param {{ deliver: (id: string, opts?: { lancar?: boolean }) => Promise<{ enviado: boolean, motivo?: string }> }} mailer
 */
export function createEmailSendHandler(mailer) {
  return async ({ id }) => mailer.deliver(String(id || ""), { lancar: true });
}
