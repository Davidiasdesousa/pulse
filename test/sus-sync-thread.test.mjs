// Revisão do M3b, I2: a importação DATASUS (síncrona, minutos) roda numa worker_thread; o event
// loop do worker segue livre, e o stop() da fila (SIGTERM) termina a thread e devolve o job.
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { QUEUES, createJobs } from "../server/jobs/boss.mjs";
import { SusSyncInterrompido, createSusSyncHandler } from "../server/jobs/handlers/sus-sync.mjs";
import { PG_SKIP, criarBancoDeTeste } from "./helpers/pg.mjs";

const threadUrl = new URL("./helpers/sus-sync-lento.mjs", import.meta.url);

test("sus.sync em thread: o event loop continua batendo durante a importação", async () => {
  const handler = createSusSyncHandler({ threadUrl, log: {} });
  let batidas = 0;
  const relogio = setInterval(() => (batidas += 1), 50);
  try {
    const t0 = Date.now();
    const r = await handler({ filename: "1200" });
    assert.deepEqual(r, { lento: true, ms: 1200, voltas: true });
    assert.ok(Date.now() - t0 >= 1200);
  } finally {
    clearInterval(relogio);
  }
  assert.ok(batidas >= 10, `o setInterval bateu ${batidas} vezes em 1,2 s de importação`);
});

test("sus.sync em thread: falha da sincronização termina o job com { falhou } (sem retentativa)", async () => {
  const handler = createSusSyncHandler({ threadUrl, log: {} });
  assert.deepEqual(await handler({ filename: "falha" }), { falhou: true, message: "Nenhum pacote BDSIA (falso)." });
});

test("sus.sync em thread: parar() termina a thread e o handler lança SusSyncInterrompido", async () => {
  const handler = createSusSyncHandler({ threadUrl, log: {} });
  const rodando = handler({ filename: "10000" });
  await new Promise((r) => setTimeout(r, 300));
  const t0 = Date.now();
  await handler.parar();
  await assert.rejects(rodando, SusSyncInterrompido);
  assert.ok(Date.now() - t0 < 3000, "terminou na hora, sem esperar os 10 s");
});

test("pg-boss: stop() da fila (SIGTERM do worker) devolve o sus.sync em andamento para retentativa", { skip: PG_SKIP }, async () => {
  const banco = await criarBancoDeTeste();
  const jobs = await createJobs({ databaseUrl: banco.url, pollingIntervalSeconds: 0.5, log: {} });
  try {
    const handler = createSusSyncHandler({ threadUrl, log: {} });
    jobs.handle(QUEUES.SUS_SYNC, handler);
    jobs.aoParar(handler.parar);
    const id = await jobs.enqueue(QUEUES.SUS_SYNC, { filename: "20000" });
    const limite = Date.now() + 15_000;
    while ((await jobs.getJob(QUEUES.SUS_SYNC, id))?.state !== "active") {
      if (Date.now() > limite) throw new Error("o job não começou");
      await new Promise((r) => setTimeout(r, 100));
    }
    const t0 = Date.now();
    await jobs.stop();
    assert.ok(Date.now() - t0 < 8_000, "não esperou a importação de 20 s");
    const c = new pg.Client({ connectionString: banco.url });
    await c.connect();
    try {
      const r = await c.query("SELECT state FROM pgboss.job WHERE id = $1", [id]);
      assert.equal(r.rows[0].state, "retry", "o job volta para a fila");
    } finally {
      await c.end();
    }
  } finally {
    await jobs.stop().catch(() => {});
    await banco.apagar().catch(() => {});
  }
});
