// M10-T4: offboarding da conta cancelada. 90 dias de leitura e exportacao (Q7), aviso final no
// D-7 com a exportacao obrigatoria (Q16), `tenant.purge` em ensaio (so relatorio) e real (apaga as
// clinicas, os usuarios so delas e o storage; mantem a conta, as assinaturas, os eventos de
// cobranca sem payload, o registro das exportacoes e a platform_audit). Relogio injetado.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { agendarPurges, avisarExclusao } from "../server/billing/crons.mjs";
import { createMailer, createOutboxDriver } from "../server/email/index.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";
import { exportarConta } from "../server/lgpd/exportacao.mjs";
import { purgarConta } from "../server/lgpd/purge.mjs";
import { createLocalStorage, prefixoDaClinica, storageKey } from "../server/storage/index.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

const DIA = 86_400_000;
const AGORA = new Date("2026-12-06T11:00:00.000Z");
const em = (dias) => new Date(AGORA.getTime() + dias * DIA);
const CANCELADA = em(-91).toISOString();

let A;
let storage;
let mailer;
let admin;
const ids = {};

const contar = async (sql, p = []) => Number((await A.db.one(sql, p))?.n || 0);

async function montarConta(acc, clinicas, { status = "cancelled", cancelledAt = CANCELADA } = {}) {
  const dono = await A.criarUsuario(`dono-${acc}@off.test`, { nome: `Dono ${acc}` });
  for (const c of clinicas) {
    await A.criarClinicaComDono(c, dono, { accountId: acc });
    const now = new Date().toISOString();
    await A.db.run("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES (?, ?, ?, '11999990000', ?, ?)", [`pat_${c}`, c, `Paciente ${c}`, now, now]);
    await A.db.run("INSERT INTO audit_log (id, clinic_id, action, created_at) VALUES (?, ?, 'patient.create', ?)", [`aud_${c}`, c, now]);
    await storage.put(storageKey(c, "exames", "exm.pdf"), Buffer.from(`%PDF ${c}`), { contentType: "application/pdf" });
    await storage.put(storageKey(c, "anexos", "anx.pdf"), Buffer.from(`%PDF anexo ${c}`), { contentType: "application/pdf" });
  }
  await A.db.run("UPDATE accounts SET status = ?, cancelled_at = ? WHERE id = ?", [status, cancelledAt, acc]);
  await A.db.run(
    "INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at) VALUES (?, ?, 'essencial', 'cancelled', ?, ?, ?)",
    [`sub_${acc}`, acc, `sub_asaas_${acc}`, CANCELADA, CANCELADA],
  );
  await A.db.run(
    "INSERT INTO billing_events (id, provider, event_id, type, account_id, payload_json, event_at, received_at) VALUES (?, 'asaas', ?, 'SUBSCRIPTION_DELETED', ?, ?, ?, ?)",
    [`bev_${acc}`, `evt_${acc}`, acc, JSON.stringify({ customer: { name: "Fulano", email: `dono-${acc}@off.test` } }), CANCELADA, CANCELADA],
  );
  await A.db.run("INSERT INTO email_outbox (id, to_email, template, subject, payload_json, status, created_at, account_id) VALUES (?, ?, 'somente-leitura', 'x', '{}', 'sent', ?, ?)", [
    `eml_${acc}`,
    `dono-${acc}@off.test`,
    CANCELADA,
    acc,
  ]);
  await A.db.run("INSERT INTO email_outbox (id, to_email, template, subject, payload_json, status, created_at) VALUES (?, ?, 'verificar-email', 'x', '{}', 'sent', ?)", [
    `emv_${acc}`,
    `dono-${acc}@off.test`,
    CANCELADA,
  ]);
  return dono;
}

before(async () => {
  A = await subirApp("offboarding");
  storage = createLocalStorage({ dir: path.join(A.tmpDir, "storage") });
  mailer = createMailer(A.db, { driver: createOutboxDriver(), log: {} });
  admin = await A.superadmin("admin-off@pulso.app", "owner");
  ids.dono = await montarConta("acc_off", ["cli_off_1", "cli_off_2"]);
  ids.outroDono = await montarConta("acc_viva", ["cli_viva"], { status: "active", cancelledAt: null });
  // Membro so da conta cancelada (sai) e membro das duas contas (fica).
  ids.membro = await A.criarUsuario("membro-so@off.test");
  ids.multi = await A.criarUsuario("membro-duas@off.test");
  const now = new Date().toISOString();
  for (const [u, c] of [[ids.membro, "cli_off_1"], [ids.multi, "cli_off_2"], [ids.multi, "cli_viva"]]) {
    await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'atendente', ?)", [u, c, now]);
  }
});
after(async () => {
  await A?.fechar();
});

