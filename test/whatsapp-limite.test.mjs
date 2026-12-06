// M5-T6: gancho do limite `whatsapp_numbers` (a regra é da trilha B, M7-T3). O `assertLimit` é
// chamado dentro da tx que grava a conexão, com { clinicId }, antes de falar com a Evolution; a
// conexão gerenciada passa a contar pela mesma regra da M7-T3 (`config_enc` preenchido). Os
// primeiros casos injetam um limite falso com a semântica do real (registra as chamadas); os da
// integração usam o `assertLimit` real com o limite do plano gravado na conta.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWhatsAppService } from "../server/whatsapp.mjs";
import { createEvolutionClient } from "../server/wa/evolution-client.mjs";
import { createLocalStorage } from "../server/storage/index.mjs";
import { lockResource } from "../server/data/locks.mjs";
import { assertLimit } from "../server/billing/limites.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { criarEvolutionFalsa } from "./helpers/evolution-falso.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wa-limite-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

// Contas do teste (clinics.account_id, M6-T1): limite de 1 número por conta no limite falso.
const CONTAS = { conta1: ["cli_lim_a", "cli_lim_b", "cli_lim_e"], conta2: ["cli_lim_c", "cli_lim_d"] };
// Cópia da regra da M7-T3 (`WA_CONFIGURADA` em server/billing/limites.mjs da trilha B).
const WA_CONFIGURADA = "w.config_enc <> ''";
const chamadas = [];

/** Mesma semântica do assertLimit real para whatsapp_numbers, com limite 1. */
async function limiteFalso(tx, accountId, key, opts = {}) {
  chamadas.push({ tx, accountId, key, opts });
  if (!accountId) return;
  await lockResource(tx, "account-limit", `${accountId}:${key}`);
  const ids = CONTAS[accountId];
  const uso = Number((await tx.one(`SELECT COUNT(*) AS n FROM wa_connections w WHERE w.clinic_id IN (${ids.map(() => "?").join(", ")}) AND ${WA_CONFIGURADA}`, ids)).n);
  // O real ainda le os direitos da conta: a espera abre a janela da corrida (sem a tx, as duas passam).
  await new Promise((ok) => setTimeout(ok, 50));
  let adicionar = 1;
  if (opts.clinicId && (await tx.one(`SELECT 1 AS x FROM wa_connections w WHERE w.clinic_id = ? AND ${WA_CONFIGURADA}`, [opts.clinicId]))) adicionar = 0;
  if (adicionar > 0 && uso + adicionar > 1) throw Object.assign(new Error("O plano da conta permite até 1 números de WhatsApp."), { status: 403, code: "LIMIT_REACHED" });
}

let banco;
let evo;
let wa;

before(async () => {
  banco = await criarDbDeTeste({ max: 8 });
  evo = await criarEvolutionFalsa();
  const now = new Date().toISOString();
  for (const [conta, ids] of Object.entries(CONTAS)) {
    for (const id of ids) await inserirClinica(banco.db, { id, accountId: conta, now });
  }
  wa = createWhatsAppService(banco.db, {
    dataDir: tmpDir,
    log: { error: () => {} },
    storage: createLocalStorage({ dir: path.join(tmpDir, "storage") }),
    evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey }),
    env: {},
    limite: limiteFalso,
  });
});

