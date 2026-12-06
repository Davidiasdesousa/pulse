import { test, after } from "node:test";
import assert from "node:assert/strict";
import { QUEUES, createJobs, createMemoryJobs } from "../server/jobs/boss.mjs";
import { PG_SKIP, criarBancoDeTeste } from "./helpers/pg.mjs";

// Um banco para o arquivo todo (DROP DATABASE pede checkpoint: caro com o Postgres compartilhado).
/** @type {Promise<{url: string, apagar: () => Promise<void>}>|null} */
let bancoP = null;
const banco = () => (bancoP ??= criarBancoDeTeste());
after(async () => {
  if (bancoP) await (await bancoP).apagar().catch(() => {});
});

test("job enfileirado pela API é processado pelo worker", { skip: PG_SKIP }, async () => {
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

test("pg-boss: falha volta com retentativa e startAfter adia o job", { skip: PG_SKIP }, async () => {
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

test("fila em memória: processa, retenta com a política e respeita startAfter", async () => {
  const jobs = createMemoryJobs({ log: {}, politica: (name, o = {}) => ({ retryLimit: 2, retryDelay: 0.05, retryBackoff: true, ...o }) });
  let tentativas = 0;
  jobs.handle(QUEUES.WEBHOOK_DELIVER, async () => {
    tentativas += 1;
    throw new Error("sempre falha");
  });
  const quando = [];
  jobs.handle(QUEUES.AI_REPLY, async (d) => { quando.push([d.n, Date.now()]); });
  const t0 = Date.now();
  await jobs.enqueue(QUEUES.WEBHOOK_DELIVER, {});
  await jobs.enqueue(QUEUES.AI_REPLY, { n: 2 }, { startAfter: 0.2 });
  await jobs.enqueue(QUEUES.AI_REPLY, { n: 1 });
  await jobs.drain();
  assert.equal(tentativas, 3, "1 + 2 retentativas");
  assert.deepEqual(quando.map((q) => q[0]), [1, 2]);
  assert.ok(quando[1][1] - t0 >= 180);
  await assert.rejects(() => jobs.enqueue("nao.existe", {}), /fila desconhecida/);
  await jobs.stop();
});

test("PULSO_ROLE=migrate aplica as migracoes e sai; papel invalido falha", { skip: PG_SKIP }, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const { url } = await banco();
  const entry = new URL("../server/entry.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const r = await run(process.execPath, [entry], { env: { ...process.env, PULSO_ROLE: "migrate", DATABASE_URL: url } });
  assert.match(r.stdout, /aplicadas: .*baseline/);
  await assert.rejects(() => run(process.execPath, [entry], { env: { ...process.env, PULSO_ROLE: "nada" } }), /PULSO_ROLE invalido/);
});