test("cron: aviso final no D-7 (exportacao obrigatoria + e-mail) e purge no fim do prazo (ensaio e real, depois do aviso)", async () => {
  const fila = [];
  const enfileirar = async (nome, dados, opts = {}) => {
    fila.push({ nome, dados, opts });
    return "job";
  };
  const cancel = em(-83).toISOString();
  await A.db.run("UPDATE accounts SET cancelled_at = ? WHERE id = 'acc_off'", [cancel]);
  try {
    // D-8: nada.
    assert.equal(await avisarExclusao(A.db, { agora: em(-1), enfileirar, mailer, env: {}, log: {} }), 0);
    // D-7: exportacao obrigatoria na fila e o e-mail de aviso; uma vez so.
    assert.equal(await avisarExclusao(A.db, { agora: AGORA, enfileirar, mailer, env: {}, log: {} }), 1);
    assert.equal(await avisarExclusao(A.db, { agora: AGORA, enfileirar, mailer, env: {}, log: {} }), 0);
    assert.deepEqual(fila.map((f) => [f.nome, f.dados.accountId, f.dados.origem]), [["tenant.export", "acc_off", "offboarding"]]);
    assert.equal(fila[0].opts.singletonKey, "tenant.export:acc_off", "uma exportacao por conta por vez");
    const aviso = await A.db.one("SELECT to_email, payload_json FROM email_outbox WHERE template = 'aviso-exclusao'");
    assert.equal(aviso.to_email, "dono-acc_off@off.test");
    assert.equal(JSON.parse(aviso.payload_json).dataExclusao, "13/12/2026");
    // Antes do fim do prazo, o purge nao entra na fila.
    fila.length = 0;
    assert.equal(await agendarPurges(A.db, { agora: em(6), enfileirar, env: {}, log: {} }), 0);
    // No fim do prazo: ensaio agora e o real com startAfter (>= 1 dia depois e >= 7 dias do aviso).
    assert.equal(await agendarPurges(A.db, { agora: em(7), enfileirar, env: {}, log: {} }), 1);
    assert.deepEqual(fila.map((f) => [f.nome, f.dados.dryRun, f.dados.cancelledAt]), [["tenant.purge", true, cancel], ["tenant.purge", false, cancel]]);
    assert.equal(fila[1].opts.startAfter.toISOString(), em(8).toISOString());
    assert.equal(await agendarPurges(A.db, { agora: em(8), enfileirar, env: {}, log: {} }), 0, "uma vez por cancelamento");
    const marcas = (await A.db.all("SELECT event_id FROM billing_events WHERE account_id = 'acc_off' AND event_id LIKE 'cron:purge:%' ORDER BY event_id")).map((m) => m.event_id);
    assert.deepEqual(marcas, [`cron:purge:acc_off:${cancel}`, `cron:purge:aviso:acc_off:${cancel}`, `cron:purge:dry:acc_off:${cancel}`, `cron:purge:exportacao:acc_off:${cancel}`]);
    // PULSO_PURGE_REAL=0: so o ensaio (outro cancelamento da mesma conta).
    fila.length = 0;
    const outro = em(-120).toISOString();
    await A.db.run("UPDATE accounts SET cancelled_at = ? WHERE id = 'acc_off'", [outro]);
    await avisarExclusao(A.db, { agora: AGORA, enfileirar, mailer: null, env: { PULSO_PURGE_REAL: "0" }, log: {} });
    assert.equal(await agendarPurges(A.db, { agora: AGORA, enfileirar, env: { PULSO_PURGE_REAL: "0" }, log: {} }), 1);
    assert.deepEqual(fila.filter((f) => f.nome === "tenant.purge").map((f) => f.dados.dryRun), [true]);
  } finally {
    await A.db.run("UPDATE accounts SET cancelled_at = ? WHERE id = 'acc_off'", [CANCELADA]);
    await A.db.run("DELETE FROM billing_events WHERE event_id LIKE 'cron:%'");
    await A.db.run("DELETE FROM email_outbox WHERE template = 'aviso-exclusao'");
  }
});