after(async () => {
  await evo?.fechar();
  await banco?.drop().catch(() => {});
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const conexao = (id) => banco.db.one("SELECT * FROM wa_connections WHERE clinic_id = ?", [id]);
const conectar = (id, conta) => wa.connectManaged(id, { webhookBase: "http://127.0.0.1:1", accountId: conta });

test("integração: o serviço usa o assertLimit real (db, accountId, key, opts)", async () => {
  assert.equal(assertLimit.length, 3, "db, accountId, key (+ opts com padrão)");
});

test("M5-T6: conectar chama o limite na tx da conexão, com { clinicId }; a conexão gerenciada passa a contar", async () => {
  chamadas.length = 0;
  const st = await conectar("cli_lim_a", "conta1");
  assert.equal(st.status, "qr");
  assert.equal(chamadas.length, 1);
  const [c] = chamadas;
  assert.equal(c.key, "whatsapp_numbers");
  assert.equal(c.accountId, "conta1");
  assert.deepEqual(c.opts, { clinicId: "cli_lim_a" });
  assert.notEqual(c.tx, banco.db, "chamado com a tx, não com o pool");
  assert.notEqual((await conexao("cli_lim_a")).config_enc, "", "o gerenciado conta como número configurado");
});

test("M5-T6: no limite, a segunda clínica da conta recebe LIMIT_REACHED e nada é criado na Evolution", async () => {
  await assert.rejects(conectar("cli_lim_b", "conta1"), (e) => e.status === 403 && e.code === "LIMIT_REACHED");
  assert.equal(evo.instancias.has("pulso_cli_lim_b"), false);
  const b = await conexao("cli_lim_b");
  assert.equal(b.managed_token_hash, null);
  assert.equal(b.config_enc, "");
  // Credenciais da API oficial numa terceira clínica da conta também ocupam um número.
  await assert.rejects(wa.saveConfig("cli_lim_e", "meta", { phoneNumberId: "123", token: "tok" }, { accountId: "conta1" }), (e) => e.code === "LIMIT_REACHED");
  assert.equal((await conexao("cli_lim_e")).config_enc, "");
});

test("M5-T6: reconectar a mesma clínica não conta de novo; apagar a instância libera o número", async () => {
  assert.equal((await conectar("cli_lim_a", "conta1")).provider, "evolution_managed");
  await wa.disconnectManaged("cli_lim_a", { wipe: true });
  assert.equal((await conexao("cli_lim_a")).config_enc, "");
  assert.equal((await conectar("cli_lim_b", "conta1")).status, "qr");
});

test("M5-T6: duas clínicas da conta conectando juntas no último lugar: só uma passa", async () => {
  const r = await Promise.allSettled([conectar("cli_lim_c", "conta2"), conectar("cli_lim_d", "conta2")]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 1, JSON.stringify(r.map((x) => x.status)));
  const falha = /** @type {PromiseRejectedResult} */ (r.find((x) => x.status === "rejected"));
  assert.equal(falha.reason.code, "LIMIT_REACHED");
  const n = await banco.db.one("SELECT COUNT(*) AS n FROM wa_connections w WHERE clinic_id IN ('cli_lim_c', 'cli_lim_d') AND config_enc <> ''");
  assert.equal(Number(n.n), 1);
});

test("M5-T6: erro no limite desfaz o que a tx gravou (o limite roda dentro dela)", async () => {
  const marcador = createWhatsAppService(banco.db, {
    dataDir: tmpDir,
    log: { error: () => {} },
    storage: createLocalStorage({ dir: path.join(tmpDir, "storage") }),
    evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey }),
    env: {},
    limite: async (tx) => {
      await tx.run("UPDATE wa_connections SET managed_error = 'marca-da-tx' WHERE clinic_id = 'cli_lim_e'");
      throw Object.assign(new Error("limite"), { status: 403, code: "LIMIT_REACHED" });
    },
  });
  await assert.rejects(marcador.connectManaged("cli_lim_e", { webhookBase: "http://127.0.0.1:1", accountId: "conta1" }));
  assert.notEqual((await conexao("cli_lim_e")).managed_error, "marca-da-tx");
});

test("revisão do M5a, menor 5: o provider só vira o gerenciado depois da Evolution; falha deixa a clínica como estava", async () => {
  const now = new Date().toISOString();
  await inserirClinica(banco.db, { id: "cli_lim_f", name: "F", now });
  const quebrada = createWhatsAppService(banco.db, {
    dataDir: tmpDir,
    log: { error: () => {} },
    storage: createLocalStorage({ dir: path.join(tmpDir, "storage") }),
    evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: "chave-errada" }),
    env: {},
    limite: limiteFalso,
  });
  const antes = (await quebrada.getConnection("cli_lim_f")).provider;
  await assert.rejects(quebrada.connectManaged("cli_lim_f", { webhookBase: "http://127.0.0.1:1" }), (e) => e.status === 502);
  const c = await conexao("cli_lim_f");
  assert.equal(c.provider, antes, "continua no provedor de antes");
  assert.equal(c.config_enc, "", "a marca deste connect saiu (não ocupa número)");
  assert.equal(c.managed_connect_until, null);
});

