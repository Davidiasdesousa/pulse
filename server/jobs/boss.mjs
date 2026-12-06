// Fila de jobs (spec D7, §4.3): pg-boss 12 no próprio Postgres. Durável, sobrevive a restart e
// faz retentativa. A API só enfileira (`consume: false`); o worker consome. No papel `all` (dev e
// testes) o mesmo processo faz as duas coisas. (O driver `memory`, que servia ao SQLite, saiu na
// integração com a M2-T7.)
//
// Interface (`Jobs`):
//   enqueue(name, data, opts?) -> Promise<string>   id do job
//   handle(name, fn)                                  fn(data, job) -> Promise<any>; lançar = falha
//   drain({ queues?, timeoutMs? })                    espera as filas esvaziarem (testes)
//   getJob(name, id) -> Promise<JobInfo|null>         estado do job (rotas de acompanhamento)
//   schedule(name, cron, data?, opts?)                cron (só no processo que consome)
//   ready()                                           lança se a fila não está de pé (/api/ready)
//   stop()                                            encerra (espera os jobs em andamento)
//   aoParar(fn)                                       fn roda no começo do stop() (ex.: interromper
//                                                     a thread do sus.sync para o job voltar à fila)
import { PgBoss } from "pg-boss";

export const QUEUES = Object.freeze({
  WEBHOOK_DELIVER: "webhook.deliver",
  AI_REPLY: "ai.reply",
  WA_INBOUND: "wa.inbound",
  SUS_SYNC: "sus.sync",
  HOUSEKEEPING: "housekeeping",
  // Revisão do M4 (M1): objeto do storage a apagar (del que falhou depois do commit, ou guarda
  // de upload que só apaga se nada no banco aponta para a chave).
  STORAGE_DEL: "storage.del",
  // M5-T4: envio pelo WhatsApp gerenciado (Evolution), 1 mensagem/s por instância.
  WA_SEND: "wa.send",
  // Integração das trilhas: e-mail transacional da outbox (M6-T2) pelo worker, com retentativa.
  EMAIL_SEND: "email.send",
  // M7-T7 (trilha B): cron diário da cobrança (avisos, somente leitura, reconciliação, purge).
  BILLING_DAILY: "billing.daily",
  // M7-T7/M10-T3/T4: exportação total (pedido do dono, do superadmin e do offboarding) e purge da
  // conta cancelada (ensaio com dryRun e o real). Handlers em server/lgpd/.
  TENANT_EXPORT: "tenant.export",
  TENANT_PURGE: "tenant.purge",
  // M8-T3 (trilha B): regrava o YAML do Traefik com os domínios próprios ativos.
  DOMAINS_SYNC: "domains.sync",
  // M10-T2: segredos de clinica do formato antigo (chave mestra) para a chave da clinica (HKDF).
  SECRETS_REENCRYPT: "secrets.reencrypt",
  // Revisao M11 (filas, menor 5): instancia da Evolution que nao saiu no purge da conta.
  WA_INSTANCE_DEL: "wa.instance.del",
});

/**
 * Filas de falhas definitivas (dead letter, spec D19): o job que esgota as tentativas é copiado
 * para cá. Ninguém consome; o /system do superadmin (M6) lê. Ficam fora do `drain`.
 */
export const DEAD_LETTER = Object.freeze({
  [QUEUES.WEBHOOK_DELIVER]: "webhook.deliver.dead",
  [QUEUES.WA_INBOUND]: "wa.inbound.dead",
});

const NOMES = new Set(Object.values(QUEUES));
const MORTAS = new Set(Object.values(DEAD_LETTER));
/**
 * Fora do `drain` sem lista explícita: `storage.del` tem a guarda de cada upload agendada para
 * daqui a 15 min (o drain esperaria por ela). Quem quer esperar pede a fila pelo nome.
 */
const FORA_DO_DRAIN = new Set([QUEUES.STORAGE_DEL, QUEUES.TENANT_EXPORT, QUEUES.TENANT_PURGE]);

/**
 * Política por fila (spec §4.3). retryLimit conta as novas tentativas: 4 = 5 tentativas.
 * Payloads têm dado pessoal (mensagens, eventos da clínica): o job concluído some em 1 dia.
 */