const retrato = async () => ({
  clinicas: await contar("SELECT COUNT(*) AS n FROM clinics WHERE account_id = 'acc_off'"),
  pacientes: await contar("SELECT COUNT(*) AS n FROM patients WHERE clinic_id IN ('cli_off_1', 'cli_off_2')"),
  usuarios: await contar("SELECT COUNT(*) AS n FROM users"),
  arquivos: (await storage.list(prefixoDaClinica("cli_off_1"))).length + (await storage.list(prefixoDaClinica("cli_off_2"))).length,
});

test("ensaio (dryRun): relatorio do que sairia, auditado, e nada apagado", async () => {
  const antes = await retrato();
  const r = await purgarConta(A.db, { storage, agora: AGORA, env: {}, log: {} }, { accountId: "acc_off", dryRun: true, cancelledAt: CANCELADA });
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.relatorio.clinicas.map((c) => [c.id, c.linhas.patients, c.arquivos]), [["cli_off_1", 1, 2], ["cli_off_2", 1, 2]]);
  assert.equal(r.relatorio.usuarios, 2, "o dono e o membro so desta conta");
  assert.deepEqual(await retrato(), antes, "ensaio nao apaga nada");
  const aud = await A.db.one("SELECT * FROM platform_audit WHERE action = 'tenant.purge.dry_run' AND target_id = 'acc_off'");
  assert.equal(aud.admin_user_id, null);
  assert.equal(JSON.parse(aud.meta_json).clinicas.length, 2);
  // Sem dryRun explicito = ensaio (nada se apaga por engano).
  assert.equal((await purgarConta(A.db, { storage, agora: AGORA, env: {}, log: {} }, { accountId: "acc_off" })).dryRun, true);
});

test("conta reativada, prazo que nao venceu ou outro cancelamento: o purge aborta sem apagar", async () => {
  const antes = await retrato();
  const deps = { storage, agora: AGORA, env: {}, log: {} };
  await A.db.run("UPDATE accounts SET status = 'active' WHERE id = 'acc_off'");
  assert.deepEqual(await purgarConta(A.db, deps, { accountId: "acc_off", dryRun: false, cancelledAt: CANCELADA }), { abortado: "conta_reativada", dryRun: false });
  await A.db.run("UPDATE accounts SET status = 'cancelled' WHERE id = 'acc_off'");
  assert.equal((await purgarConta(A.db, { ...deps, agora: em(-2) }, { accountId: "acc_off", dryRun: false })).abortado, "prazo_nao_venceu");
  assert.equal((await purgarConta(A.db, deps, { accountId: "acc_off", dryRun: false, cancelledAt: em(-200).toISOString() })).abortado, "cancelamento_mudou");
  assert.equal((await purgarConta(A.db, deps, { accountId: "acc_nao_existe", dryRun: false })).abortado, "conta_inexistente");
  assert.deepEqual(await retrato(), antes);
  const motivos = (await A.db.all("SELECT meta_json FROM platform_audit WHERE action = 'tenant.purge.aborted' AND target_id = 'acc_off'")).map((r) => JSON.parse(r.meta_json).motivo);
  assert.deepEqual(motivos.sort(), ["cancelamento_mudou", "conta_reativada", "prazo_nao_venceu"]);
});

test("revisao M10y, I-1: PULSO_PURGE_REAL=0 para tambem o purge real que ja estava na fila", async () => {
  const antes = await retrato();
  const fila = [];
  const r = await purgarConta(
    A.db,
    { storage, mailer, agora: em(3), env: { PULSO_PURGE_REAL: "0" }, log: {}, enfileirar: async (n, d, o) => fila.push({ n, d, o }) },
    { accountId: "acc_off", dryRun: false, cancelledAt: CANCELADA },
  );
  assert.deepEqual(r, { abortado: "purge_real_desligado", dryRun: false });
  assert.deepEqual(fila, [], "nem reagenda nem pede exportacao");
  assert.deepEqual(await retrato(), antes, "nada apagado");
  assert.equal(await contar("SELECT COUNT(*) AS n FROM tenant_exports WHERE account_id = 'acc_off'"), 0);
  const aud = await A.db.all("SELECT meta_json FROM platform_audit WHERE action = 'tenant.purge.aborted' AND target_id = 'acc_off'");
  assert.ok(aud.some((a) => JSON.parse(a.meta_json).motivo === "purge_real_desligado"));
  // O ensaio continua valendo com a chave desligada.
  assert.equal((await purgarConta(A.db, { storage, agora: em(3), env: { PULSO_PURGE_REAL: "0" }, log: {} }, { accountId: "acc_off", dryRun: true })).dryRun, true);
});

