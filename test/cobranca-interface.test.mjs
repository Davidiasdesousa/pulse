// M7-T8 (servidor da interface da cobranca): site publico fora do ar com a conta em somente
// leitura, status para as faixas, e a pagina Cobranca do superadmin (painel e forcar status).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";

const DIA = 86_400_000;
let A, dono, suporte, cookie;
const iso = (ms) => new Date(ms).toISOString();
const conta = (set, params = []) =>
  A.db.run(`UPDATE accounts SET status = 'active', plan_id = NULL, trial_ends_at = NULL, grace_until = NULL, features_override_json = '{}' WHERE id = 'acc_ui'`).then(() =>
    set ? A.db.run(`UPDATE accounts SET ${set} WHERE id = 'acc_ui'`, params) : null,
  );

before(async () => {
  A = await subirApp("cobranca-interface");
  dono = await A.superadmin("dono-cob@pulso.app", "owner");
  suporte = await A.superadmin("suporte-cob@pulso.app", "support");
  const dona = await A.criarUsuario("dona@interface.com");
  await A.criarClinicaComDono("cli_ui", dona, { accountId: "acc_ui" });
  await A.db.run("UPDATE clinics SET slug = 'clinica-ui' WHERE id = 'cli_ui'");
  cookie = await A.login("dona@interface.com");
});
after(async () => {
  await A?.fechar();
});

test("site publico: no ar com a conta ativa, em teste ou na carencia; fora do ar (503) em somente leitura, suspensa, cancelada ou sem o recurso site", async () => {
  const agora = Date.now();
  const casos = [
    ["ativa", "", [], 200],
    ["teste valendo", "status = 'trial', trial_ends_at = ?", [iso(agora + 5 * DIA)], 200],
    ["na carencia", "status = 'overdue', grace_until = ?", [iso(agora + 2 * DIA)], 200],
    ["teste vencido", "status = 'trial', trial_ends_at = ?", [iso(agora - 1000)], 503],
    ["carencia vencida", "status = 'overdue', grace_until = ?", [iso(agora - 1000)], 503],
    ["read_only", "status = 'read_only'", [], 503],
    ["suspensa", "status = 'suspended'", [], 503],
    ["cancelada", "status = 'cancelled'", [], 503],
    ["plano sem site", "features_override_json = ?", [JSON.stringify({ site: false })], 503],
  ];
  for (const [nome, set, params, esperado] of casos) {
    await conta(set, params);
    for (const [m, url, body] of [
      ["GET", "/api/public/clinic/clinica-ui"],
      ["GET", "/api/public/CLINIC/clinica-ui/"],
      ["GET", "/api/public/clinic/clinica-ui/slots"],
      ["POST", "/api/public/clinic/clinica-ui/book", {}],
    ]) {
      const r = await A.http(m, url, { body });
      if (esperado === 503) {
        assert.equal(r.status, 503, `${nome}: ${m} ${url}`);
        assert.equal(r.json.code, "CLINIC_UNAVAILABLE");
        assert.equal(r.json.clinic.slug, "clinica-ui");
      } else {
        assert.notEqual(r.status, 503, `${nome}: ${m} ${url} (${JSON.stringify(r.json).slice(0, 120)})`);
      }
    }
  }
  // Rotas fora do site (lista e clinica inexistente) seguem o router publico.
  await conta("status = 'read_only'");
  assert.equal((await A.http("GET", "/api/public/clinics")).status, 200);
  // No SaaS a lista de todas as clinicas nao e publica (revisao M7b, Minor 7).
  process.env.PULSO_SAAS = "1";
  try {
    assert.equal((await A.http("GET", "/api/public/clinics")).status, 404);
  } finally {
    delete process.env.PULSO_SAAS;
  }
  assert.equal((await A.http("GET", "/api/public/clinic/nao-existe")).status, 404);
  await conta("");
});

test("status para as faixas: somente leitura com o motivo; o painel continua lendo", async () => {
  await conta("status = 'overdue', grace_until = ?", [iso(Date.now() - 1000)]);
  const r = await A.http("GET", "/api/admin/billing/status", { cookie });
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.billing, r.json.readOnly, r.json.readOnlyReason, r.json.isOwner], [true, true, "grace_expired", true]);
  assert.equal((await A.http("GET", "/api/admin/patients", { cookie })).status, 200);
  assert.equal((await A.http("POST", "/api/admin/patients", { cookie, body: { name: "X", phone: "11999990000" } })).json.code, "ACCOUNT_READ_ONLY");
  await conta("");
});