export const QUEUE_OPTIONS = Object.freeze({
  [QUEUES.WEBHOOK_DELIVER]: { retryLimit: 4, retryDelay: 10, retryBackoff: true, retryDelayMax: 600, expireInSeconds: 60, deleteAfterSeconds: 86_400, deadLetter: DEAD_LETTER[QUEUES.WEBHOOK_DELIVER] },
  // Sem retentativa: a resposta pode ter saído antes da falha (reenviar duplicaria).
  [QUEUES.AI_REPLY]: { retryLimit: 0, expireInSeconds: 300, deleteAfterSeconds: 86_400 },
  // handleInbound é idempotente pelo waId; só falha de banco chega aqui. Mensagem de paciente
  // não pode sumir: 9 novas tentativas (2 s, 4 s ... até 5 min) e depois a fila de falhas.
  [QUEUES.WA_INBOUND]: { retryLimit: 9, retryDelay: 2, retryBackoff: true, retryDelayMax: 300, expireInSeconds: 300, deleteAfterSeconds: 86_400, deadLetter: DEAD_LETTER[QUEUES.WA_INBOUND] },
  // Importar um pacote BDSIA leva minutos. Sem retentativa: quem pediu vê a falha e pede de novo.
  // O resultado fica 7 dias para a tela de acompanhamento (não tem dado pessoal).
  // 1 retentativa: só para o job interrompido pelo SIGTERM do worker (a falha da sincronização
  // termina o job com { falhou } e não retenta).
  // Heartbeat (revisão do M4, M6): o worker vivo renova a cada 30 s; worker que morreu deixa de
  // renovar e o job falha em 60 s (vai para a retentativa) em vez de segurar a fila exclusiva
  // por até 1 h. O expireInSeconds fica como teto da importação.
  [QUEUES.SUS_SYNC]: { retryLimit: 1, retryDelay: 60, expireInSeconds: 3600, heartbeatSeconds: 60, deleteAfterSeconds: 7 * 86_400 },
  // Limpeza de hora em hora: se falhar, a próxima apaga o mesmo e mais.
  [QUEUES.HOUSEKEEPING]: { retryLimit: 1, retryDelay: 300, expireInSeconds: 900, deleteAfterSeconds: 7 * 86_400 },
  // Storage fora do ar: tenta por umas horas (30 s, 1 min ... até 1 h). Payload é só a chave.
  // 3 tentativas (5 s, 10 s); a última falha marca a mensagem "não enviada" (sem fila de falhas:
  // prazo estourado não retenta: a mensagem fica "incerta" (revisão do M5a, I-3);
  // a conversa mostra o motivo e o atendente reenvia).
  [QUEUES.WA_SEND]: { retryLimit: 2, retryDelay: 5, retryBackoff: true, retryDelayMax: 60, expireInSeconds: 120, deleteAfterSeconds: 86_400 },
  [QUEUES.STORAGE_DEL]: { retryLimit: 8, retryDelay: 30, retryBackoff: true, retryDelayMax: 3600, expireInSeconds: 120, deleteAfterSeconds: 7 * 86_400 },
  // SMTP fora do ar: 6 tentativas (30 s, 1 min ... até 30 min). O payload é só o id da outbox; a
  // linha fica 'failed' com o erro entre as tentativas e depois da última (o /system mostra).
  [QUEUES.EMAIL_SEND]: { retryLimit: 5, retryDelay: 30, retryBackoff: true, retryDelayMax: 1800, expireInSeconds: 180, deleteAfterSeconds: 86_400 },
  // Cron diário: uma retentativa 10 min depois (cada etapa já é idempotente pelo ledger em
  // billing_events). O resultado (contagens) fica 7 dias para o /system.
  [QUEUES.BILLING_DAILY]: { retryLimit: 1, retryDelay: 600, expireInSeconds: 1800, deleteAfterSeconds: 7 * 86_400 },
  // Retenção de 180 dias (acima dos 14 do padrão do pg-boss): o purge real sai com startAfter de
  // dias depois do aviso (M10-T4). Pacote pronto não é refeito na retentativa.
  // Revisao M10y (I-3): 2 h cobrem um pacote no teto (PULSO_EXPORT_MAX_BYTES, 1 GiB) e e a mesma
  // janela em que um pedido pendente segura o purge (EXPORTACAO_EM_CURSO_MS).
  [QUEUES.TENANT_EXPORT]: { retryLimit: 3, retryDelay: 300, retryBackoff: true, retryDelayMax: 3600, expireInSeconds: 7200, retentionSeconds: 180 * 86_400, deleteAfterSeconds: 30 * 86_400 },
  [QUEUES.TENANT_PURGE]: { retryLimit: 3, retryDelay: 300, retryBackoff: true, retryDelayMax: 3600, expireInSeconds: 3600, retentionSeconds: 180 * 86_400, deleteAfterSeconds: 30 * 86_400 },
  // Regravar o YAML é idempotente: 2 retentativas e o cron de 10 min cobre o resto.
  [QUEUES.DOMAINS_SYNC]: { retryLimit: 2, retryDelay: 30, expireInSeconds: 120, deleteAfterSeconds: 86_400 },
  // Idempotente (so mexe no que ainda esta no formato antigo): 2 retentativas; o cron diario cobre o resto.
  [QUEUES.SECRETS_REENCRYPT]: { retryLimit: 2, retryDelay: 300, expireInSeconds: 1800, deleteAfterSeconds: 7 * 86_400 },
  // Evolution fora: 9 tentativas (1 min, 2 min ... ate 1 h, ~6 h no total). Payload e so o nome.
  [QUEUES.WA_INSTANCE_DEL]: { retryLimit: 8, retryDelay: 60, retryBackoff: true, retryDelayMax: 3600, expireInSeconds: 120, deleteAfterSeconds: 7 * 86_400 },
});