test("revisao M10y, menor 3: aviso D-7 so conta como dado quando o e-mail sai; sem e-mail o purge nao avanca e a plataforma e alertada", async () => {
  const fila = [];
  const enfileirar = async (nome, dados, opts = {}) => (fila.push({ nome, dados, opts }), "job");
  const cancel = em(-83).toISOString();
  await A.db.run("UPDATE accounts SET cancelled_at = ? WHERE id = 'acc_off'", [cancel]);
  try {
    assert.equal(await avisarExclusao(A.db, { agora: AGORA, enfileirar, mailer: null, env: {}, log: {} }), 0);
    assert.equal(await contar("SELECT COUNT(*) AS n FROM billing_events WHERE event_id = ?", [`cron:purge:aviso:acc_off:${cancel}`]), 0);
    const alerta = await A.db.one("SELECT * FROM platform_audit WHERE action = 'tenant.purge.alert' AND target_id = 'acc_off' ORDER BY created_at DESC LIMIT 1");
    assert.equal(JSON.parse(alerta.meta_json).motivo, "aviso_nao_enviado");
    // A exportacao obrigatoria entra na fila uma vez so, mesmo com o aviso pendente.
    await avisarExclusao(A.db, { agora: AGORA, enfileirar, mailer: null, env: {}, log: {} });
    assert.equal(fila.filter((f) => f.nome === "tenant.export").length, 1);
    // Sem o aviso, o real nao entra na fila (so o ensaio).
    fila.length = 0;
    await agendarPurges(A.db, { agora: em(7), enfileirar, env: {}, log: {} });
    assert.deepEqual(fila.map((f) => f.dados.dryRun), [true]);
    // E-mail que falha tambem nao conta.
    const quebrado = { sendEmail: async () => { throw new Error("smtp fora"); } };
    assert.equal(await avisarExclusao(A.db, { agora: AGORA, enfileirar, mailer: quebrado, env: {}, log: {} }), 0);
    // Com o e-mail saindo, conta e libera o real no dia seguinte.
    assert.equal(await avisarExclusao(A.db, { agora: AGORA, enfileirar, mailer, env: {}, log: {} }), 1);
    fila.length = 0;
    await agendarPurges(A.db, { agora: em(7), enfileirar, env: {}, log: {} });
    assert.deepEqual(fila.map((f) => f.dados.dryRun), [false]);
  } finally {
    await A.db.run("UPDATE accounts SET cancelled_at = ? WHERE id = 'acc_off'", [CANCELADA]);
    await A.db.run("DELETE FROM billing_events WHERE event_id LIKE 'cron:%'");
    await A.db.run("DELETE FROM email_outbox WHERE template = 'aviso-exclusao'");
  }
});

test("revisao M10y, I-3: exportacao grande demais nao libera o purge; adia e alerta a plataforma (a exportacao continua obrigatoria)", async () => {
  const antes = await retrato();
  for (const c of ["cli_off_1", "cli_off_2"]) {
    await A.db.run("INSERT INTO tenant_exports (id, account_id, clinic_id, status, origin, reason, error, created_at) VALUES (?, 'acc_off', ?, 'failed', 'offboarding', 'x', ?, ?)", [
      `exp_grande_${c}`,
      c,
      "EXPORT_TOO_LARGE: pacote estimado em 2 GiB",
      AGORA.toISOString(),
    ]);
  }
  try {
    const fila = [];
    const r = await purgarConta(
      A.db,
      { storage, mailer, agora: em(1), env: {}, log: {}, enfileirar: async (n, d, o) => fila.push({ n, d, o }) },
      { accountId: "acc_off", dryRun: false, cancelledAt: CANCELADA },
    );
    assert.equal(r.adiado, "exportacao_grande_demais");
    assert.deepEqual(fila.map((f) => f.n), [QUEUES.TENANT_PURGE], "reagenda; nao pede outra exportacao que falharia igual");
    assert.deepEqual(await retrato(), antes);
    const alerta = await A.db.one("SELECT * FROM platform_audit WHERE action = 'tenant.purge.alert' AND target_id = 'acc_off' ORDER BY created_at DESC LIMIT 1");
    assert.equal(JSON.parse(alerta.meta_json).motivo, "exportacao_grande_demais");
  } finally {
    await A.db.run("DELETE FROM tenant_exports WHERE id LIKE 'exp_grande_%'");
  }
});

