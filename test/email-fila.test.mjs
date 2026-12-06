// Integração das trilhas: e-mail transacional (M6-T2, trilha B) pela fila `email.send` (pg-boss,
// trilha A). O driver que envia de verdade passa pelo worker, com retentativa; duas entregas
// simultâneas da mesma linha mandam um e-mail só (concessão `sending_until`).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { CONCESSAO_MS, createMailer, createSmtpDriver } from "../server/email/index.mjs";
import { QUEUES, QUEUE_OPTIONS, createJobs, vincularJobs } from "../server/jobs/boss.mjs";
import { createEmailSendHandler } from "../server/jobs/handlers/email-send.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";

let banco;
before(async () => {
  banco = await criarDbDeTeste({ max: 6 });
});
after(async () => {
  await banco?.drop().catch(() => {});
});

/** Transporte SMTP falso: registra os envios; `falhas` faz os próximos N envios lançarem. */
function transporteFalso({ demoraMs = 0 } = {}) {
  const t = {
    enviados: /** @type {any[]} */ ([]),
    falhas: 0,
    async sendMail(m) {
      if (demoraMs) await new Promise((ok) => setTimeout(ok, demoraMs));
      if (t.falhas > 0) {
        t.falhas -= 1;
        throw new Error("421 servico indisponivel");
      }
      t.enviados.push(m);
    },
  };
  return t;
}

/** Relógio do banco em ms (o mesmo da concessão `sending_until` no código). */
const AGORA_MS = "CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)";

/** Espera um estado (sem janela de relógio curta): falha com a mensagem se não chegar em 60 s. */
async function esperarAte(cond, msg, ms = 60_000) {
  const limite = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > limite) assert.fail(msg);
    await new Promise((ok) => setTimeout(ok, 50));
  }
}

const DADOS = { nome: "Ana", link: "https://app.exemplo.com/redefinir-senha#t=abc" };

test("duas entregas simultâneas do mesmo id mandam um e-mail só; depois de enviado, nada sai de novo", async () => {
  const transporte = transporteFalso({ demoraMs: 150 });
  const driver = { ...createSmtpDriver({ host: "smtp.exemplo.com", transport: transporte }), inline: true };
  const mailer = createMailer(banco.db, { driver, log: {} });
  // inline: o sendEmail ja entrega; a linha nova abaixo e entregue duas vezes ao mesmo tempo.
  const id = "eml_corrida";
  await banco.db.run(
    "INSERT INTO email_outbox (id, to_email, template, subject, payload_json, status, created_at) VALUES (?, 'ana@exemplo.com', 'redefinir-senha', 'x', ?, 'pending', ?)",
    [id, JSON.stringify(DADOS), new Date().toISOString()],
  );
  const r = await Promise.all([mailer.deliver(id), mailer.deliver(id), mailer.deliver(id)]);
  assert.equal(transporte.enviados.length, 1, JSON.stringify(r));
  assert.equal(r.filter((x) => x.enviado).length, 1);
  const row = await banco.db.one("SELECT status, attempts, sending_until FROM email_outbox WHERE id = ?", [id]);
  assert.equal(row.status, "sent");
  assert.equal(Number(row.attempts), 1);
  assert.equal(row.sending_until, null);
  assert.deepEqual(await mailer.deliver(id), { enviado: false, motivo: "enviado ou em andamento" });
  assert.equal(transporte.enviados.length, 1);
});

test("concessão vencida (worker morreu no meio do envio): a próxima entrega envia", async () => {
  const transporte = transporteFalso();
  const mailer = createMailer(banco.db, { driver: { ...createSmtpDriver({ host: "smtp.exemplo.com", transport: transporte }), inline: true }, log: {} });
  const id = "eml_vencida";
  await banco.db.run(
    `INSERT INTO email_outbox (id, to_email, template, subject, payload_json, status, attempts, sending_until, created_at) VALUES (?, 'ana@exemplo.com', 'redefinir-senha', 'x', ?, 'pending', 1, ${AGORA_MS} + 60000, ?)`,
    [id, JSON.stringify(DADOS), new Date().toISOString()],
  );
  assert.equal((await mailer.deliver(id)).enviado, false, "concessão de outro envio ainda vale");
  await banco.db.run(`UPDATE email_outbox SET sending_until = ${AGORA_MS} - 1000 WHERE id = ?`, [id]);
  assert.equal((await mailer.deliver(id)).enviado, true);
  assert.equal(transporte.enviados.length, 1);
});