/**
 * Opções da fila (não do job): `exclusive` deixa um só job `sus.sync` na fila ou rodando; o
 * segundo pedido recebe o id do primeiro (ver `enqueue` com singletonKey).
 */
const QUEUE_POLICY = Object.freeze({
  [QUEUES.SUS_SYNC]: "exclusive",
  [QUEUES.HOUSEKEEPING]: "exclusive",
  // Um cron de cobrança por vez (na fila ou rodando).
  [QUEUES.BILLING_DAILY]: "exclusive",
  // Um sync rodando e no máximo um esperando (por chave): mudanças durante o sync não se perdem
  // e dois workers nunca gravam o YAML ao mesmo tempo.
  [QUEUES.DOMAINS_SYNC]: "stately",
  // Uma recifragem por vez (na fila ou rodando).
  [QUEUES.SECRETS_REENCRYPT]: "exclusive",
  // Revisao M10y (I-3): por conta (singletonKey `tenant.export:<conta>`), uma exportacao rodando e
  // no maximo uma esperando; o job pega todos os pedidos pendentes da conta. A politica so vale em
  // fila nova (o pg-boss nao troca a politica de fila existente).
  [QUEUES.TENANT_EXPORT]: "stately",
  // Um job por instancia (singletonKey `wa-instance-del:<nome>`) na fila ou rodando.
  [QUEUES.WA_INSTANCE_DEL]: "exclusive",
});

/** Falhas definitivas guardadas por 14 dias (têm dado pessoal: payload da mensagem/evento). */
const OPCOES_MORTAS = Object.freeze({ retentionSeconds: 14 * 86_400, deleteAfterSeconds: 86_400 });

/**
 * Jobs em paralelo por fila em cada worker. IA e webhooks esperam rede (LLM, receptor). A ordem
 * de `wa.inbound` é por contato: cada job leva `group: { id }` (clínica + telefone) e só um job
 * por grupo roda por vez, entre todos os workers (`groupConcurrency`, controlado no banco).
 */
export const QUEUE_CONCURRENCY = Object.freeze({
  [QUEUES.WEBHOOK_DELIVER]: 4,
  [QUEUES.AI_REPLY]: 4,
  [QUEUES.WA_INBOUND]: 4,
  [QUEUES.SUS_SYNC]: 1,
  [QUEUES.HOUSEKEEPING]: 1,
  [QUEUES.STORAGE_DEL]: 2,
  // Revisao M11 (filas, menor 3): padrao 8, ou PULSO_WA_SEND_CONCURRENCY (ver concorrenciaDaFila).
  // Cada envio segura o slot pela digitacao que a Evolution espera (ate 4 s); o grupo por
  // instancia continua garantindo 1 envio por vez por clinica.
  [QUEUES.WA_SEND]: 8,
  [QUEUES.EMAIL_SEND]: 4,
  [QUEUES.BILLING_DAILY]: 1,
  [QUEUES.DOMAINS_SYNC]: 1,
  [QUEUES.SECRETS_REENCRYPT]: 1,
  // Revisao M11 (filas, menor 7): duas exportacoes por worker (ou PULSO_EXPORT_CONCURRENCY), para
  // um pacote de 2 h nao segurar as das outras contas. O pacote passa pela memoria do worker (ate
  // PULSO_EXPORT_MAX_BYTES cada). O purge segue um por vez.
  [QUEUES.TENANT_EXPORT]: 2,
});

