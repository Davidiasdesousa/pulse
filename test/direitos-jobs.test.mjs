// Integração das trilhas: os direitos da conta (M7-T2) também valem no worker. A resposta da IA
// exige `whatsapp` + `ia`; a mensagem de regra, `whatsapp`; em somente leitura nada automático
// sai; erro ao ler os direitos nega (fail-closed).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createAiReplyHandler } from "../server/jobs/handlers/ai-reply.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";

let banco;
before(async () => {
  banco = await criarDbDeTeste();
  await inserirClinica(banco.db, { id: "cli_dj", accountId: "acc_dj" });
});
after(async () => {
  await banco?.drop().catch(() => {});
});

const chamadas = [];
const aiFalsa = { processReplyJob: async (d) => (chamadas.push(d.kind || "reply"), { respondido: true }) };
const conta = (campos) => banco.db.run(`UPDATE accounts SET ${Object.keys(campos).map((k) => `${k} = ?`).join(", ")} WHERE id = 'acc_dj'`, Object.values(campos));

test("ai.reply confere os direitos da conta antes de responder", async () => {
  const h = createAiReplyHandler({ ai: aiFalsa, db: banco.db, log: {} });
  const reply = { clinicId: "cli_dj", contactId: "c1", ticket: 1 };
  const regra = { kind: "rule", clinicId: "cli_dj", contactId: "c1", text: "Olá", rule: "welcome" };

  // Conta ativa sem plano (fora do SaaS): sem restrição.
  chamadas.length = 0;
  assert.deepEqual(await h(reply), { respondido: true });
  assert.deepEqual(await h(regra), { respondido: true });
  assert.deepEqual(chamadas, ["reply", "rule"]);

  // Plano sem IA: a regra sai, a IA não.
  await conta({ plan_id: "essencial" });
  chamadas.length = 0;
  assert.deepEqual(await h(reply), { descartado: true, motivo: "fora_do_plano:ia" });
  assert.deepEqual(await h(regra), { respondido: true });
  assert.deepEqual(chamadas, ["rule"]);

  // Somente leitura: nada automático.
  await conta({ plan_id: "agencia", status: "read_only" });
  chamadas.length = 0;
  assert.equal((await h(reply)).motivo, "somente_leitura:read_only");
  assert.equal((await h(regra)).motivo, "somente_leitura:read_only");
  assert.deepEqual(chamadas, []);

  // Direitos ilegíveis (JSON quebrado): nega.
  await conta({ status: "active", features_override_json: "{quebrado" });
  assert.equal((await h(reply)).motivo, "direitos_indisponiveis");
  assert.deepEqual(chamadas, []);
  await conta({ features_override_json: "{}" });
  assert.deepEqual(await h(reply), { respondido: true });
});
