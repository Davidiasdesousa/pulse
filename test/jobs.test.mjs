import { test, after } from "node:test";
import assert from "node:assert/strict";
import { QUEUES, concorrenciaDaFila, createJobs } from "../server/jobs/boss.mjs";
import { criarBancoDeTeste } from "./helpers/pg.mjs";

// Um banco para o arquivo todo (DROP DATABASE pede checkpoint: caro com o Postgres compartilhado).
/** @type {Promise<{url: string, apagar: () => Promise<void>}>|null} */
let bancoP = null;
const banco = () => (bancoP ??= criarBancoDeTeste());
after(async () => {
  if (bancoP) await (await bancoP).apagar().catch(() => {});
});

test("job enfileirado pela API é processado pelo worker", async () => {
  const { url } = await banco();
  // Dois "processos" no mesmo banco: a API só enfileira, o worker consome.
  const api = await createJobs({ databaseUrl: url, consume: false, log: {} });
  const worker = await createJobs({ databaseUrl: url, consume: true, pollingIntervalSeconds: 0.5, log: {} });
  try {
    const vistos = [];
    api.handle(QUEUES.WEBHOOK_DELIVER, async () => { throw new Error("a API nao consome"); });
    worker.handle(QUEUES.WEBHOOK_DELIVER, async (data) => { vistos.push(data); });
    const id = await api.enqueue(QUEUES.WEBHOOK_DELIVER, { n: 1 });
    assert.ok(id);
    await worker.drain({ queues: [QUEUES.WEBHOOK_DELIVER] });
    assert.deepEqual(vistos, [{ n: 1 }]);
    // O drain do lado da API (que nao consome) tambem ve a fila vazia.
    await api.drain({ queues: [QUEUES.WEBHOOK_DELIVER], timeoutMs: 2000 });
  } finally {
    await api.stop();
    await worker.stop();
  }
});

test("pg-boss: falha volta com retentativa e startAfter adia o job", async () => {
  const { url } = await banco();
  const jobs = await createJobs({ databaseUrl: url, pollingIntervalSeconds: 0.5, log: {}, overrides: { [QUEUES.WEBHOOK_DELIVER]: { retryDelay: 1 } } });
  try {
    let tentativas = 0;
    jobs.handle(QUEUES.WEBHOOK_DELIVER, async () => {
      tentativas += 1;
      if (tentativas < 2) throw new Error("temporaria");
    });
    const quando = [];
    jobs.handle(QUEUES.AI_REPLY, async () => { quando.push(Date.now()); });
    const t0 = Date.now();
    await jobs.enqueue(QUEUES.WEBHOOK_DELIVER, {});
    await jobs.enqueue(QUEUES.AI_REPLY, {}, { startAfter: 1 });
    await jobs.drain({ timeoutMs: 10_000 });
    assert.equal(tentativas, 2);
    assert.equal(quando.length, 1);
    assert.ok(quando[0] - t0 >= 900, `startAfter respeitado (${quando[0] - t0} ms)`);
  } finally {
    await jobs.stop();
  }
});

test("PULSO_ROLE=migrate aplica as migracoes e sai; papel invalido falha", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const { url } = await banco();
  const entry = new URL("../server/entry.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const r = await run(process.execPath, [entry], { env: { ...process.env, PULSO_ROLE: "migrate", DATABASE_URL: url } });
  assert.match(r.stdout, /aplicadas: .*baseline/);
  await assert.rejects(() => run(process.execPath, [entry], { env: { ...process.env, PULSO_ROLE: "nada" } }), /PULSO_ROLE invalido/);
});

/**
 * wa.inbound por contato (revisão do M3a, I1): jobs do mesmo grupo rodam um por vez e na ordem;
 * um contato lento não segura os outros. `jobs` já tem o handler registrado.
 */
async function conferirGrupos(jobs, { lentoMs }) {
  const eventos = [];
  jobs.handle(QUEUES.WA_INBOUND, async ({ contato, n }) => {
    eventos.push(`ini ${contato}${n}`);
    if (contato === "A") await new Promise((r) => setTimeout(r, n === 1 ? lentoMs : 10));
    eventos.push(`fim ${contato}${n}`);
  });
  await jobs.enqueue(QUEUES.WA_INBOUND, { contato: "A", n: 1 }, { group: { id: "c1:A" } });
  await jobs.enqueue(QUEUES.WA_INBOUND, { contato: "A", n: 2 }, { group: { id: "c1:A" } });
  await jobs.enqueue(QUEUES.WA_INBOUND, { contato: "B", n: 1 }, { group: { id: "c1:B" } });
  await jobs.drain({ queues: [QUEUES.WA_INBOUND], timeoutMs: 20_000 });
  const pos = (e) => eventos.indexOf(e);
  assert.ok(pos("fim A1") < pos("ini A2"), `mesmo contato não se sobrepõe: ${eventos}`);
  assert.ok(pos("fim B1") < pos("fim A1"), `contato lento não segura o outro: ${eventos}`);
}

