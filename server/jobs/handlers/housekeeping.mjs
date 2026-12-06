import { VIEWER_TTL_MS } from "../../atendimento.mjs";
import { apagarPacotesVencidos } from "../../lgpd/exportacao.mjs";
import { escalarRespostasInterrompidas } from "./ai-reply.mjs";
import { BATIMENTO_APAGAR_MS } from "../batimento.mjs";

/** Uma limpeza por vez (fila `exclusive` + esta chave). */
export const HOUSEKEEPING_KEY = "housekeeping";
/** Histórico de entregas de webhook guardado por 90 dias (corpo do evento tem dado pessoal). */
export const WEBHOOK_LOGS_DIAS = 90;
/** Mensagem `queued` (WhatsApp gerenciado) sem job `wa.send` vivo há mais que isto: presa. */
export const ENVIO_PRESO_MS = 10 * 60_000;
export const MOTIVO_ENVIO_PRESO = "Não enviada (ficou parada na fila). Tente de novo.";

/**
 * `housekeeping`: limpeza de hora em hora (spec §4.3, M3-T8; cron no minuto 30, America/Sao_Paulo). Apaga só o
 * que venceu: sessões expiradas, contadores de `rate_limits` com a janela fechada, presença
 * (`conversation_viewers`) com mais de 60 s e `webhook_logs` com mais de 90 dias. Revisão do M5a
 * (menor 1): mensagem do gerenciado em `queued` há mais de 10 min e sem job `wa.send` vivo (o
 * enfileiramento se perdeu) vira "não enviada", e o atendente reenvia. M10y: e-mail `pending`
 * órfão na outbox volta para a fila. M11a: pacote de exportação vencido (link de 72 h + 24 h)
 * sai do storage e a linha vira `expired`. Revisao M11 (I-2): `ai.reply` que falhou por parada
 * do worker ou expiracao nas ultimas 24 h manda a conversa para a equipe. Devolve quantas linhas
 * mudaram em cada tabela (fica no job).
 *
 * @param {{ db: import("../../data/types.mjs").Db, log?: any }} deps
 * @param {{ agora?: () => number }} [opts]
 */
export function createHousekeepingHandler({ db, wa = null, mailer = null, storage = null, log = console }, { agora = Date.now } = {}) {
  return async () => {
    const t = agora();
    const apagadas = {
      sessions: (await db.run("DELETE FROM sessions WHERE expires_at <= ?", [new Date(t).toISOString()])).changes,
      rate_limits: (await db.run("DELETE FROM rate_limits WHERE expires_at <= ?", [t])).changes,
      conversation_viewers: (await db.run("DELETE FROM conversation_viewers WHERE seen_at < ?", [t - VIEWER_TTL_MS])).changes,
      webhook_logs: (await db.run("DELETE FROM webhook_logs WHERE created_at < ?", [new Date(t - WEBHOOK_LOGS_DIAS * 86_400_000).toISOString()])).changes,
      // Revisao M11 (filas, menor 6): batimento de processo que ja saiu (mais de 1 dia).
      worker_heartbeats: (await db.run("DELETE FROM worker_heartbeats WHERE seen_at < ?", [new Date(t - BATIMENTO_APAGAR_MS).toISOString()])).changes,
      envios_presos: (
        await db.run(
          `UPDATE wa_messages m SET status = 'failed', error = ? WHERE m.status = 'queued' AND m.created_at < ?
             AND NOT EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = 'wa.send' AND j.singleton_key = 'wa-send:' || m.id AND j.state IN ('created', 'retry', 'active'))`,
          [MOTIVO_ENVIO_PRESO, new Date(t - ENVIO_PRESO_MS).toISOString()],
        )
      ).changes,
    };
    // Revisao M11 (filas, I-2): resposta da IA cortada por deploy ou worker morto.
    apagadas.ia_interrompida = await escalarRespostasInterrompidas(db);
    // Revisao da M5b (I-1): connect do WhatsApp gerenciado interrompido (processo caiu no meio).
    if (wa?.limparConnectsInterrompidos) apagadas.connects_interrompidos = await wa.limparConnectsInterrompidos();
    // M10y (pendencia da integracao): e-mail `pending` orfao (o processo caiu entre o INSERT e o
    // enqueue) volta para a fila `email.send`.
    if (mailer?.reenfileirarPendentes) apagadas.emails_reenfileirados = await mailer.reenfileirarPendentes({ agora: t });
    // M11a: pacote de exportacao vencido (link de 72 h + 24 h de margem) sai do storage.
    if (storage) apagadas.exportacoes_vencidas = (await apagarPacotesVencidos(db, storage, { agora: t, log })).apagados;
    log.log?.(`[housekeeping] ${Object.entries(apagadas).map(([k, n]) => `${k}=${n}`).join(" ")}`);
    return apagadas;
  };
}