/** Fila -> variavel de ambiente que troca a concorrencia por worker (inteiro de 1 a 64). */
const CONCORRENCIA_ENV = Object.freeze({
  [QUEUES.WA_SEND]: "PULSO_WA_SEND_CONCURRENCY",
  [QUEUES.TENANT_EXPORT]: "PULSO_EXPORT_CONCURRENCY",
});

/**
 * Jobs em paralelo da fila neste worker: o padrao de QUEUE_CONCURRENCY (1 se nao tiver) ou a
 * variavel de ambiente da fila, se valida.
 * @param {string} name
 * @param {Record<string, string|undefined>} [env]
 */
export function concorrenciaDaFila(name, env = process.env) {
  const padrao = QUEUE_CONCURRENCY[name] || 1;
  const nome = CONCORRENCIA_ENV[name];
  const bruto = nome ? String(env[nome] ?? "").trim() : "";
  if (!bruto) return padrao;
  const n = Number(bruto);
  return Number.isInteger(n) && n >= 1 && n <= 64 ? n : padrao;
}

/**
 * Filas em que um job por grupo (`opts.group.id`) roda por vez, na ordem de envio. `ai.reply`
 * por contato: a mensagem de regra (boas-vindas) sai antes da resposta da IA da mesma conversa.
 */
export const QUEUE_GROUP_CONCURRENCY = Object.freeze({
  [QUEUES.WA_INBOUND]: 1,
  [QUEUES.AI_REPLY]: 1,
  // Um envio por instância por vez, entre todos os workers (o intervalo conta a partir dele).
  [QUEUES.WA_SEND]: 1,
});

/** Campos de política que valem por job (o resto é opção de envio). */
const CAMPOS_POLITICA = ["retryLimit", "retryDelay", "retryBackoff", "retryDelayMax", "expireInSeconds", "heartbeatSeconds", "deleteAfterSeconds", "deadLetter"];

function conferirFila(name) {
  if (!NOMES.has(name)) throw new Error(`fila desconhecida: ${name}`);
}

/** startAfter (segundos, Date ou ISO) -> ms a partir de agora. */
function atrasoMs(startAfter) {
  if (startAfter == null) return 0;
  if (typeof startAfter === "number") return Math.max(0, startAfter * 1000);
  const t = startAfter instanceof Date ? startAfter.getTime() : Date.parse(String(startAfter));
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : 0;
}

const espera = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * pg-boss iniciado e com as filas criadas (createQueue é obrigatório no pg-boss 10+ e
 * idempotente). `supervise`/`schedule` só no processo que consome (o worker).
 *
 * @param {string} databaseUrl
 * @param {{ max?: number, supervise?: boolean, log?: any }} [opts]
 * @returns {Promise<PgBoss>}
 */
export async function createBoss(databaseUrl, { max = 4, supervise = true, log = console } = {}) {
  const boss = new PgBoss({
    connectionString: databaseUrl,
    max,
    application_name: "pulso-jobs",
    supervise,
    schedule: supervise,
    // Um processo com a API não precisa aparecer no registro de instâncias.
    registerInstance: supervise,
  });
  boss.on("error", (err) => log.error?.(`[jobs] ${err?.message || err}`));
  await boss.start();
  // A fila de falhas precisa existir antes da fila que aponta para ela.
  for (const name of MORTAS) await boss.createQueue(name, OPCOES_MORTAS);
  for (const [name, opts] of Object.entries(QUEUE_OPTIONS)) {
    await boss.createQueue(name, QUEUE_POLICY[name] ? { ...opts, policy: QUEUE_POLICY[name] } : opts);
  }
  return boss;
}