test("pg-boss: wa.inbound em ordem por contato (groupConcurrency), contatos em paralelo", async () => {
  const { url } = await banco();
  const jobs = await createJobs({ databaseUrl: url, pollingIntervalSeconds: 0.5, log: {} });
  try {
    await conferirGrupos(jobs, { lentoMs: 2500 });
  } finally {
    await jobs.stop();
  }
});

test("pg-boss: singletonKey devolve o job que já está na fila ou rodando; getJob informa o estado", async () => {
  const { url } = await banco();
  const jobs = await createJobs({ databaseUrl: url, pollingIntervalSeconds: 0.5, log: {} });
  try {
    let soltar;
    const preso = new Promise((ok) => { soltar = ok; });
    let comecou;
    const rodando = new Promise((ok) => { comecou = ok; });
    jobs.handle(QUEUES.SUS_SYNC, async (data) => { comecou(); await preso; return { feito: data.n }; });
    const a = await jobs.enqueue(QUEUES.SUS_SYNC, { n: 1 }, { singletonKey: "sus.sync-teste" });
    const b = await jobs.enqueue(QUEUES.SUS_SYNC, { n: 2 }, { singletonKey: "sus.sync-teste" });
    assert.equal(a, b);
    await rodando;
    assert.equal((await jobs.getJob(QUEUES.SUS_SYNC, a)).state, "active");
    soltar();
    await jobs.drain({ queues: [QUEUES.SUS_SYNC] });
    const fim = await jobs.getJob(QUEUES.SUS_SYNC, a);
    assert.equal(fim.state, "completed");
    assert.deepEqual(fim.output, { feito: 1 });
    const c = await jobs.enqueue(QUEUES.SUS_SYNC, { n: 3 }, { singletonKey: "sus.sync-teste" });
    assert.notEqual(c, a, "terminado o primeiro, o próximo pedido é um job novo");
    assert.equal(await jobs.getJob(QUEUES.WEBHOOK_DELIVER, a), null, "id de outra fila");
    assert.equal(await jobs.getJob(QUEUES.SUS_SYNC, "nao-e-uuid"), null);
    await assert.rejects(() => jobs.enqueue("nao.existe", {}), /fila desconhecida/);
    // Sem Postgres não há fila (o driver em memória saiu com o SQLite).
    await assert.rejects(() => createJobs(/** @type {any} */ ({})), /databaseUrl obrigatoria/);
    soltar();
    await jobs.drain({ queues: [QUEUES.SUS_SYNC] });
  } finally {
    await jobs.stop();
  }
});

test("pg-boss: send recusado pela singletonKey de um job que já acabou manda de novo uma vez", async () => {
  const { url } = await banco();
  const jobs = await createJobs({ databaseUrl: url, consume: false, log: {} });
  const boss = /** @type {any} */ (jobs).boss;
  const send = boss.send.bind(boss);
  let envios = 0;
  // 1º send: recusado (como se o job da chave ainda existisse), e a busca não acha nada (acabou).
  boss.send = async (...args) => (++envios === 1 ? null : send(...args));
  try {
    const id = await jobs.enqueue(QUEUES.SUS_SYNC, { source: "local" }, { singletonKey: "corrida-singleton" });
    assert.ok(id);
    assert.equal(envios, 2, "mandou de novo uma vez");
    assert.equal((await jobs.getJob(QUEUES.SUS_SYNC, id))?.state, "created");
    // Recusado de novo e sem job: erro claro, sem laço.
    boss.send = async () => null;
    await jobs.boss.getDb().executeSql("DELETE FROM pgboss.job WHERE id = $1", [id]);
    await assert.rejects(jobs.enqueue(QUEUES.SUS_SYNC, {}, { singletonKey: "corrida-singleton" }), /recusado e não encontrado/);
  } finally {
    boss.send = send;
    await jobs.stop();
  }
});

test("revisao M11 (filas, menor 3): concorrencia do wa.send pelo ambiente (padrao 8)", () => {
  assert.equal(concorrenciaDaFila(QUEUES.WA_SEND, {}), 8);
  assert.equal(concorrenciaDaFila(QUEUES.WA_SEND, { PULSO_WA_SEND_CONCURRENCY: "16" }), 16);
  for (const ruim of ["0", "-1", "abc", "1.5", "1000"]) assert.equal(concorrenciaDaFila(QUEUES.WA_SEND, { PULSO_WA_SEND_CONCURRENCY: ruim }), 8, ruim);
  assert.equal(concorrenciaDaFila(QUEUES.AI_REPLY, { PULSO_WA_SEND_CONCURRENCY: "16" }), 4);
  assert.equal(concorrenciaDaFila("fila-sem-numero", {}), 1);
});

test("revisao M11 (filas, menor 7): concorrencia do tenant.export pelo ambiente (padrao 2)", () => {
  assert.equal(concorrenciaDaFila(QUEUES.TENANT_EXPORT, {}), 2);
  assert.equal(concorrenciaDaFila(QUEUES.TENANT_EXPORT, { PULSO_EXPORT_CONCURRENCY: "3" }), 3);
  assert.equal(concorrenciaDaFila(QUEUES.TENANT_EXPORT, { PULSO_EXPORT_CONCURRENCY: "0" }), 2);
  assert.equal(concorrenciaDaFila(QUEUES.TENANT_PURGE, {}), 1);
});