test("sem a exportacao obrigatoria: pede a exportacao na fila e adia o purge por 72 h", async () => {
  const antes = await retrato();
  const fila = [];
  const r = await purgarConta(
    A.db,
    { storage, mailer, agora: AGORA, env: {}, log: {}, jobId: "job-1", enfileirar: async (n, d, o) => fila.push({ n, d, o }) },
    { accountId: "acc_off", dryRun: false, cancelledAt: CANCELADA },
  );
  assert.equal(r.adiado, "exportacao_obrigatoria");
  assert.deepEqual(fila.map((f) => f.n), [QUEUES.TENANT_EXPORT, QUEUES.TENANT_PURGE]);
  assert.equal(fila[0].o.singletonKey, "tenant.export:acc_off", "a exportacao roda na fila dela, uma por conta");
  assert.equal(fila[0].d.origem, "offboarding");
  assert.equal(fila[1].d.dryRun, false);
  assert.equal(fila[1].o.startAfter.toISOString(), new Date(AGORA.getTime() + 72 * 3600 * 1000).toISOString());
  // O worker roda a exportacao.
  const g = await exportarConta(A.db, { storage, mailer, agora: AGORA, log: {}, jobId: "job-exp-1" }, fila[0].d);
  assert.equal(g.prontos, 2);
  const exps = await A.db.all("SELECT status, origin FROM tenant_exports WHERE account_id = 'acc_off'");
  assert.deepEqual(exps.map((e) => [e.status, e.origin]), [["ready", "offboarding"], ["ready", "offboarding"]]);
  assert.equal(await contar("SELECT COUNT(*) AS n FROM email_outbox WHERE template = 'exportacao-pronta' AND to_email = 'dono-acc_off@off.test' AND account_id = 'acc_off'"), 2);
  const depois = await retrato();
  assert.deepEqual({ ...depois, arquivos: depois.arquivos - 2 }, antes, "so os 2 pacotes novos no storage; nada apagado");
});

test("sem fila (script): o purge gera a exportacao ali mesmo e adia", async () => {
  await A.db.run("UPDATE accounts SET status = 'cancelled', cancelled_at = ? WHERE id = 'acc_viva'", [CANCELADA]);
  try {
    const r = await purgarConta(A.db, { storage, mailer, agora: AGORA, env: {}, log: {} }, { accountId: "acc_viva", dryRun: false, cancelledAt: CANCELADA });
    assert.equal(r.adiado, "exportacao_obrigatoria");
    assert.equal(await contar("SELECT COUNT(*) AS n FROM tenant_exports WHERE account_id = 'acc_viva' AND status = 'ready'"), 1);
  } finally {
    await A.db.run("UPDATE accounts SET status = 'active', cancelled_at = NULL WHERE id = 'acc_viva'");
    for (const e of await A.db.all("SELECT storage_key FROM tenant_exports WHERE account_id = 'acc_viva' AND storage_key IS NOT NULL")) await storage.del(e.storage_key);
    await A.db.run("DELETE FROM tenant_exports WHERE account_id = 'acc_viva'");
  }
});

test("revisao M10y, I-2: exportacao pendente ha menos de 2 h adia o purge real", async () => {
  const antes = await retrato();
  const quando = em(3);
  await A.db.run("INSERT INTO tenant_exports (id, account_id, clinic_id, status, origin, reason, created_at) VALUES ('exp_rodando', 'acc_off', 'cli_off_1', 'pending', 'owner', 'x', ?)", [
    new Date(quando.getTime() - 3600_000).toISOString(),
  ]);
  try {
    const fila = [];
    const r = await purgarConta(
      A.db,
      { storage, mailer, agora: quando, env: {}, log: {}, enfileirar: async (n, d, o) => fila.push({ n, d, o }) },
      { accountId: "acc_off", dryRun: false, cancelledAt: CANCELADA },
    );
    assert.equal(r.adiado, "exportacao_em_andamento");
    assert.deepEqual(fila.map((f) => f.n), [QUEUES.TENANT_PURGE]);
    assert.ok(fila[0].o.startAfter.getTime() > quando.getTime());
    assert.deepEqual(await retrato(), antes);
    assert.equal((await A.db.one("SELECT purge_started_at FROM accounts WHERE id = 'acc_off'")).purge_started_at, null);
  } finally {
    await A.db.run("DELETE FROM tenant_exports WHERE id = 'exp_rodando'");
  }
});

