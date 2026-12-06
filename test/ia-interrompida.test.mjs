// Revisao M11 (filas, I-2): `ai.reply` sem retentativa (a resposta pode ter saido). Quando o
// worker para (deploy) ou morre com a resposta em andamento, o job falha por `pg-boss shut down
// while active` ou pela expiracao, e a conversa ficava sem resposta e sem sinal para a equipe.
// Agora: o `aoParar` marca a conversa na hora (melhor esforco) e a limpeza de hora em hora pega o
// que sobrou (job falho por parada/expiracao nas ultimas 24 h), uma vez por job.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { QUEUES, createJobs } from "../server/jobs/boss.mjs";
import { MOTIVO_IA_INTERROMPIDA, createAiReplyHandler, escalarRespostasInterrompidas } from "../server/jobs/handlers/ai-reply.mjs";
import { createHousekeepingHandler } from "../server/jobs/handlers/housekeeping.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";

let banco;
let db;
/** @type {any} */
let fila; // sem consumidor: so para criar jobs falhos
const CLINICA = "cli_ia_int";

before(async () => {
  banco = await criarDbDeTeste();
  db = banco.db;
  await inserirClinica(db, { id: CLINICA });
  fila = await createJobs({ databaseUrl: banco.url, consume: false, log: {} });
});

after(async () => {
  await fila?.stop().catch(() => {});
  await banco?.drop().catch(() => {});
});

let seq = 0;
async function contato({ ticket = 1 } = {}) {
  seq += 1;
  const id = `wc_ia_int_${seq}`;
  await db.run("INSERT INTO wa_contacts (id, clinic_id, phone, name, ai_ticket, created_at) VALUES (?, ?, ?, 'P', ?, ?)", [
    id, CLINICA, `55119000${String(seq).padStart(5, "0")}`, ticket, new Date().toISOString(),
  ]);
  return id;
}
const estado = (id) => db.one("SELECT needs_human, ai_error FROM wa_contacts WHERE id = ?", [id]);

/** Job `ai.reply` que terminou `failed` com o erro dado (como o pg-boss grava). */
async function jobFalho(data, erro) {
  const boss = fila.boss;
  const id = await boss.send(QUEUES.AI_REPLY, data, { retryLimit: 0 });
  // Sem consumidor e um job por vez: o fetch pega este.
  const [pego] = await boss.fetch(QUEUES.AI_REPLY);
  assert.equal(pego?.id, id);
  await boss.fail(QUEUES.AI_REPLY, id, erro);
  const r = await db.one("SELECT state FROM pgboss.job WHERE id = ?::uuid", [id]);
  assert.equal(r.state, "failed");
  return id;
}

test("aoParar: a conversa com ai.reply em andamento vai para a equipe quando o worker para", async () => {
  const c = await contato({ ticket: 3 });
  const jobs = await createJobs({ databaseUrl: banco.url, consume: true, pollingIntervalSeconds: 0.5, log: {} });
  let comecou;
  const rodando = new Promise((ok) => (comecou = ok));
  // IA que nunca termina (o LLM ainda pensando quando chega o SIGTERM).
  const handler = createAiReplyHandler({ db, log: {}, ai: { processReplyJob: () => (comecou(), new Promise(() => {})) } });
  jobs.handle(QUEUES.AI_REPLY, handler);
  jobs.aoParar(handler.parar);
  await jobs.enqueue(QUEUES.AI_REPLY, { clinicId: CLINICA, contactId: c, ticket: 3 }, { group: { id: c } });
  await rodando;
  assert.equal((await estado(c)).needs_human, 0);
  await jobs.stop();
  const e = await estado(c);
  assert.equal(e.needs_human, 1);
  assert.equal(e.ai_error, MOTIVO_IA_INTERROMPIDA);
});

test("limpeza: ai.reply falho por parada ou expiracao escala a conversa uma vez por job; o resto fica", async () => {
  const parado = await contato();
  const expirou = await contato();
  const regra = await contato();
  const outroErro = await contato();
  const ticketNovo = await contato({ ticket: 5 });
  const respondido = await contato();
  await jobFalho({ clinicId: CLINICA, contactId: parado, ticket: 1 }, "pg-boss shut down while active");
  await jobFalho({ clinicId: CLINICA, contactId: expirou, ticket: 1 }, { value: { message: "job timed out" } });
  await jobFalho({ kind: "rule", clinicId: CLINICA, contactId: regra, text: "Oi", rule: "boas-vindas" }, { value: { message: "job heartbeat timeout" } });
  await jobFalho({ clinicId: CLINICA, contactId: outroErro, ticket: 1 }, new Error("connection terminated"));
  // Mensagem mais nova chegou depois (outro ticket): o job novo responde, nao escala.
  await jobFalho({ clinicId: CLINICA, contactId: ticketNovo, ticket: 4 }, "pg-boss shut down while active");
  // Alguem respondeu depois do job: nao escala.
  await jobFalho({ clinicId: CLINICA, contactId: respondido, ticket: 1 }, "pg-boss shut down while active");
  await db.run("INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, status, created_at) VALUES ('wm_ia_int', ?, ?, 'out', 'Ana', 'Oi!', 'sent', ?)", [
    CLINICA, respondido, new Date(Date.now() + 1000).toISOString(),
  ]);
  // Falha antiga (mais de 24 h): fora.
  const velho = await contato();
  const idVelho = await jobFalho({ clinicId: CLINICA, contactId: velho, ticket: 1 }, "pg-boss shut down while active");
  await db.run("UPDATE pgboss.job SET completed_on = now() - interval '25 hours' WHERE id = ?::uuid", [idVelho]);

  const r = await createHousekeepingHandler({ db, log: {} })();
  assert.ok(r.ia_interrompida >= 3, JSON.stringify(r));
  for (const c of [parado, expirou, regra]) {
    const e = await estado(c);
    assert.equal(e.needs_human, 1, c);
    assert.equal(e.ai_error, MOTIVO_IA_INTERROMPIDA);
  }
  for (const c of [outroErro, ticketNovo, respondido, velho]) assert.equal((await estado(c)).needs_human, 0, c);

  // Uma vez por job: a equipe tirou o alerta e a proxima limpeza nao volta a marcar.
  await db.run("UPDATE wa_contacts SET needs_human = 0, ai_error = NULL WHERE id IN (?, ?, ?)", [parado, expirou, regra]);
  assert.equal(await escalarRespostasInterrompidas(db), 0);
  for (const c of [parado, expirou, regra]) assert.equal((await estado(c)).needs_human, 0);
});
