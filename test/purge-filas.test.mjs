// Revisao M11 (filas): o purge real tambem limpa a fila e a Evolution.
//   menor 4: os jobs do pg-boss com `data->>'clinicId'` das clinicas apagadas saem (todas as filas,
//            inclusive as `*.dead`): o payload tem telefone, nome e texto do paciente;
//   menor 5: a instancia `pulso_<clinica>` da Evolution que nao saiu no purge vira um job com
//            retentativa (`wa.instance.del`), em vez de ficar orfa.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { QUEUES } from "../server/jobs/boss.mjs";
import { createWaInstanceDelHandler } from "../server/jobs/handlers/wa-instance-del.mjs";
import { purgarConta } from "../server/lgpd/purge.mjs";
import { createLocalStorage } from "../server/storage/index.mjs";
import { EvolutionError } from "../server/wa/evolution-client.mjs";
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

/** Evolution falsa: `falhar` = quantas chamadas de remove ainda lancam (rede). */
function evolutionFalsa({ falhar = 0, logout = null } = {}) {
  const e = {
    removidas: /** @type {string[]} */ ([]),
    falhar,
    async logout(nome) {
      if (logout) throw logout;
      return nome;
    },
    async remove(nome) {
      if (e.falhar > 0) {
        e.falhar -= 1;
        throw new EvolutionError("rede", { code: "EVOLUTION_NETWORK" });
      }
      e.removidas.push(nome);
    },
  };
  return e;
}

test("menor 5: instancia que nao saiu da Evolution no purge vira job wa.instance.del (so o nome, com retentativa)", async () => {
  await contaCancelada("acc_pf_2", ["cli_pf_2a", "cli_pf_2b"], { gerenciada: ["cli_pf_2a", "cli_pf_2b"] });
  const evolution = evolutionFalsa({ falhar: 1 });
  const enfileirados = [];
  const enfileirar = async (fila, dados, opts) => (enfileirados.push([fila, dados, opts]), "job");
  const r = await purgarConta(A.db, { storage, agora: AGORA, env: {}, log: {}, enfileirar, wa: { evolution } }, { accountId: "acc_pf_2", dryRun: false, cancelledAt: CANCELADA });
  assert.equal(r.purgada, true, JSON.stringify(r));
  // A primeira (cli_pf_2a) falhou na rede: vai para a fila; a segunda saiu na hora.
  assert.deepEqual(evolution.removidas, ["pulso_cli_pf_2b"]);
  assert.equal(enfileirados.length, 1);
  const [fila, dados, opts] = enfileirados[0];
  assert.equal(fila, QUEUES.WA_INSTANCE_DEL);
  assert.deepEqual(dados, { instance: "pulso_cli_pf_2a" }, "sem clinicId: o job nao sai na limpeza da fila do purge");
  assert.equal(opts.singletonKey, "wa-instance-del:pulso_cli_pf_2a");
  assert.equal(r.apagado.instanciasPendentes, 1);

  // Sem a Evolution no worker: todas vao para a fila (o worker com a Evolution apaga).
  await contaCancelada("acc_pf_3", ["cli_pf_3"], { gerenciada: ["cli_pf_3"] });
  enfileirados.length = 0;
  const r3 = await purgarConta(A.db, { storage, agora: AGORA, env: {}, log: {}, enfileirar, wa: { evolution: null } }, { accountId: "acc_pf_3", dryRun: false, cancelledAt: CANCELADA });
  assert.equal(r3.purgada, true);
  assert.deepEqual(enfileirados.map((e) => e[1]), [{ instance: "pulso_cli_pf_3" }]);
});

test("menor 5: handler wa.instance.del faz logout e remove; falha lanca (retentativa); instancia que nao existe conclui", async () => {
  const evolution = evolutionFalsa({ falhar: 1 });
  const h = createWaInstanceDelHandler({ wa: { evolution } });
  await assert.rejects(h({ instance: "pulso_cli_x" }), /rede/);
  assert.deepEqual(await h({ instance: "pulso_cli_x" }), { removida: "pulso_cli_x" });
  assert.deepEqual(evolution.removidas, ["pulso_cli_x"]);
  // logout de instancia que nao existe (404) ou desconectada (400): segue para o remove.
  const sumiu = evolutionFalsa({ logout: new EvolutionError("nao existe", { code: "EVOLUTION_NOT_FOUND", status: 404 }) });
  assert.deepEqual(await createWaInstanceDelHandler({ wa: { evolution: sumiu } })({ instance: "pulso_cli_y" }), { removida: "pulso_cli_y" });
  // Nome fora do padrao nao chama a Evolution.
  assert.deepEqual(await h({ instance: "../outra" }), { ignorado: "nome_invalido" });
  // Sem a Evolution configurada: lanca (a fila tenta de novo e o /system mostra a falha).
  await assert.rejects(createWaInstanceDelHandler({ wa: { evolution: null } })({ instance: "pulso_cli_z" }), /Evolution/);
});
