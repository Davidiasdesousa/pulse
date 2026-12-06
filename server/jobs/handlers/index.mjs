// Registro dos handlers de cada fila (spec §4.3). Cada arquivo desta pasta exporta uma
// fábrica `(deps) => async (data, job) => ...`; lançar erro = falha (retentativa pela política).
import { QUEUES } from "../boss.mjs";
import { createAiReplyHandler } from "./ai-reply.mjs";
import { createEmailSendHandler } from "./email-send.mjs";
import { HOUSEKEEPING_KEY, createHousekeepingHandler } from "./housekeeping.mjs";
import { SUS_SYNC_KEY, createSusSyncHandler } from "./sus-sync.mjs";
import { SECRETS_REENCRYPT_KEY, createSecretsReencryptHandler } from "./secrets-reencrypt.mjs";
import { createStorageDelHandler } from "./storage-del.mjs";
import { createWaInboundHandler } from "./wa-inbound.mjs";
import { createWaSendHandler } from "./wa-send.mjs";
import { createWaInstanceDelHandler } from "./wa-instance-del.mjs";
import { createWebhookDeliverHandler } from "./webhook-deliver.mjs";
import { createTenantExportHandler } from "../../lgpd/exportacao.mjs";
import { createTenantPurgeHandler } from "../../lgpd/purge.mjs";

/** Fuso dos crons: o horário da clínica, não o do servidor (UTC no container). */
export const CRON_TZ = "America/Sao_Paulo";

/**
 * @param {import("../boss.mjs").Jobs} jobs
 * @param {{ db: import("../../data/types.mjs").Db, wa: any, ai: any, storage?: any, mailer?: any, log?: any, susDbPath?: string, datasusDir?: string }} deps
 */
export function registrarHandlers(jobs, deps) {
  jobs.handle(QUEUES.WEBHOOK_DELIVER, createWebhookDeliverHandler(deps));
  const aiReply = createAiReplyHandler(deps);
  jobs.handle(QUEUES.AI_REPLY, aiReply);
  // Revisao M11 (filas, I-2): SIGTERM com resposta da IA em andamento manda a conversa para a equipe.
  jobs.aoParar?.(aiReply.parar);
  jobs.handle(QUEUES.WA_INBOUND, createWaInboundHandler(deps));
  jobs.handle(QUEUES.WA_SEND, createWaSendHandler(deps));
  const susSync = createSusSyncHandler(deps);
  jobs.handle(QUEUES.SUS_SYNC, susSync);
  // SIGTERM: a thread da importação termina e o job volta para a fila (revisão do M3b, I2).
  jobs.aoParar?.(susSync.parar);
  jobs.handle(QUEUES.HOUSEKEEPING, createHousekeepingHandler(deps));
  if (deps.storage) jobs.handle(QUEUES.STORAGE_DEL, createStorageDelHandler(/** @type {any} */ (deps)));
  if (deps.mailer) jobs.handle(QUEUES.EMAIL_SEND, createEmailSendHandler(deps.mailer));
  jobs.handle(QUEUES.SECRETS_REENCRYPT, createSecretsReencryptHandler(deps));
  // Revisao M11 (filas, menor 5): instancia da Evolution que o purge nao conseguiu apagar.
  jobs.handle(QUEUES.WA_INSTANCE_DEL, createWaInstanceDelHandler(deps));
  // M10-T3: exportacao total da conta (pacote no storage + link por e-mail).
  if (deps.storage) jobs.handle(QUEUES.TENANT_EXPORT, createTenantExportHandler(/** @type {any} */ (deps)));
  // M10-T4: purge da conta cancelada (ensaio e real); adiar = enfileirar de novo com startAfter.
  if (deps.storage) jobs.handle(QUEUES.TENANT_PURGE, createTenantPurgeHandler({ ...deps, enfileirar: (f, d, o) => jobs.enqueue(f, d, o) }));
}

/**
 * Crons (pg-boss `schedule`, guardado no banco: um disparo por horário mesmo com vários
 * workers). Só agenda no processo que consome; na fila em memória fica só o registro.
 *
 * @param {import("../boss.mjs").Jobs} jobs
 * @param {{ log?: any }} [opts]
 */
export async function registrarCrons(jobs, { log = console } = {}) {
  const crons = [
    // Tabela SUS nova sai no começo do mês: dia 5, 04:00, baixa e indexa a mais recente.
    [QUEUES.SUS_SYNC, "0 4 5 * *", { source: "auto" }, { singletonKey: SUS_SYNC_KEY }],
    // Limpeza de hora em hora (minuto 30): sessões, rate_limits, presença e webhook_logs vencidos.
    // Era diária (M3-T8); de hora em hora a tabela rate_limits não acumula chaves de um dia
    // inteiro (revisão do M3b, menor 2). Só apaga o vencido, com índice: barato.
    [QUEUES.HOUSEKEEPING, "30 * * * *", {}, { singletonKey: HOUSEKEEPING_KEY }],
    // M10-T2: segredo de clinica ainda no formato antigo vira o da chave da clinica (04:45).
    // Idempotente e barato quando nao ha nada a recifrar.
    [QUEUES.SECRETS_REENCRYPT, "45 4 * * *", {}, { singletonKey: SECRETS_REENCRYPT_KEY }],
  ];
  for (const [name, cron, data, opts] of crons) {
    try {
      await jobs.schedule(name, cron, data, { tz: CRON_TZ, ...opts });
    } catch (err) {
      log.error?.(`[jobs] cron ${name} nao agendado: ${err?.message || err}`);
    }
  }
}
