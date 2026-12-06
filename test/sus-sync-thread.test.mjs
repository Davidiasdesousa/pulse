// Revisão do M3b, I2: a importação DATASUS (síncrona, minutos) roda numa worker_thread; o event
// loop do worker segue livre, e o stop() da fila (SIGTERM) termina a thread e devolve o job.
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { QUEUES, createJobs } from "../server/jobs/boss.mjs";
import { SusSyncInterrompido, createSusSyncHandler } from "../server/jobs/handlers/sus-sync.mjs";
import { criarBancoDeTeste } from "./helpers/pg.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { limparRestosDoSync, podarPacotesBaixados } from "../server/datasus.mjs";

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

test("pg-boss: stop() da fila (SIGTERM do worker) devolve o sus.sync em andamento para retentativa", async () => {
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
      const r = await c.query("SELECT state, heartbeat_seconds FROM pgboss.job WHERE id = $1", [id]);
      assert.equal(r.rows[0].state, "retry", "o job volta para a fila");
      assert.equal(Number(r.rows[0].heartbeat_seconds), 60, "revisão do M4, M6: heartbeat de 60 s (worker morto libera a fila em 1 min)");
    } finally {
      await c.end();
    }
  } finally {
    await jobs.stop().catch(() => {});
    await banco.apagar().catch(() => {});
  }
});

test("revisão do M4, M6: o sus.sync limpa pulso-bdsia-* e .part-* antigos no começo", async () => {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-restos-"));
  try {
    const tmp = path.join(raiz, "tmp");
    const pacotes = path.join(raiz, "pacotes");
    fs.mkdirSync(path.join(tmp, "pulso-bdsia-velho", "files"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "pulso-bdsia-novo"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "outra-coisa"), { recursive: true });
    fs.mkdirSync(pacotes, { recursive: true });
    for (const n of ["BDSIA202611a.exe.part-1", "BDSIA202612a.exe.part-2", "BDSIA202611a.exe"]) fs.writeFileSync(path.join(pacotes, n), "x");
    const agora = Date.now();
    const velho = new Date(agora - 3 * 3600_000);
    for (const fp of [path.join(tmp, "pulso-bdsia-velho"), path.join(pacotes, "BDSIA202611a.exe.part-1"), path.join(pacotes, "BDSIA202611a.exe")]) fs.utimesSync(fp, velho, velho);
    const apagados = limparRestosDoSync({ packagesDir: pacotes, tmpDir: tmp, agora });
    assert.deepEqual(apagados.map((p) => path.basename(p)).sort(), ["BDSIA202611a.exe.part-1", "pulso-bdsia-velho"]);
    assert.deepEqual(fs.readdirSync(tmp).sort(), ["outra-coisa", "pulso-bdsia-novo"], "só o velho sai (o novo pode ser de outro em andamento)");
    assert.deepEqual(fs.readdirSync(pacotes).sort(), ["BDSIA202611a.exe", "BDSIA202612a.exe.part-2"], "o pacote baixado fica");

    let chamou = null;
    const handler = createSusSyncHandler({ threadUrl, log: {}, datasusDir: pacotes, limpar: (o) => ((chamou = o), []) });
    await handler({ filename: "falha" });
    assert.deepEqual(chamou, { packagesDir: pacotes }, "o handler limpa antes de começar");
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});

test("revisao M11 (filas, I-1): depois de importar, a pasta dos pacotes fica so com os 2 mais novos", async () => {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-poda-"));
  try {
    const nomes = ["BDSIA202609a.exe", "BDSIA202610a.exe", "BDSIA202611a.exe", "BDSIA202611b.exe", "BDSIA202612a.exe.part-9", "leia-me.txt"];
    for (const n of nomes) fs.writeFileSync(path.join(raiz, n), "x");
    const apagados = podarPacotesBaixados({ packagesDir: raiz });
    assert.deepEqual(apagados.map((p) => path.basename(p)).sort(), ["BDSIA202609a.exe", "BDSIA202610a.exe"]);
    assert.deepEqual(fs.readdirSync(raiz).sort(), ["BDSIA202611a.exe", "BDSIA202611b.exe", "BDSIA202612a.exe.part-9", "leia-me.txt"], "so pacote BDSIA completo sai");
    assert.deepEqual(podarPacotesBaixados({ packagesDir: path.join(raiz, "nao-existe") }), []);

    // O handler poda so depois de uma importacao que deu certo.
    for (const n of ["BDSIA202601a.exe", "BDSIA202602a.exe"]) fs.writeFileSync(path.join(raiz, n), "x");
    const handler = createSusSyncHandler({ threadUrl, log: {}, datasusDir: raiz, limpar: () => [] });
    await handler({ filename: "falha" });
    assert.ok(fs.existsSync(path.join(raiz, "BDSIA202601a.exe")), "falha nao poda");
    await handler({ filename: "10" });
    assert.ok(fs.existsSync(path.join(raiz, "BDSIA202601a.exe")), "sem importacao (pacote ja indexado) nao poda");
    await handler({ filename: "importou" });
    assert.deepEqual(fs.readdirSync(raiz).filter((n) => n.endsWith(".exe")).sort(), ["BDSIA202611a.exe", "BDSIA202611b.exe"]);
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});