test("superadmin: painel da cobranca (todo admin, auditado) e forcar status (so o dono, com motivo)", async () => {
  await conta("status = 'overdue', grace_until = ?", [iso(Date.now() + DIA)]);
  const p = await A.http("GET", "/api/platform/billing", { cookie: suporte.cookie });
  assert.equal(p.status, 200, JSON.stringify(p.json));
  assert.ok(p.json.counts.overdue >= 1);
  assert.ok(p.json.attention.some((c) => c.id === "acc_ui"));
  assert.equal(typeof p.json.asaas.configured, "boolean");
  assert.ok(await A.db.one("SELECT 1 AS x FROM platform_audit WHERE action = 'view.billing' AND admin_user_id = ?", [suporte.userId]));

  const forcar = (c, body) => A.http("POST", "/api/platform/accounts/acc_ui/billing-status", { cookie: c, body });
  assert.equal((await forcar(suporte.cookie, { status: "read_only", reason: "teste manual" })).status, 403);
  assert.equal((await forcar(dono.cookie, { status: "read_only" })).json.code, "REASON_REQUIRED");
  assert.equal((await forcar(dono.cookie, { status: "inventado", reason: "teste manual" })).json.code, "INVALID_STATUS");
  // Atrasada com a carencia ja vencida (dias negativos): o painel fica somente leitura.
  await conta("");
  const r = await forcar(dono.cookie, { status: "overdue", reason: "teste manual por status", graceDays: -1 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const st = await A.http("GET", "/api/admin/billing/status", { cookie });
  assert.deepEqual([st.json.status, st.json.readOnly, st.json.readOnlyReason], ["overdue", true, "grace_expired"]);
  assert.equal((await forcar(dono.cookie, { status: "overdue", reason: "de novo" })).json.code, "SAME_STATUS");
  const aud = await A.db.one("SELECT reason, meta_json FROM platform_audit WHERE action = 'account.billing_status' AND target_id = 'acc_ui' ORDER BY created_at DESC LIMIT 1");
  assert.equal(aud.reason, "teste manual por status");
  assert.deepEqual([JSON.parse(aud.meta_json).de, JSON.parse(aud.meta_json).para], ["active", "overdue"]);
  // Revisao M8 (I-3): forcar active zera a lista de cobrancas em atraso (senao o proximo PAGO de
  // outra cobranca nao reativaria a conta).
  await A.db.run("UPDATE accounts SET overdue_payment_ids = '[\"pay_velha\"]' WHERE id = 'acc_ui'");
  assert.equal((await forcar(dono.cookie, { status: "active", reason: "resolvido com o cliente" })).status, 200);
  assert.equal((await A.db.one("SELECT overdue_payment_ids FROM accounts WHERE id = 'acc_ui'")).overdue_payment_ids, "[]");
  // Reativar (suspensa -> ativa) tambem zera.
  await A.db.run("UPDATE accounts SET status = 'suspended', plan_id = 'essencial', overdue_payment_ids = '[\"pay_velha\"]' WHERE id = 'acc_ui'");
  assert.equal((await A.http("POST", "/api/platform/accounts/acc_ui/reactivate", { cookie: dono.cookie, body: { reason: "resolvido" } })).status, 200);
  assert.equal((await A.db.one("SELECT overdue_payment_ids FROM accounts WHERE id = 'acc_ui'")).overdue_payment_ids, "[]");
  await conta("");
});

test("acoes antigas do superadmin (suspender) pegam a trava billing-account antes da linha (revisao M7b, Minor 8)", async () => {
  const dono = await A.superadmin("dono-trava@pulso.app", "owner");
  await conta("");
  let soltar;
  const segurando = new Promise((r) => (soltar = r));
  let travou;
  const travado = new Promise((r) => (travou = r));
  const tx = A.db.tx(async (t) => {
    await t.one("SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?)) AS ok", ["billing-account", "acc_ui"]);
    travou();
    await segurando;
  });
  await travado;
  let terminou = false;
  const pedido = A.http("POST", "/api/platform/accounts/acc_ui/suspend", { cookie: dono.cookie, body: { reason: "teste da trava" } }).then((r) => {
    terminou = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 400));
  const terminouAntes = terminou;
  soltar();
  await tx;
  assert.equal(terminouAntes, false, "esperou a trava da cobranca");
  assert.equal((await pedido).status, 200);
  assert.equal((await A.db.one("SELECT status FROM accounts WHERE id = 'acc_ui'")).status, "suspended");
  await conta("");
});