test("purge real: apaga clinicas, usuarios so delas e o storage; mantem faturamento minimo, exportacoes e auditoria; conta nao volta", async () => {
  await A.db.run("INSERT INTO email_outbox (id, to_email, template, subject, payload_json, status, created_at, account_id) VALUES ('eml_outra_conta', 'dono-acc_off@off.test', 'somente-leitura', 'x', '{}', 'sent', ?, 'acc_viva')", [CANCELADA]);
  const r = await purgarConta(A.db, { storage, mailer, agora: em(3), env: {}, log: {} }, { accountId: "acc_off", dryRun: false, cancelledAt: CANCELADA });
  assert.equal(r.purgada, true, JSON.stringify(r));
  assert.equal(r.apagado.clinicas, 2);
  assert.equal(r.apagado.usuarios, 2);
  assert.equal(r.apagado.objetos, 6, "4 arquivos + 2 pacotes");
  assert.deepEqual(await retrato(), { clinicas: 0, pacientes: 0, usuarios: (await contar("SELECT COUNT(*) AS n FROM users")), arquivos: 0 });
  assert.equal(await contar("SELECT COUNT(*) AS n FROM users WHERE id IN (?, ?)", [ids.dono, ids.membro]), 0);
  assert.equal(await contar("SELECT COUNT(*) AS n FROM users WHERE id = ?", [ids.multi]), 1, "membro de outra conta fica");
  assert.equal(await contar("SELECT COUNT(*) AS n FROM clinic_members WHERE user_id = ?", [ids.multi]), 1);
  assert.equal(await contar("SELECT COUNT(*) AS n FROM audit_log WHERE clinic_id IN ('cli_off_1', 'cli_off_2')"), 0);
  assert.equal(await contar("SELECT COUNT(*) AS n FROM email_outbox WHERE to_email = 'dono-acc_off@off.test' AND (account_id IS NULL OR account_id = 'acc_off')"), 0);
  assert.equal(await contar("SELECT COUNT(*) AS n FROM email_outbox WHERE id = 'eml_outra_conta'"), 1, "e-mail de outra conta para o mesmo endereco fica (menor 5)");
  // A outra conta nao foi tocada.
  assert.equal(await contar("SELECT COUNT(*) AS n FROM patients WHERE clinic_id = 'cli_viva'"), 1);
  assert.equal((await storage.list(prefixoDaClinica("cli_viva"))).length, 2);
  // O que fica: conta (purged_at), assinatura, eventos sem payload, exportacoes `purged`, auditoria.
  const conta = await A.db.one("SELECT * FROM accounts WHERE id = 'acc_off'");
  assert.equal(conta.purged_at, em(3).toISOString());
  assert.equal(conta.owner_user_id, null);
  assert.equal(await contar("SELECT COUNT(*) AS n FROM subscriptions WHERE account_id = 'acc_off'"), 1);
  assert.equal((await A.db.one("SELECT payload_json FROM billing_events WHERE id = 'bev_acc_off'")).payload_json, '{"redacted":true}');
  assert.deepEqual(
    (await A.db.all("SELECT status, storage_key FROM tenant_exports WHERE account_id = 'acc_off'")).map((e) => [e.status, e.storage_key]),
    [["purged", null], ["purged", null]],
  );
  const aud = await A.db.one("SELECT meta_json FROM platform_audit WHERE action = 'tenant.purge' AND target_id = 'acc_off'");
  assert.equal(JSON.parse(aud.meta_json).apagado.clinicas, 2);
  assert.ok(await A.db.one("SELECT 1 AS x FROM platform_audit WHERE action = 'tenant.purge.dry_run' AND target_id = 'acc_off'"), "auditoria anterior fica");

  // De novo: nada a fazer. Superadmin nao reativa nem troca o status.
  assert.deepEqual(await purgarConta(A.db, { storage, agora: em(4), env: {}, log: {} }, { accountId: "acc_off", dryRun: false }), { jaApagada: true, dryRun: false });
  const re = await A.http("POST", "/api/platform/accounts/acc_off/reactivate", { cookie: admin.cookie, body: { reason: "cliente voltou" } });
  assert.equal(re.status, 409);
  assert.equal(re.json.code, "PURGE_IN_PROGRESS");
  const st = await A.http("POST", "/api/platform/accounts/acc_off/billing-status", { cookie: admin.cookie, body: { reason: "cliente voltou", status: "active" } });
  assert.equal(st.status, 409);
  const ex = await A.http("POST", "/api/platform/accounts/acc_off/export", { cookie: admin.cookie, body: { reason: "pedido" } });
  assert.equal(ex.status, 409);
  assert.equal(ex.json.code, "ACCOUNT_PURGING");
  // Pacote pedido no meio do purge nao e gerado.
  assert.equal((await exportarConta(A.db, { storage, log: {} }, { accountId: "acc_off" })).prontos, 0);
});

