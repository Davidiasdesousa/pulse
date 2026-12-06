// Revisao M11 (filas): o purge real tambem limpa a fila.
//   menor 4: os jobs do pg-boss com `data->>'clinicId'` das clinicas apagadas saem (todas as filas,
//            inclusive as `*.dead`): o payload tem telefone, nome e texto do paciente.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { QUEUES } from "../server/jobs/boss.mjs";
import { purgarConta } from "../server/lgpd/purge.mjs";
import { createLocalStorage } from "../server/storage/index.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

const DIA = 86_400_000;
const AGORA = new Date("2026-12-06T11:00:00.000Z");
const CANCELADA = new Date(AGORA.getTime() - 91 * DIA).toISOString();

let A;
let storage;

before(async () => {
  // Papel api: ninguem consome, os jobs semeados ficam onde estao.
  A = await subirApp("purge-filas", { role: "api" });
  storage = createLocalStorage({ dir: path.join(A.tmpDir, "storage") });
});
after(async () => {
  await A?.fechar();
});

/** Conta cancelada (prazo vencido) com as clinicas e a exportacao obrigatoria pronta. */
async function contaCancelada(acc, clinicas, { gerenciada = [] } = {}) {
  const dono = await A.criarUsuario(`dono-${acc}@pf.test`);
  for (const c of clinicas) {
    await A.criarClinicaComDono(c, dono, { accountId: acc });
    await A.db.run(
      "INSERT INTO tenant_exports (id, account_id, clinic_id, status, origin, created_at) VALUES (?, ?, ?, 'ready', 'offboarding', ?)",
      [`exp_${c}`, acc, c, new Date(AGORA.getTime() - DIA).toISOString()],
    );
    if (gerenciada.includes(c)) {
      await A.db.run("INSERT INTO wa_connections (clinic_id, provider, webhook_token, updated_at) VALUES (?, 'evolution_managed', ?, ?)", [c, `tok_${c}`, CANCELADA]);
    }
  }
  await A.db.run("UPDATE accounts SET status = 'cancelled', cancelled_at = ? WHERE id = ?", [CANCELADA, acc]);
}

const enviar = (fila, data) => A.jobs.boss.send(fila, data, { startAfter: 3600 });
const jobsDaClinica = async (c) =>
  (await A.db.all("SELECT name FROM pgboss.job WHERE data->>'clinicId' = ? ORDER BY name", [c])).map((r) => r.name);

test("menor 4: o purge apaga da fila os jobs das clinicas apagadas (todas as filas, inclusive *.dead); os das outras ficam", async () => {
  await contaCancelada("acc_pf_1", ["cli_pf_1"]);
  await contaCancelada("acc_pf_viva", ["cli_pf_viva"]);
  await A.db.run("UPDATE accounts SET status = 'active', cancelled_at = NULL WHERE id = 'acc_pf_viva'");
  for (const c of ["cli_pf_1", "cli_pf_viva"]) {
    const paciente = { phone: "5511999990000", name: "Paciente", text: "dado pessoal" };
    await enviar(QUEUES.WA_INBOUND, { clinicId: c, messages: [paciente] });
    await enviar("wa.inbound.dead", { clinicId: c, messages: [paciente] });
    await enviar(QUEUES.WEBHOOK_DELIVER, { webhookId: "wh", clinicId: c, event: "x", payload: { paciente }, eventId: "e" });
    await enviar("webhook.deliver.dead", { webhookId: "wh", clinicId: c, event: "x", payload: { paciente }, eventId: "e" });
    await enviar(QUEUES.AI_REPLY, { clinicId: c, contactId: "wc", ticket: 1 });
    await enviar(QUEUES.WA_SEND, { clinicId: c, messageId: "wm", typing: false });
  }
  const antes = await jobsDaClinica("cli_pf_viva");
  assert.equal((await jobsDaClinica("cli_pf_1")).length, 6);

  const r = await purgarConta(A.db, { storage, agora: AGORA, env: {}, log: {} }, { accountId: "acc_pf_1", dryRun: false, cancelledAt: CANCELADA });
  assert.equal(r.purgada, true, JSON.stringify(r));
  assert.equal(r.apagado.jobs, 6);
  assert.deepEqual(await jobsDaClinica("cli_pf_1"), []);
  assert.deepEqual(await jobsDaClinica("cli_pf_viva"), antes);
});