test("revisao M11 (filas, menor 1): job email.send com a concessao de outra tentativa viva lanca (retentativa), nao conclui", async () => {
  const transporte = transporteFalso();
  const mailer = createMailer(banco.db, { driver: createSmtpDriver({ host: "smtp.exemplo.com", transport: transporte }), log: {} });
  const handler = createEmailSendHandler(mailer);
  const id = "eml_concessao_viva";
  // Linha `failed` de uma tentativa anterior, com a concessao de outra entrega ainda valendo (o
  // SIGTERM cortou o envio e a retentativa saiu antes de a concessao vencer).
  await banco.db.run(
    `INSERT INTO email_outbox (id, to_email, template, subject, payload_json, status, attempts, sending_until, created_at) VALUES (?, 'ana@exemplo.com', 'redefinir-senha', 'x', ?, 'failed', 2, ${AGORA_MS} + 60000, ?)`,
    [id, JSON.stringify(DADOS), new Date().toISOString()],
  );
  await assert.rejects(handler({ id }), (e) => /** @type {any} */ (e).code === "EMAIL_EM_ANDAMENTO");
  assert.equal(transporte.enviados.length, 0);
  // Concessao vencida: a retentativa envia.
  await banco.db.run(`UPDATE email_outbox SET sending_until = ${AGORA_MS} - 1000 WHERE id = ?`, [id]);
  assert.deepEqual(await handler({ id }), { enviado: true });
  // Ja enviado (ou a linha saiu no purge): conclui sem lancar e sem enviar de novo.
  assert.equal((await handler({ id })).enviado, false);
  assert.equal((await handler({ id: "eml_nao_existe" })).enviado, false);
  assert.equal(transporte.enviados.length, 1);
  // As retentativas da fila cobrem a concessao (2 min): somadas, passam dela.
  const o = QUEUE_OPTIONS[QUEUES.EMAIL_SEND];
  let total = 0;
  for (let i = 0; i < o.retryLimit; i += 1) total += Math.min(o.retryDelay * 2 ** i, o.retryDelayMax);
  assert.ok(o.retryBackoff && total * 1000 > CONCESSAO_MS, `retentativas somam ${total} s`);
});

test("com a fila vinculada ao db, o smtp sai pelo job email.send e a falha temporária é retentada", async () => {
  const jobs = await createJobs({
    databaseUrl: banco.url,
    pollingIntervalSeconds: 0.5,
    log: {},
    overrides: { [QUEUES.EMAIL_SEND]: { retryDelay: 1, retryBackoff: false } },
  });
  try {
    vincularJobs(banco.db, jobs);
    const transporte = transporteFalso();
    const mailer = createMailer(banco.db, { driver: createSmtpDriver({ host: "smtp.exemplo.com", transport: transporte }), log: {} });
    jobs.handle(QUEUES.EMAIL_SEND, createEmailSendHandler(mailer));
    transporte.falhas = 1;
    const id = await mailer.sendEmail({ to: "bia@exemplo.com", template: "redefinir-senha", data: DADOS });
    // O despacho só enfileira: nada saiu ainda na volta do sendEmail.
    const job = await banco.db.one("SELECT data FROM pgboss.job WHERE name = ? AND data->>'id' = ?", [QUEUES.EMAIL_SEND, id]);
    assert.deepEqual(job.data, { id }, "payload é só o id da outbox");
    await jobs.drain({ queues: [QUEUES.EMAIL_SEND], timeoutMs: 60_000 });
    assert.equal(transporte.enviados.length, 1);
    assert.equal(transporte.enviados[0].to, "bia@exemplo.com");
    const row = await banco.db.one("SELECT status, attempts, error, payload_json FROM email_outbox WHERE id = ?", [id]);
    assert.equal(row.status, "sent");
    assert.equal(Number(row.attempts), 2, "a primeira falhou, a retentativa da fila enviou");
    assert.equal(row.error, null);
    assert.ok(!row.payload_json.includes("#t=abc"), "o link com token sai do banco depois do envio");
  } finally {
    await jobs.stop();
  }
});

