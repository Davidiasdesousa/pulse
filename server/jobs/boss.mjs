// Fila de jobs (spec D7, §4.3). Dois drivers com a mesma interface:
//
// - `pgboss`: pg-boss 12 no próprio Postgres (produção, e o e2e com DATABASE_URL). Durável,
//   sobrevive a restart e faz retentativa. A API só enfileira (`consume: false`); o worker
//   consome. No papel `all` (dev e testes) o mesmo processo faz as duas coisas.
// - `memory`: fila no processo, para o SQLite (até a M2-T7) e para testes que montam o app com
//   um `db` pronto. Mesma política de retentativa e `startAfter`, sem durabilidade.
//
// Interface (`Jobs`):
//   enqueue(name, data, opts?) -> Promise<string>   id do job
//   handle(name, fn)                                  fn(data, job) -> Promise<any>; lançar = falha
//   drain({ queues?, timeoutMs? })                    espera as filas esvaziarem (testes)
//   stop()                                            encerra (espera os jobs em andamento)
import { PgBoss } from "pg-boss";

export const QUEUES = Object.freeze({
  WEBHOOK_DELIVER: "webhook.deliver",
  AI_REPLY: "ai.reply",
  WA_INBOUND: "wa.inbound",
});

const NOMES = new Set(Object.values(QUEUES));

/**
 * Política por fila (spec §4.3). retryLimit conta as novas tentativas: 4 = 5 tentativas.
 * Payloads têm dado pessoal (mensagens, eventos da clínica): o job concluído some em 1 dia.
 */
export const QUEUE_OPTIONS = Object.freeze({
  [QUEUES.WEBHOOK_DELIVER]: { retryLimit: 4, retryDelay: 10, retryBackoff: true, retryDelayMax: 600, expireInSeconds: 60, deleteAfterSeconds: 86_400 },
  // Sem retentativa: a resposta pode ter saído antes da falha (reenviar duplicaria).
  [QUEUES.AI_REPLY]: { retryLimit: 0, expireInSeconds: 300, deleteAfterSeconds: 86_400 },
  // handleInbound é idempotente pelo waId; só falha de banco chega aqui.
  [QUEUES.WA_INBOUND]: { retryLimit: 2, retryDelay: 2, retryBackoff: true, expireInSeconds: 300, deleteAfterSeconds: 86_400 },
});

/**
 * Jobs em paralelo por fila em cada worker. `wa.inbound` fica em 1 para gravar as mensagens na
 * ordem de chegada (com um worker); IA e webhooks esperam rede (LLM, receptor), então vão em 4.
 */
export const QUEUE_CONCURRENCY = Object.freeze({
  [QUEUES.WEBHOOK_DELIVER]: 4,
  [QUEUES.AI_REPLY]: 4,
  [QUEUES.WA_INBOUND]: 1,
});

/** Campos de política que valem por job (o resto é opção de envio). */
const CAMPOS_POLITICA = ["retryLimit", "retryDelay", "retryBackoff", "retryDelayMax", "expireInSeconds", "deleteAfterSeconds"];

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

/** Atraso da próxima tentativa (s), como o pg-boss: base * 2^n com o teto, sem o jitter. */
function atrasoRetentativa(pol, retryCount) {
  const base = Number(pol.retryDelay) || (pol.retryBackoff ? 1 : 0);
  const s = pol.retryBackoff ? base * 2 ** Math.min(16, retryCount) : base;
  return pol.retryDelayMax ? Math.min(pol.retryDelayMax, s) : s;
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
  for (const [name, opts] of Object.entries(QUEUE_OPTIONS)) await boss.createQueue(name, opts);
  return boss;
}

/**
 * @typedef {Object} Jobs
 * @property {'pgboss'|'memory'} driver
 * @property {(name: string, data: object, opts?: object) => Promise<string>} enqueue
 * @property {(name: string, fn: (data: any, job: any) => Promise<any>) => void} handle
 * @property {(opts?: { queues?: string[], timeoutMs?: number }) => Promise<void>} drain
 * @property {() => Promise<void>} stop
 */

/**
 * Fila do app. Sem `databaseUrl`: driver `memory`.
 *
 * @param {{
 *   databaseUrl?: string|null,
 *   consume?: boolean,
 *   overrides?: Record<string, object>,
 *   pollingIntervalSeconds?: number,
 *   max?: number,
 *   log?: any,
 * }} [opts]
 * @returns {Promise<Jobs>}
 */
export async function createJobs({ databaseUrl = null, consume = true, overrides = {}, pollingIntervalSeconds = 2, max, log = console } = {}) {
  const politica = (name, opts = {}) => ({ ...QUEUE_OPTIONS[name], ...(overrides[name] || {}), ...opts });
  if (!databaseUrl) return createMemoryJobs({ politica, log });
  return createPgJobs({ databaseUrl, consume, politica, pollingIntervalSeconds, max, log });
}

