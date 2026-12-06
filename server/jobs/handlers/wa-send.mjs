import { direitosDoJob } from "../../billing/direitos-jobs.mjs";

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
 * Direitos da conta (M10y, pendência da integração): antes de falar com a Evolution confere o
 * recurso `whatsapp` e o somente leitura da conta (fail-closed, como o `ai.reply`). Negado: a
 * mensagem ainda na fila vira "não enviada" com o motivo na conversa, sem retentar (erro ao ler
 * os direitos retenta; a última tentativa marca). O envio humano
 * já é barrado na rota (423); aqui caem as mensagens automáticas e as que estavam na fila quando a
 * conta mudou de estado.
 *
 * @param {{ wa: { processarEnvio: (clinicId: string, messageId: string, opts?: object) => Promise<any> }, db?: import("../../data/types.mjs").Db, log?: any }} deps
 */
export function createWaSendHandler({ wa, db, log = console }) {
  return async ({ clinicId, messageId, typing = false }, job) => {
    const tentativa = (Number(job?.retryCount) || 0) + 1;
    if (db) {
      const d = await direitosDoJob(db, clinicId, ["whatsapp"]);
      // Erro ao ler os direitos (banco instável): não envia; a fila tenta de novo e só a última
      // tentativa marca a mensagem como não enviada.
      if (!d.ok && d.motivo === "direitos_indisponiveis" && tentativa < WA_SEND_TENTATIVAS) {
        throw Object.assign(new Error("direitos da conta indisponiveis; a fila tenta de novo"), { code: "ENTITLEMENTS_UNAVAILABLE" });
      }
      if (!d.ok) {
        log.info?.(`[whatsapp] envio ${messageId} da clinica ${clinicId} nao sai: ${d.motivo}`);
        await db.run("UPDATE wa_messages SET status = 'failed', error = ? WHERE id = ? AND clinic_id = ? AND status = 'queued'", [
          motivoDoEnvio(d.motivo),
          String(messageId || ""),
          String(clinicId || ""),
        ]);
        return { falhou: true, motivo: d.motivo };
      }
    }
    return await wa.processarEnvio(clinicId, messageId, { ultima: tentativa >= WA_SEND_TENTATIVAS, typing });
  };
}

/** Texto do motivo na conversa (a tela mostra `error`). */
export function motivoDoEnvio(motivo) {
  const m = String(motivo || "");
  if (m.startsWith("somente_leitura")) return "Não enviada: a conta está em modo somente leitura.";
  if (m.startsWith("fora_do_plano")) return "Não enviada: o WhatsApp não faz parte do plano da conta.";
  return "Não enviada: não foi possível conferir o plano da conta agora. Tente de novo.";
}