test("e-mail pending órfão (processo caiu entre o INSERT e o enqueue): o housekeeping reenfileira e sai uma vez", async () => {
  const { createHousekeepingHandler } = await import("../server/jobs/handlers/housekeeping.mjs");
  const { PENDENTE_ORFAO_MS } = await import("../server/email/index.mjs");
  const jobs = await createJobs({ databaseUrl: banco.url, pollingIntervalSeconds: 0.5, log: {} });
  try {
    vincularJobs(banco.db, jobs);
    const transporte = transporteFalso();
    const mailer = createMailer(banco.db, { driver: createSmtpDriver({ host: "smtp.exemplo.com", transport: transporte }), log: {} });
    jobs.handle(QUEUES.EMAIL_SEND, createEmailSendHandler(mailer));
    const velho = new Date(Date.now() - PENDENTE_ORFAO_MS - 60_000).toISOString();
    const inserir = (id, campos = {}) =>
      banco.db.run(
        "INSERT INTO email_outbox (id, to_email, template, subject, payload_json, status, attempts, sending_until, created_at) VALUES (?, 'orfao@exemplo.com', 'redefinir-senha', 'x', ?, 'pending', ?, ?, ?)",
        [id, JSON.stringify(DADOS), campos.attempts ?? 0, campos.sendingUntil ?? null, campos.createdAt ?? velho],
      );
    await inserir("eml_orfao");
    await inserir("eml_novo", { createdAt: new Date().toISOString() }); // recente: o despacho normal pode estar a caminho
    await inserir("eml_concessao");
    await banco.db.run(`UPDATE email_outbox SET sending_until = ${AGORA_MS} + 600000 WHERE id = 'eml_concessao'`); // entrega em andamento (relógio do banco)
    await inserir("eml_com_job");
    await jobs.enqueue(QUEUES.EMAIL_SEND, { id: "eml_com_job" }, { startAfter: 3600 }); // job vivo: não duplica
    const hk = createHousekeepingHandler({ db: banco.db, mailer, log: {} });
    const r1 = await hk();
    assert.equal(r1.emails_reenfileirados, 1);
    // O job com startAfter de 1 h continua na fila (sem drain); o órfão sai pelo worker.
    await esperarAte(async () => (await banco.db.one("SELECT status FROM email_outbox WHERE id = 'eml_orfao'")).status === "sent", "o órfão não saiu pelo worker");
    assert.deepEqual(transporte.enviados.map((m) => m.to), ["orfao@exemplo.com"]);
    assert.equal((await banco.db.one("SELECT status FROM email_outbox WHERE id = 'eml_orfao'")).status, "sent");
    // O status vira `sent` dentro do handler, antes de o pg-boss fechar o job: espera o job acabar.
    const jobVivo = () => banco.db.one("SELECT 1 AS x FROM pgboss.job WHERE name = ? AND data->>'id' = 'eml_orfao' AND state IN ('created', 'retry', 'active')", [QUEUES.EMAIL_SEND]);
    await esperarAte(async () => !(await jobVivo()), "o job do órfão não fechou");
    // Segunda limpeza: o órfão já saiu; os outros continuam como estavam.
    assert.equal((await hk()).emails_reenfileirados, 0);
    const vivos = await banco.db.all("SELECT data->>'id' AS id FROM pgboss.job WHERE name = ? AND state IN ('created', 'retry', 'active') ORDER BY 1", [QUEUES.EMAIL_SEND]);
    assert.deepEqual(vivos.map((v) => v.id), ["eml_com_job"]);
  } finally {
    await jobs.stop();
  }
});
