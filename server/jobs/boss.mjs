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
  [QUEUES.SUS_SYNC]: { retryLimit: 1, retryDelay: 60, expireInSeconds: 3600, deleteAfterSeconds: 7 * 86_400 },
  // Limpeza de hora em hora: se falhar, a próxima apaga o mesmo e mais.
  [QUEUES.HOUSEKEEPING]: { retryLimit: 1, retryDelay: 300, expireInSeconds: 900, deleteAfterSeconds: 7 * 86_400 },
});

/**
 * Opções da fila (não do job): `exclusive` deixa um só job `sus.sync` na fila ou rodando; o
 * segundo pedido recebe o id do primeiro (ver `enqueue` com singletonKey).
 */
const QUEUE_POLICY = Object.freeze({
  [QUEUES.SUS_SYNC]: "exclusive",
  [QUEUES.HOUSEKEEPING]: "exclusive",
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
});

/**
 * Filas em que um job por grupo (`opts.group.id`) roda por vez, na ordem de envio. `ai.reply`
 * por contato: a mensagem de regra (boas-vindas) sai antes da resposta da IA da mesma conversa.
 */
export const QUEUE_GROUP_CONCURRENCY = Object.freeze({
  [QUEUES.WA_INBOUND]: 1,
  [QUEUES.AI_REPLY]: 1,
});

/** Campos de política que valem por job (o resto é opção de envio). */
const CAMPOS_POLITICA = ["retryLimit", "retryDelay", "retryBackoff", "retryDelayMax", "expireInSeconds", "deleteAfterSeconds", "deadLetter"];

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
  // A fila de falhas precisa existir antes da fila que aponta para ela.
  for (const name of MORTAS) await boss.createQueue(name, OPCOES_MORTAS);
  for (const [name, opts] of Object.entries(QUEUE_OPTIONS)) {
    await boss.createQueue(name, QUEUE_POLICY[name] ? { ...opts, policy: QUEUE_POLICY[name] } : opts);
  }
  return boss;
}

/**
 * @typedef {Object} Jobs
 * @property {'pgboss'|'memory'} driver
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
  /** @type {Array<() => any>} */
  const paradas = [];
  const handlers = new Map();
  /** @type {Set<{name: string, timer: any, feito: Promise<void>}>} */
  const pendentes = new Set();
  let parado = false;
  let seq = 0;
  /** id -> JobInfo dos últimos jobs (acompanhamento; limitado) */
  const infos = new Map();
  /** crons registrados (não disparam na fila em memória; servem de registro para testes) */
  const crons = [];

  function marcar(id, campos) {
    const atual = infos.get(id);
    if (!atual) return;
    Object.assign(atual, campos);
  }

  /** `${fila}|${grupo}` -> fim do último job do grupo (um por vez, na ordem de envio). */
  const grupos = new Map();

  function emOrdem(job, fn) {
    const id = job.group?.id;
    if (!id || !QUEUE_GROUP_CONCURRENCY[job.name]) return fn();
    const chave = `${job.name}|${id}`;
    const anterior = grupos.get(chave) || Promise.resolve();
    const vez = anterior.then(fn);
    const fimDaVez = vez.catch(() => {});
    grupos.set(chave, fimDaVez);
    fimDaVez.then(() => { if (grupos.get(chave) === fimDaVez) grupos.delete(chave); });
    return vez;
  }

  function agendar(job, ms) {
    let fim;
    const entrada = { name: job.name, timer: null, feito: new Promise((ok) => { fim = ok; }) };
    pendentes.add(entrada);
    // A vez no grupo é marcada no envio (não quando o timer dispara): a ordem é a de enqueue.
    let liberar;
    const sinal = new Promise((ok) => { liberar = ok; });
    const rodada = emOrdem(job, () => sinal.then(() => rodar(job)));
    entrada.timer = setTimeout(() => liberar(), ms);
    rodada.finally(() => {
      pendentes.delete(entrada);
      fim();
    });
    entrada.timer.unref?.();
  }

  async function rodar(job) {
    if (parado) return;
    const fn = handlers.get(job.name);
    if (!fn) {
      log.error?.(`[jobs] sem handler para ${job.name}; job ${job.id} descartado`);
      return;
    }
    marcar(job.id, { state: "active", startedOn: new Date().toISOString() });
    try {
      const output = await fn(job.data, job);
      marcar(job.id, { state: "completed", output: output ?? null, completedOn: new Date().toISOString() });
    } catch (err) {
      const pol = job.pol;
      log.error?.(`[jobs] ${job.name} ${job.id} tentativa ${job.retryCount + 1} falhou: ${err?.message || err}`);
      if (job.retryCount < (Number(pol.retryLimit) || 0) && !parado) {
        marcar(job.id, { state: "retry", output: { message: String(err?.message || err) } });
        const s = atrasoRetentativa(pol, job.retryCount);
        agendar({ ...job, retryCount: job.retryCount + 1 }, s * 1000);
      } else {
        marcar(job.id, { state: "failed", output: { message: String(err?.message || err) }, completedOn: new Date().toISOString() });
        log.error?.(`[jobs] ${job.name} ${job.id} desistiu depois de ${job.retryCount + 1} tentativa(s)`);
      }
    }
  }

  return {
    driver: /** @type {'memory'} */ ("memory"),
    async enqueue(name, data, opts = {}) {
      conferirFila(name);
      // singletonKey: um job por chave na fila ou rodando (como a política `exclusive`).
      if (opts.singletonKey) {
        for (const info of infos.values()) {
          if (info.name === name && info.singletonKey === opts.singletonKey && ["created", "retry", "active"].includes(info.state)) return info.id;
        }
      }
      const id = `mem_${Date.now().toString(36)}_${++seq}`;
      if (parado) return id;
      infos.set(id, { id, name, singletonKey: opts.singletonKey || null, state: "created", output: null, createdOn: new Date().toISOString(), startedOn: null, completedOn: null });
      if (infos.size > 500) infos.delete(infos.keys().next().value);
      agendar({ id, name, data, retryCount: 0, group: opts.group || null, pol: politica(name, opts) }, atrasoMs(opts.startAfter));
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
    async getJob(name, id) {
      const info = infos.get(String(id));
      if (!info || info.name !== name) return null;
      const { name: _n, singletonKey: _k, ...resto } = info;
      return { ...resto };
    },
    async schedule(name, cron, data = {}, opts = {}) {
      conferirFila(name);
      const i = crons.findIndex((c) => c.name === name);
      if (i >= 0) crons.splice(i, 1);
      crons.push({ name, cron, data, opts });
    },
    crons,
    async ready() {
      if (parado) throw new Error("fila parada");
    },
    aoParar(fn) {
      paradas.push(fn);
    },
    async stop() {
      if (!parado) await rodarParadas(paradas, log);
      parado = true;
      for (const e of pendentes) clearTimeout(e.timer);
      pendentes.clear();
      grupos.clear();
    },
  };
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
      const opcoes = { pollingIntervalSeconds, localConcurrency: QUEUE_CONCURRENCY[name] || 1 };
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
    async drain({ queues = [...NOMES], timeoutMs = 15_000 } = {}) {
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