test("tenant.purge pela fila: o handler do worker roda o ensaio e devolve o relatorio", async () => {
  await A.db.run("UPDATE accounts SET status = 'cancelled', cancelled_at = ? WHERE id = 'acc_viva'", [new Date(Date.now() - 100 * DIA).toISOString()]);
  try {
    const id = await A.jobs.enqueue(QUEUES.TENANT_PURGE, { accountId: "acc_viva", dryRun: true });
    await A.jobs.drain({ queues: [QUEUES.TENANT_PURGE], timeoutMs: 30_000 });
    const job = await A.jobs.getJob(QUEUES.TENANT_PURGE, id);
    assert.equal(job?.state, "completed");
    assert.equal(job?.output?.dryRun, true);
    assert.equal(job?.output?.relatorio?.clinicas?.[0]?.id, "cli_viva");
    assert.equal(await contar("SELECT COUNT(*) AS n FROM clinics WHERE id = 'cli_viva'"), 1);
  } finally {
    await A.db.run("UPDATE accounts SET status = 'active', cancelled_at = NULL WHERE id = 'acc_viva'");
  }
});

test("revisao M10y, I-2 e menor 4: pacote gravado depois do purge e apagado pela propria exportacao; chave invalida na lista nao derruba o purge", async () => {
  const dono = await montarConta("acc_cor", ["cli_cor"]);
  assert.ok(dono);
  // Exportacao obrigatoria pronta (o purge pode seguir).
  assert.equal((await exportarConta(A.db, { storage, agora: AGORA, log: {}, jobId: "job-cor" }, { accountId: "acc_cor" })).prontos, 1);
  // Um pedido que ficou rodando (mais de 2 h: nao segura o purge) com o put preso.
  await A.db.run("INSERT INTO tenant_exports (id, account_id, clinic_id, status, origin, reason, created_at) VALUES ('exp_preso', 'acc_cor', 'cli_cor', 'pending', 'owner', 'x', ?)", [
    new Date(AGORA.getTime() - 3 * 3600_000).toISOString(),
  ]);
  let soltar;
  const solto = new Promise((ok) => (soltar = ok));
  let chegou;
  const chegouNoPut = new Promise((ok) => (chegou = ok));
  const preso = {
    ...storage,
    put: async (key, buf, opts) => {
      if (key.includes("/exports/exp_preso")) {
        chegou();
        await solto;
      }
      return storage.put(key, buf, opts);
    },
  };
  const gerando = exportarConta(A.db, { storage: preso, agora: AGORA, log: {} }, { accountId: "acc_cor", exportIds: ["exp_preso"] });
  await chegouNoPut;
  const torto = { ...storage, list: async (p) => [...(await storage.list(p)), { key: `${p}../cli_viva/exames/exm.pdf`, size: 1 }] };
  const r = await purgarConta(A.db, { storage: torto, agora: AGORA, env: {}, log: {} }, { accountId: "acc_cor", dryRun: false, cancelledAt: CANCELADA });
  assert.equal(r.purgada, true, JSON.stringify(r));
  soltar();
  await gerando;
  assert.deepEqual(await storage.list(prefixoDaClinica("cli_cor")), [], "nenhum objeto da clinica apagada");
  assert.equal((await storage.list(prefixoDaClinica("cli_viva"))).length, 2, "a chave torta nao apagou nada de outra clinica");
  assert.equal((await A.db.one("SELECT status FROM tenant_exports WHERE id = 'exp_preso'")).status, "purged");
});