/**
 * Fila no processo. Cada job roda num timer (unref: não segura o processo); falha com
 * tentativa sobrando volta com o atraso da política.
 */
export function createMemoryJobs({ politica = (name, opts = {}) => ({ ...QUEUE_OPTIONS[name], ...opts }), log = console } = {}) {
  const handlers = new Map();
  /** @type {Set<{name: string, timer: any, feito: Promise<void>}>} */
  const pendentes = new Set();
  let parado = false;
  let seq = 0;

  function agendar(job, ms) {
    let fim;
    const entrada = { name: job.name, timer: null, feito: new Promise((ok) => { fim = ok; }) };
    pendentes.add(entrada);
    entrada.timer = setTimeout(async () => {
      try {
        await rodar(job);
      } finally {
        pendentes.delete(entrada);
        fim();
      }
    }, ms);
    entrada.timer.unref?.();
  }

  async function rodar(job) {
    if (parado) return;
    const fn = handlers.get(job.name);
    if (!fn) {
      log.error?.(`[jobs] sem handler para ${job.name}; job ${job.id} descartado`);
      return;
    }
    try {
      await fn(job.data, job);
    } catch (err) {
      const pol = job.pol;
      if (job.retryCount < (Number(pol.retryLimit) || 0) && !parado) {
        const s = atrasoRetentativa(pol, job.retryCount);
        agendar({ ...job, retryCount: job.retryCount + 1 }, s * 1000);
      } else {
        log.error?.(`[jobs] ${job.name} ${job.id} falhou: ${err?.message || err}`);
      }
    }
  }

  return {
    driver: /** @type {'memory'} */ ("memory"),
    async enqueue(name, data, opts = {}) {
      conferirFila(name);
      const id = `mem_${Date.now().toString(36)}_${++seq}`;
      if (parado) return id;
      agendar({ id, name, data, retryCount: 0, pol: politica(name, opts) }, atrasoMs(opts.startAfter));
      return id;
    },
    handle(name, fn) {
      conferirFila(name);
      handlers.set(name, fn);
    },
    async drain({ queues, timeoutMs = 15_000 } = {}) {
      const limite = Date.now() + timeoutMs;
      for (;;) {
        const vez = [...pendentes].filter((e) => !queues || queues.includes(e.name));
        if (!vez.length) return;
        const resta = limite - Date.now();
        if (resta <= 0) throw new Error(`drain: filas não esvaziaram em ${timeoutMs} ms`);
        await Promise.race([Promise.all(vez.map((e) => e.feito)), espera(Math.min(resta, 1000))]);
      }
    },
    async stop() {
      parado = true;
      for (const e of pendentes) clearTimeout(e.timer);
      pendentes.clear();
    },
  };
}

async function createPgJobs({ databaseUrl, consume, politica, pollingIntervalSeconds, max, log }) {
  const boss = await createBoss(databaseUrl, { max: max ?? (consume ? 4 : 2), supervise: consume, log });
  /** name -> workerId (só no processo que consome) */
  const workers = new Map();
  const registros = [];
  let parado = false;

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
      for (const k of ["startAfter", "singletonKey", "singletonSeconds", "priority", "id"]) if (opts[k] !== undefined) envio[k] = opts[k];
      const id = await boss.send(name, data, envio);
      // No mesmo processo dá para acordar o worker em vez de esperar o polling.
      const ms = atrasoMs(opts.startAfter);
      if (ms === 0) acordar(name);
      else setTimeout(() => acordar(name), ms + 20).unref?.();
      return String(id);
    },
    handle(name, fn) {
      conferirFila(name);
      if (!consume) return;
      const p = boss
        .work(name, { pollingIntervalSeconds, localConcurrency: QUEUE_CONCURRENCY[name] || 1 }, async (jobs) => {
          for (const job of jobs) await fn(job.data, job);
        })
        .then((id) => {
          workers.set(name, id);
        });
      registros.push(p);
    },
    async drain({ queues = [...NOMES], timeoutMs = 15_000 } = {}) {
      await Promise.all(registros);
      const limite = Date.now() + timeoutMs;
      for (;;) {
        if ((await pendentes(queues)) === 0) return;
        if (Date.now() >= limite) throw new Error(`drain: filas não esvaziaram em ${timeoutMs} ms`);
        for (const q of queues) acordar(q);
        await espera(50);
      }
    },
    async stop() {
      if (parado) return;
      parado = true;
      await Promise.allSettled(registros);
      await boss.stop({ graceful: true, timeout: 10_000 });
    },
  };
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
