// Integração das trilhas: os crons da trilha B (cobrança M7-T7, domínios M8-T3) e as filas do
// tenant (M10) vivem no pg-boss da trilha A, e o /system do superadmin (M6-T7) lê a fila e o
// estado das instâncias da Evolution (M5).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { DEAD_LETTER, QUEUES } from "../server/jobs/boss.mjs";
import { createEvolutionClient } from "../server/wa/evolution-client.mjs";
import { criarEvolutionFalsa } from "./helpers/evolution-falso.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

let A;
let evo;
let dono;
before(async () => {
  evo = await criarEvolutionFalsa();
  A = await subirApp("integracao-filas", { evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey, timeoutMs: 2000 }) });
  dono = await A.superadmin("dono-filas@pulso.app", "owner");
});
after(async () => {
  await A?.fechar();
  await evo?.fechar();
});

test("crons da trilha B agendados no pg-boss do app (fuso de Brasília) e filas do tenant criadas", async () => {
  const crons = new Map((await A.db.all("SELECT name, cron, timezone, options FROM pgboss.schedule")).map((r) => [r.name, r]));
  assert.equal(crons.get(QUEUES.BILLING_DAILY)?.cron, "0 8 * * *");
  assert.equal(crons.get(QUEUES.BILLING_DAILY)?.timezone, "America/Sao_Paulo");
  assert.equal(crons.get(QUEUES.DOMAINS_SYNC)?.cron, "*/10 * * * *");
  assert.equal(crons.get(QUEUES.DOMAINS_SYNC)?.options?.singletonKey, "domains.sync:cron"); // chave propria do cron (revisao M8: reverificacao)
  // Os da trilha A continuam lá.
  assert.ok(crons.has(QUEUES.HOUSEKEEPING));
  assert.ok(crons.has(QUEUES.SUS_SYNC));
  const filas = new Map((await A.db.all("SELECT name, policy FROM pgboss.queue")).map((r) => [r.name, r]));
  for (const q of [QUEUES.TENANT_EXPORT, QUEUES.TENANT_PURGE, QUEUES.EMAIL_SEND]) assert.ok(filas.has(q), q);
  assert.equal(filas.get(QUEUES.BILLING_DAILY)?.policy, "exclusive");
  assert.equal(filas.get(QUEUES.DOMAINS_SYNC)?.policy, "stately");
  assert.equal(filas.get(QUEUES.TENANT_EXPORT)?.policy, "stately", "uma exportacao por conta por vez (revisao M10y, I-3)");
});

test("billing.daily pela fila: o job roda o cron de cobrança e devolve as contagens", async () => {
  const id = await A.jobs.enqueue(QUEUES.BILLING_DAILY, {});
  await A.jobs.drain({ queues: [QUEUES.BILLING_DAILY], timeoutMs: 20_000 });
  const job = await A.jobs.getJob(QUEUES.BILLING_DAILY, id);
  assert.equal(job?.state, "completed");
  assert.deepEqual(job?.output?.erros, []);
  assert.equal(typeof job?.output?.purgesAgendados, "number");
});

test("/system: pendentes, ativas, falhas, fila de falhas do wa.inbound e sus.sync com output.falhou", async () => {
  const boss = /** @type {any} */ (A.jobs).boss;
  await boss.send(DEAD_LETTER[QUEUES.WA_INBOUND], { clinicId: "x" });
  await boss.send(DEAD_LETTER[QUEUES.WA_INBOUND], { clinicId: "y" });
  // sus.sync que terminou com a importação falhando (M3-T7: completed com { falhou }).
  const susId = await boss.send(QUEUES.SUS_SYNC, { source: "local" }, { startAfter: 3600 });
  await A.db.run("UPDATE pgboss.job SET state = 'completed', output = ?::jsonb, completed_on = now() WHERE id = ?::uuid", [JSON.stringify({ falhou: true, message: "sem pacote" }), susId]);
  // tenant.purge agendado (M10-T4: o real sai com startAfter): fica pendente.
  await A.jobs.enqueue(QUEUES.TENANT_PURGE, { accountId: "acc_x", dryRun: true }, { startAfter: 3600 });
  const r = await A.http("GET", "/api/platform/system", { cookie: dono.cookie });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const filas = new Map(r.json.queues.queues.map((q) => [q.name, q]));
  assert.equal(filas.get(QUEUES.WA_INBOUND).dead, 2);
  assert.equal(filas.get(QUEUES.WEBHOOK_DELIVER).dead, 0);
  assert.equal(filas.get(QUEUES.SUS_SYNC).failed, 1);
  assert.equal(filas.get(QUEUES.TENANT_PURGE).pending, 1);
  assert.ok(!JSON.stringify(r.json.queues).includes("acc_x"), "payload dos jobs não sai no /system");
});

test("/system: estado das instâncias da Evolution, ao vivo e o gravado pelos eventos", async () => {
  const now = new Date().toISOString();
  for (const id of ["cli_evo_a", "cli_evo_b"]) {
    await inserirClinica(A.db, { id, now });
    await A.db.run(
      "INSERT INTO wa_connections (clinic_id, provider, config_enc, webhook_token, updated_at, managed_token_hash, managed_state, managed_state_at) VALUES (?, 'evolution_managed', '', ?, ?, 'h', 'close', ?)",
      [id, `pwh_${id}`, now, now],
    );
  }
  // A instância de A existe na Evolution e está aberta; a de B não existe lá (fica o gravado).
  evo.instancias.set("pulso_cli_evo_a", { state: "open", webhook: null, qr: 0 });
  const r = await A.http("GET", "/api/platform/system", { cookie: dono.cookie });
  assert.equal(r.status, 200);
  assert.equal(r.json.evolution.configured, true);
  const inst = new Map(r.json.evolution.instances.map((i) => [i.clinicId, i]));
  assert.deepEqual({ status: inst.get("cli_evo_a").status, live: inst.get("cli_evo_a").live, stored: inst.get("cli_evo_a").stored }, { status: "open", live: true, stored: "close" });
  assert.deepEqual({ status: inst.get("cli_evo_b").status, live: inst.get("cli_evo_b").live }, { status: "close", live: false });
});