test("revisão do M5a, menor 5: sair do gerenciado faz logout e remove a instância (e libera o número)", async () => {
  await conectar("cli_lim_f", null);
  assert.equal((await conexao("cli_lim_f")).provider, "evolution_managed");
  assert.ok(evo.instancias.has("pulso_cli_lim_f"));
  await wa.setActiveProvider("cli_lim_f", "meta");
  assert.equal(evo.instancias.has("pulso_cli_lim_f"), false);
  const c = await conexao("cli_lim_f");
  assert.equal(c.provider, "meta");
  assert.equal(c.config_enc, "");
  assert.equal(c.managed_token_hash, null);
  // Evolution fora do ar ao sair: a troca acontece mesmo assim (melhor esforço).
  await conectar("cli_lim_f", null);
  const semEvo = createWhatsAppService(banco.db, {
    dataDir: tmpDir,
    log: { error: () => {} },
    storage: createLocalStorage({ dir: path.join(tmpDir, "storage") }),
    evolution: createEvolutionClient({ baseUrl: "http://127.0.0.1:9", apiKey: "x", timeoutMs: 500 }),
    env: {},
    limite: limiteFalso,
  });
  await semEvo.saveConfig("cli_lim_f", "meta", { phoneNumberId: "1", token: "t" });
  assert.equal((await conexao("cli_lim_f")).provider, "meta");
});

// Integração das trilhas: sem `limite` injetado, o serviço chama o assertLimit real (M7-T3), que
// lê o limite do plano da conta (aqui pelo override do superadmin) e conta pela mesma regra.
test("integração: com o assertLimit real, a segunda clínica da conta passa do plano (LIMIT_REACHED) e a corrida deixa passar uma", async () => {
  const now = new Date().toISOString();
  for (const [conta, ids] of [["conta_real1", ["cli_lim_g", "cli_lim_h"]], ["conta_real2", ["cli_lim_i", "cli_lim_j"]]]) {
    for (const id of ids) await inserirClinica(banco.db, { id, accountId: conta, now });
    await banco.db.run("UPDATE accounts SET limits_override_json = ? WHERE id = ?", [JSON.stringify({ whatsapp_numbers: 1 }), conta]);
  }
  const real = createWhatsAppService(banco.db, {
    dataDir: tmpDir,
    log: { error: () => {} },
    storage: createLocalStorage({ dir: path.join(tmpDir, "storage") }),
    evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey }),
    env: {},
  });
  const ligar = (id, conta) => real.connectManaged(id, { webhookBase: "http://127.0.0.1:1", accountId: conta });
  assert.equal((await ligar("cli_lim_g", "conta_real1")).status, "qr");
  assert.equal((await ligar("cli_lim_g", "conta_real1")).provider, "evolution_managed", "reconectar a mesma não conta de novo");
  await assert.rejects(ligar("cli_lim_h", "conta_real1"), (e) => e.status === 403 && e.code === "LIMIT_REACHED");
  assert.equal(evo.instancias.has("pulso_cli_lim_h"), false, "nada criado na Evolution");
  const r = await Promise.allSettled([ligar("cli_lim_i", "conta_real2"), ligar("cli_lim_j", "conta_real2")]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 1, JSON.stringify(r.map((x) => x.status)));
  const n = await banco.db.one("SELECT COUNT(*) AS n FROM wa_connections w WHERE clinic_id IN ('cli_lim_i', 'cli_lim_j') AND config_enc <> ''");
  assert.equal(Number(n.n), 1);
});

// ---------------------------------------------------------------- revisão da M5b, I-1
const reqCom = (token) => ({ query: { token }, headers: {} });
const tokenNaEvolution = (id) => new URL(evo.instancias.get(`pulso_${id}`).webhook).searchParams.get("token");
const confere = async (svc, id, token) => (await svc.checkWebhookAuth(id, reqCom(token))).ok;