/**
 * @typedef {Object} Jobs
 * @property {'pgboss'} driver
 * @property {(name: string, data: object, opts?: object) => Promise<string>} enqueue
 * @property {(name: string, fn: (data: any, job: any) => Promise<any>) => void} handle
 * @property {(opts?: { queues?: string[], timeoutMs?: number }) => Promise<void>} drain
 * @property {(name: string, id: string) => Promise<JobInfo|null>} getJob
 * @property {(name: string, cron: string, data?: object, opts?: { tz?: string }) => Promise<void>} schedule
 * @property {() => Promise<void>} ready
 * @property {() => Promise<void>} stop
 * @property {(fn: () => any) => void} aoParar
 */

/**
 * @typedef {Object} JobInfo
 * @property {string} id
 * @property {'created'|'retry'|'active'|'completed'|'failed'|'cancelled'} state
 * @property {any} output   resultado do handler (completed) ou o erro (failed)
 * @property {string|null} createdOn
 * @property {string|null} startedOn
 * @property {string|null} completedOn
 */

const isoOuNull = (d) => (d ? new Date(d).toISOString() : null);

/**
 * Fila do app (pg-boss no banco de `databaseUrl`).
 *
 * @param {{
 *   databaseUrl: string,
 *   consume?: boolean,
 *   overrides?: Record<string, object>,
 *   pollingIntervalSeconds?: number,
 *   max?: number,
 *   log?: any,
 * }} [opts]
 * @returns {Promise<Jobs>}
 */
export async function createJobs({ databaseUrl, consume = true, overrides = {}, pollingIntervalSeconds = 2, max, log = console }) {
  if (!databaseUrl) throw new Error("createJobs: databaseUrl obrigatoria (a fila mora no Postgres)");
  const politica = (name, opts = {}) => ({ ...QUEUE_OPTIONS[name], ...(overrides[name] || {}), ...opts });
  return createPgJobs({ databaseUrl, consume, politica, pollingIntervalSeconds, max, log });
}

async function createPgJobs({ databaseUrl, consume, politica, pollingIntervalSeconds, max, log }) {
  /** @type {Array<() => any>} */
  const paradas = [];
  const boss = await createBoss(databaseUrl, { max: max ?? (consume ? 4 : 2), supervise: consume, log });
  /** name -> workerId (só no processo que consome) */
  const workers = new Map();
  const registros = [];
  let parado = false;
  /** @type {Promise<void>|null} */
  let parando = null;

  const acordar = (name) => {
    const id = workers.get(name);
    if (id && !parado) boss.notifyWorker(id);
  };

  async function pendentes(queues) {
    const r = await boss.getDb().executeSql(
      "SELECT count(*)::int AS n FROM pgboss.job WHERE name = ANY($1) AND state IN ('created', 'retry', 'active')",
      [queues],
    );
    return r.rows[0]?.n || 0;
  }

  return {
    driver: /** @type {'pgboss'} */ ("pgboss"),
    boss,
    async enqueue(name, data, opts = {}) {
      conferirFila(name);
      const pol = politica(name, opts);
      /** @type {Record<string, any>} */
      const envio = {};
      for (const k of CAMPOS_POLITICA) if (pol[k] !== undefined) envio[k] = pol[k];
      // O pg-boss recusa teto de atraso sem backoff (ex.: override de teste com atraso fixo).
      if (!envio.retryBackoff) delete envio.retryDelayMax;
      for (const k of ["startAfter", "singletonKey", "singletonSeconds", "priority", "id", "group"]) if (opts[k] !== undefined) envio[k] = opts[k];
      let id = await boss.send(name, data, envio);
      // Fila `exclusive`: já há um job com a chave na fila ou rodando; devolve o id dele. Se o
      // que recusou o envio já acabou entre o send e a busca, manda de novo uma vez (revisão do
      // M3b, menor 6).
      for (let tentativa = 0; id == null && opts.singletonKey && tentativa < 2; tentativa += 1) {
        const r = await boss.getDb().executeSql(
          "SELECT id FROM pgboss.job WHERE name = $1 AND singleton_key = $2 AND state IN ('created', 'retry', 'active') ORDER BY created_on DESC LIMIT 1",
          [name, opts.singletonKey],
        );
        if (r.rows[0]?.id != null) return String(r.rows[0].id);
        if (tentativa === 0) id = await boss.send(name, data, envio);
      }
      if (id == null && opts.singletonKey) throw new Error(`${name}: job com singletonKey ${opts.singletonKey} recusado e não encontrado`);
      if (id == null) throw new Error(`${name}: o pg-boss recusou o job`);
      // No mesmo processo dá para acordar o worker em vez de esperar o polling.
      const ms = atrasoMs(opts.startAfter);
      if (ms === 0) acordar(name);
      else setTimeout(() => acordar(name), ms + 20).unref?.();
      return String(id);
    },
    handle(name, fn) {
      conferirFila(name);
      if (!consume) return;
      /** @type {Record<string, any>} */
      const opcoes = { pollingIntervalSeconds, localConcurrency: concorrenciaDaFila(name) };
      if (QUEUE_GROUP_CONCURRENCY[name]) opcoes.groupConcurrency = QUEUE_GROUP_CONCURRENCY[name];
      const p = boss
        .work(name, opcoes, async (jobs) => {
          // Lote de 1 (padrão): o retorno do handler vira o `output` do job (getJob/acompanhamento).
          let saida;
          for (const job of jobs) {
            try {
              saida = await fn(job.data, job);
            } catch (err) {
              // O pg-boss guarda o erro no job, mas sem log ninguém vê a falha acontecer.
              const tentativa = (Number(job.retryCount) || 0) + 1;
              log.error?.(`[jobs] ${name} ${job.id} tentativa ${tentativa} falhou: ${err?.message || err}`);
              throw err;
            }
          }
          return jobs.length === 1 ? saida : undefined;
        })
        .then((id) => {
          workers.set(name, id);
        });
      registros.push(p);
    },
    async drain({ queues = [...NOMES].filter((q) => !FORA_DO_DRAIN.has(q)), timeoutMs = 15_000 } = {}) {
      queues = queues.filter((q) => !MORTAS.has(q));
      await Promise.all(registros);
      const limite = Date.now() + timeoutMs;
      for (;;) {
        if ((await pendentes(queues)) === 0) return;
        if (Date.now() >= limite) throw new Error(`drain: filas não esvaziaram em ${timeoutMs} ms`);
        for (const q of queues) acordar(q);
        await espera(50);
      }
    },
    async getJob(name, id) {
      let rows;
      try {
        rows = await boss.findJobs(name, { id: String(id) });
      } catch {
        return null; // id que não é uuid
      }
      const j = rows?.[0];
      if (!j) return null;
      return {
        id: String(j.id),
        state: j.state,
        output: j.output ?? null,
        createdOn: isoOuNull(j.createdOn),
        startedOn: isoOuNull(j.startedOn),
        completedOn: isoOuNull(j.completedOn),
      };
    },
    // Fila de pé: não parada e o schema do pg-boss responde pelo pool dela.
    async ready() {
      if (parado) throw new Error("fila parada");
      await boss.getDb().executeSql("SELECT 1 FROM pgboss.version LIMIT 1");
    },
    // Cron no banco (o pg-boss garante um disparo por horário entre os workers). Só o processo
    // que consome agenda; a API não precisa.
    async schedule(name, cron, data = {}, opts = {}) {
      conferirFila(name);
      if (!consume) return;
      await boss.schedule(name, cron, data, opts);
    },
    // Idempotente: quem chama de novo espera o mesmo encerramento. 8 s de graça, abaixo dos
    // 10 s que o Docker espera entre o SIGTERM e o SIGKILL.
    aoParar(fn) {
      paradas.push(fn);
    },
    stop() {
      parando ??= (async () => {
        await rodarParadas(paradas, log);
        parado = true;
        await Promise.allSettled(registros);
        await boss.stop({ graceful: true, timeout: 8_000 });
      })();
      return parando;
    },
  };
}

/** Ganchos do stop(): erro de um não impede os outros nem o encerramento. */
async function rodarParadas(paradas, log) {
  for (const fn of paradas.splice(0)) {
    try {
      await fn();
    } catch (err) {
      log.error?.(`[jobs] erro ao parar: ${err?.message || err}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Vínculo db -> fila: os módulos antigos recebem só o `db` (ex.: dispatchWebhookEvent em ~30
// rotas). O app registra a fila do seu db aqui; sem registro, quem chama faz o trabalho inline.
// ---------------------------------------------------------------------------

const filaDoDb = new WeakMap();

/** @param {object} db @param {Jobs} jobs */
export function vincularJobs(db, jobs) {
  filaDoDb.set(db, jobs);
}

/** @param {object} db @returns {Jobs|null} */
export function jobsDoDb(db) {
  return (db && filaDoDb.get(db)) || null;
}