test("revisão da M5b, I-1: setWebhook que falha no reconnect mantém o token de antes valendo (sem prazo)", async () => {
  const now = new Date().toISOString();
  await inserirClinica(banco.db, { id: "cli_tok_a", name: "Tok A", now });
  await conectar("cli_tok_a", null);
  const t0 = tokenNaEvolution("cli_tok_a");
  assert.equal(await confere(wa, "cli_tok_a", t0), true);
  evo.ctl.falharSetWebhook = true;
  try {
    await assert.rejects(conectar("cli_tok_a", null), (e) => e.status === 502);
  } finally {
    evo.ctl.falharSetWebhook = false;
  }
  assert.equal(tokenNaEvolution("cli_tok_a"), t0, "a Evolution ficou com o token de antes");
  const c = await conexao("cli_tok_a");
  assert.equal(c.managed_token_prev_until, null, "o anterior vale até o novo confirmar");
  assert.equal(await confere(wa, "cli_tok_a", t0), true, "eventos com o token de antes continuam entrando");
  assert.equal(c.provider, "evolution_managed", "continua no gerenciado");
  assert.notEqual(c.config_enc, "", "a clínica já estava no gerenciado: a marca fica");
  // Muito depois (o prazo de 5 min não existe enquanto não confirmar).
  await banco.db.run("UPDATE wa_connections SET managed_state_at = '2000-01-01T00:00:00.000Z' WHERE clinic_id = 'cli_tok_a'");
  assert.equal(await confere(wa, "cli_tok_a", t0), true);
  // Reconnect que dá certo: o token de antes (o que a Evolution tinha) ganha os 5 min, pelo relógio do banco.
  await conectar("cli_tok_a", null);
  const t2 = tokenNaEvolution("cli_tok_a");
  assert.notEqual(t2, t0);
  assert.equal(await confere(wa, "cli_tok_a", t2), true);
  assert.equal(await confere(wa, "cli_tok_a", t0), true, "ainda na janela de 5 min");
  const c2 = await banco.db.one(`SELECT managed_token_prev_until - (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS falta FROM wa_connections WHERE clinic_id = 'cli_tok_a'`);
  assert.ok(Number(c2.falta) > 4 * 60_000 && Number(c2.falta) <= 5 * 60_000, String(c2.falta));
  await banco.db.run("UPDATE wa_connections SET managed_token_prev_until = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint - 1 WHERE clinic_id = 'cli_tok_a'");
  assert.equal(await confere(wa, "cli_tok_a", t0), false, "depois da janela, não");
});

test("revisão da M5b, I-1: queda entre a tx e a Evolution não derruba o token de antes nem deixa marca órfã", async () => {
  const now = new Date().toISOString();
  await inserirClinica(banco.db, { id: "cli_tok_b", name: "Tok B", now });
  await inserirClinica(banco.db, { id: "cli_tok_c", name: "Tok C", now });
  // Processo que "cai" depois da tx: a chamada à Evolution nunca volta.
  const travada = createWhatsAppService(banco.db, {
    dataDir: tmpDir,
    log: { error: () => {} },
    storage: createLocalStorage({ dir: path.join(tmpDir, "storage") }),
    evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey, fetchImpl: () => new Promise(() => {}) }),
    env: {},
    limite: limiteFalso,
  });
  const esperarConcessao = async (id) => {
    for (let i = 0; i < 100 && !(await conexao(id))?.managed_connect_until; i++) await new Promise((ok) => setTimeout(ok, 20));
  };
  // Clínica já conectada (token t0 na Evolution) que cai no reconnect.
  await conectar("cli_tok_b", null);
  const t0 = tokenNaEvolution("cli_tok_b");
  void travada.connectManaged("cli_tok_b", { webhookBase: "http://127.0.0.1:1" }).catch(() => {});
  await esperarConcessao("cli_tok_b");
  assert.equal(await confere(wa, "cli_tok_b", t0), true, "o token que a Evolution tem continua valendo");
  // Primeiro connect de outra clínica que cai: a marca não pode ficar ocupando número.
  void travada.connectManaged("cli_tok_c", { webhookBase: "http://127.0.0.1:1" }).catch(() => {});
  await esperarConcessao("cli_tok_c");
  assert.notEqual((await conexao("cli_tok_c")).config_enc, "");
  // A concessão vence (90 s) e a limpeza de hora em hora arruma.
  await banco.db.run("UPDATE wa_connections SET managed_connect_until = 1 WHERE clinic_id IN ('cli_tok_b', 'cli_tok_c')");
  // (a limpeza de hora em hora chama isto; ver test/housekeeping.test.mjs)
  assert.equal(await wa.limparConnectsInterrompidos(), 2);
  const c = await conexao("cli_tok_c");
  assert.equal(c.config_enc, "", "sem marca órfã");
  assert.equal(c.managed_connect_until, null);
  assert.notEqual(c.provider, "evolution_managed");
  const b = await conexao("cli_tok_b");
  assert.equal(b.provider, "evolution_managed");
  assert.notEqual(b.config_enc, "");
  assert.equal(await confere(wa, "cli_tok_b", t0), true);
  // O próximo connect da clínica que caiu funciona e confirma.
  assert.equal((await conectar("cli_tok_b", null)).status, "qr");
});

test("revisão da M5b, M-5: salvar config do gerenciado é recusado (só pelo Conectar)", async () => {
  await assert.rejects(wa.saveConfig("cli_lim_f", "evolution_managed", {}), (e) => e.status === 400 && e.code === "USE_CONNECT");
});
