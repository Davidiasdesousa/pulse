// M7-T2: direitos da conta (plano + overrides + status), requireFeature e enforceWriteAccess,
// fail-closed. Testes por status, por recurso desligado, por somente leitura e por erro interno.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { conferirDireitos, enforceWriteAccess, getEntitlements, negacaoPorDireitos, requireFeature } from "../server/billing/entitlements.mjs";
import { featureDaRota, featuresDaRota } from "../server/billing/feature-map.mjs";
import { FEATURES } from "../server/billing/catalogo.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

let A, cookie;
const DIA = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const conta = (set, params = []) => A.db.run(`UPDATE accounts SET ${set} WHERE id = 'acc_dir'`, params);
const resetConta = () =>
  conta("status = 'active', plan_id = NULL, trial_ends_at = NULL, grace_until = NULL, features_override_json = '{}', limits_override_json = '{}'");

before(async () => {
  A = await subirApp("direitos");
  const dona = await A.criarUsuario("dona@direitos.com");
  await A.criarClinicaComDono("cli_dir", dona, { accountId: "acc_dir" });
  cookie = await A.login("dona@direitos.com");
});
after(async () => {
  await A?.fechar();
});

const novoPaciente = (i) => A.http("POST", "/api/admin/patients", { cookie, body: { name: `Paciente ${i}`, phone: `1199999${String(i).padStart(4, "0")}` } });
const listar = () => A.http("GET", "/api/admin/patients", { cookie });

test("getEntitlements: plano + overrides; sem plano fora do SaaS e irrestrito; no SaaS usa o plano padrao", async () => {
  await resetConta();
  let e = await getEntitlements(A.db, "acc_dir", { env: {} });
  assert.deepEqual([...e.features].sort(), [...FEATURES].sort());
  assert.deepEqual(e.limits, {});
  assert.equal(e.planId, null);

  e = await getEntitlements(A.db, "acc_dir", { env: { PULSO_SAAS: "1" } });
  assert.equal(e.planId, "agencia");
  assert.equal(e.limits.clinics, 10);
  e = await getEntitlements(A.db, "acc_dir", { env: { PULSO_SAAS: "1", PULSO_PLANO_PADRAO: "essencial" } });
  assert.equal(e.limits.clinics, 1);

  await conta("plan_id = 'essencial', features_override_json = ?, limits_override_json = ?", [
    JSON.stringify({ relatorios: true, whatsapp: false, inventado: true }),
    JSON.stringify({ clinics: 4 }),
  ]);
  e = await getEntitlements(A.db, "acc_dir", { env: {} });
  assert.ok(e.features.has("relatorios"), "override liga");
  assert.ok(!e.features.has("whatsapp"), "override desliga");
  assert.ok(!e.features.has("inventado"));
  assert.deepEqual([e.limits.clinics, e.limits.professionals], [4, 2], "override troca so o limite pedido");
});

test("getEntitlements por status: o que e somente leitura", async () => {
  const agora = Date.now();
  const casos = [
    ["status = 'trial', trial_ends_at = ?", [iso(agora + 5 * DIA)], false, null],
    ["status = 'trial', trial_ends_at = ?", [iso(agora - 1000)], true, "trial_expired"],
    ["status = 'active'", [], false, null],
    ["status = 'overdue', grace_until = ?", [iso(agora + 3 * DIA)], false, null],
    ["status = 'overdue', grace_until = ?", [iso(agora - 1000)], true, "grace_expired"],
    ["status = 'read_only'", [], true, "read_only"],
    ["status = 'suspended'", [], true, "suspended"],
    ["status = 'cancelled'", [], true, "cancelled"],
  ];
  for (const [set, params, readOnly, motivo] of casos) {
    await resetConta();
    await conta(set, params);
    const e = await getEntitlements(A.db, "acc_dir", { env: {} });
    assert.deepEqual([e.readOnly, e.readOnlyReason], [readOnly, motivo], set);
  }
});

test("revisao M7a: no SaaS, trial sem trial_ends_at e overdue sem grace_until contam como vencidos", async () => {
  const casos = [
    ["status = 'trial', trial_ends_at = NULL", "trial_expired"],
    ["status = 'trial', trial_ends_at = 'lixo'", "trial_expired"],
    ["status = 'overdue', grace_until = NULL", "grace_expired"],
  ];
  for (const [set, motivo] of casos) {
    await resetConta();
    await conta(set);
    const saasEnv = await getEntitlements(A.db, "acc_dir", { env: { PULSO_SAAS: "1" } });
    assert.deepEqual([saasEnv.readOnly, saasEnv.readOnlyReason], [true, motivo], set);
    const fora = await getEntitlements(A.db, "acc_dir", { env: {} });
    assert.equal(fora.readOnly, false, `${set} fora do SaaS`);
  }
  await resetConta();
});

test("getEntitlements falha (para quem chama negar) em conta inexistente, plano sumido e JSON quebrado", async () => {
  await resetConta();
  await assert.rejects(getEntitlements(A.db, "acc_nao_existe", { env: {} }));
  await assert.rejects(getEntitlements(A.db, "", { env: {} }));
  await assert.rejects(getEntitlements(A.db, "acc_dir", { env: { PULSO_SAAS: "1", PULSO_PLANO_PADRAO: "plano-sumido" } }));
  await conta("features_override_json = '{quebrado'");
  await assert.rejects(getEntitlements(A.db, "acc_dir", { env: {} }));
  await resetConta();
});

test("HTTP por status: POST da 423 ACCOUNT_READ_ONLY em somente leitura e passa nos outros; GET sempre 200", async () => {
  const agora = Date.now();
  const casos = [
    ["trial", "status = 'trial', trial_ends_at = ?", [iso(agora + 5 * DIA)], 201],
    ["trial vencido", "status = 'trial', trial_ends_at = ?", [iso(agora - 1000)], 423],
    ["active", "status = 'active'", [], 201],
    ["overdue (na carencia)", "status = 'overdue', grace_until = ?", [iso(agora + 3 * DIA)], 201],
    ["overdue (carencia vencida)", "status = 'overdue', grace_until = ?", [iso(agora - 1000)], 423],
    ["read_only", "status = 'read_only'", [], 423],
    ["suspended", "status = 'suspended'", [], 423],
    ["cancelled", "status = 'cancelled'", [], 423],
  ];
  let i = 0;
  for (const [nome, set, params, esperado] of casos) {
    await resetConta();
    await conta(set, params);
    const r = await novoPaciente((i += 1));
    assert.equal(r.status, esperado, `${nome}: ${JSON.stringify(r.json)}`);
    if (esperado === 423) assert.equal(r.json.code, "ACCOUNT_READ_ONLY", nome);
    assert.equal((await listar()).status, 200, `${nome}: GET`);
    // PATCH e DELETE tambem.
    if (esperado === 423) assert.equal((await A.http("DELETE", "/api/admin/patients/qualquer", { cookie })).status, 423, `${nome}: DELETE`);
  }
  // A rota de cobranca (M7-T5) fica livre em somente leitura: pagar destrava a conta.
  await conta("status = 'read_only'");
  assert.notEqual((await A.http("POST", "/api/admin/billing/checkout", { cookie, body: {} })).status, 423);
  // /api/auth nao passa pelos direitos (sair, trocar senha).
  assert.equal((await A.http("POST", "/api/auth/logout-all", { cookie, body: {} })).status, 200);
  cookie = await A.login("dona@direitos.com");
  await resetConta();
});

test("recurso fora do plano: 403 FEATURE_NOT_IN_PLAN; o override do superadmin libera", async () => {
  await resetConta();
  await conta("plan_id = 'essencial'");
  const r = await A.http("GET", "/api/admin/reports/month", { cookie });
  assert.equal(r.status, 403);
  assert.deepEqual([r.json.code, r.json.feature], ["FEATURE_NOT_IN_PLAN", "relatorios"]);
  assert.equal((await A.http("GET", "/api/admin/agency/clinics", { cookie })).status, 200, "listar clinicas nao e Modo Agencia");
  assert.equal((await A.http("POST", "/api/admin/agency/clinics", { cookie, body: { name: "Filial" } })).json.code, "FEATURE_NOT_IN_PLAN");
  assert.equal((await A.http("GET", "/api/admin/contracts/payers", { cookie })).json.code !== "FEATURE_NOT_IN_PLAN", true, "convenios da agenda");
  await conta("features_override_json = ?", [JSON.stringify({ relatorios: true })]);
  assert.equal((await A.http("GET", "/api/admin/reports/month", { cookie })).status, 200);
  await resetConta();
});

test("revisao M7a I1: caixa, barra final e // nao contornam o mapa de recursos (HTTP)", async () => {
  await resetConta();
  await conta("plan_id = 'essencial'");
  const variantes = [
    ["GET", "/api/admin/Recovery", "crm"],
    ["GET", "/api/admin/RECOVERY", "crm"],
    ["GET", "/api/admin/recovery/", "crm"],
    ["GET", "/api/admin/Reports/month", "relatorios"],
    ["GET", "/api/admin/whatsapp/AI/settings", "ia"],
    ["GET", "/api/admin/API-KEYS", "api"],
    ["POST", "/api/admin/whatsapp/conversations/xyz/ai/", "ia"],
    ["POST", "/api/admin/whatsapp/conversations/xyz/AI-DRAFT", "ia"],
    ["POST", "/api/admin/Recovery/actions", "crm"],
  ];
  for (const [m, p, f] of variantes) {
    const r = await A.http(m, p, { cookie, body: m === "GET" ? undefined : {} });
    assert.equal(r.status, 403, `${m} ${p}: ${JSON.stringify(r.json)}`);
    assert.deepEqual([r.json.code, r.json.feature], ["FEATURE_NOT_IN_PLAN", f], `${m} ${p}`);
  }
  const k = await A.http("POST", "/api/admin/api-keys", { cookie: cookie, body: { name: "x" } });
  assert.equal(k.json.code, "FEATURE_NOT_IN_PLAN");
  await resetConta();
});

test("revisao M7a: conta alvo em somente leitura nao ganha clinica pedida de uma clinica ativa de outra conta", async () => {
  const d2 = await A.criarUsuario("dona2@direitos.com");
  await A.criarClinicaComDono("cli_ro", d2, { accountId: "acc_ro" });
  await A.db.run("UPDATE accounts SET status = 'read_only' WHERE id = 'acc_ro'");
  const outro = await A.criarUsuario("outro@direitos.com");
  await A.criarClinicaComDono("cli_x", outro, { accountId: "acc_x" });
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, 'cli_x', 'admin', ?)", [d2, iso(Date.now())]);
  const c2 = await A.login("dona2@direitos.com");
  const criar = (clinica, extra = {}) =>
    A.http("POST", "/api/admin/agency/clinics", { cookie: c2, body: { name: "Nova", ...extra }, headers: { "X-Clinic-Id": clinica } });
  assert.equal((await criar("cli_ro")).json.code, "ACCOUNT_READ_ONLY", "direto");
  const via = await criar("cli_x", { accountId: "acc_ro" });
  assert.equal(via.status, 423, JSON.stringify(via.json));
  assert.equal(via.json.code, "ACCOUNT_READ_ONLY");
  // Conta alvo ativa sem Modo Agencia no plano: 403.
  await A.db.run("UPDATE accounts SET status = 'active', plan_id = 'essencial' WHERE id = 'acc_ro'");
  const semAgencia = await criar("cli_x", { accountId: "acc_ro" });
  assert.deepEqual([semAgencia.status, semAgencia.json.code], [403, "FEATURE_NOT_IN_PLAN"]);
  const n = await A.db.one("SELECT COUNT(*) AS n FROM clinics WHERE account_id = 'acc_ro'");
  assert.equal(Number(n.n), 1);
});

test("erro interno ao ler os direitos nega (503), leitura inclusive", async () => {
  await resetConta();
  await conta("features_override_json = '{quebrado'");
  const r = await listar();
  assert.equal(r.status, 503);
  assert.equal(r.json.code, "ENTITLEMENTS_UNAVAILABLE");
  assert.equal((await novoPaciente(99)).status, 503);
  await resetConta();
  assert.equal((await listar()).status, 200);
});

test("API v1 por chave: recurso api e somente leitura valem tambem", async () => {
  await resetConta();
  const k = await A.http("POST", "/api/admin/api-keys", { cookie, body: { name: "Integracao" } });
  assert.equal(k.status, 201, JSON.stringify(k.json));
  const v1 = (m, body) => A.http(m, "/api/v1/patients", { headers: { Authorization: `Bearer ${k.json.apiKey}` }, body });
  assert.equal((await v1("GET")).status, 200);
  await conta("plan_id = 'essencial'");
  assert.equal((await v1("GET")).json.code, "FEATURE_NOT_IN_PLAN");
  // Plano com `api` e sem `crm`/`financeiro`: a chave nao le recuperacao nem financeiro (revisao M7a).
  await conta("plan_id = 'profissional', features_override_json = ?", [JSON.stringify({ crm: false, financeiro: false })]);
  const auth = { Authorization: `Bearer ${k.json.apiKey}` };
  assert.equal((await A.http("GET", "/api/v1/clinic", { headers: auth })).status, 200);
  for (const [url, f] of [["/api/v1/recovery", "crm"], ["/api/v1/finance/summary", "financeiro"]]) {
    const r = await A.http("GET", url, { headers: auth });
    assert.deepEqual([r.status, r.json.code, r.json.feature], [403, "FEATURE_NOT_IN_PLAN", f], url);
  }
  await conta("features_override_json = '{}'");
  await conta("plan_id = 'profissional', status = 'read_only'");
  assert.equal((await v1("GET")).status, 200);
  const w = await v1("POST", { name: "Via API", phone: "11988887777" });
  assert.equal(w.status, 423);
  assert.equal(w.json.code, "ACCOUNT_READ_ONLY");
  await resetConta();
});

test("middlewares soltos: enforceWriteAccess e requireFeature negam quando nao conseguem ler os direitos", async () => {
  const resp = () => {
    const r = { code: 0, body: null, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; } };
    return r;
  };
  const explode = async () => {
    throw new Error("banco fora");
  };
  let passou = false;
  const r1 = resp();
  await enforceWriteAccess(A.db, { obter: explode })({ clinic: { account_id: "acc_dir" }, method: "GET", originalUrl: "/api/admin/x" }, r1, () => (passou = true));
  assert.deepEqual([passou, r1.code, r1.body.code], [false, 503, "ENTITLEMENTS_UNAVAILABLE"]);
  const r2 = resp();
  await enforceWriteAccess(A.db)({ method: "POST", originalUrl: "/api/admin/x" }, r2, () => (passou = true));
  assert.deepEqual([passou, r2.code], [false, 503], "sem clinica resolvida nega");
  const r3 = resp();
  requireFeature("ia")({}, r3, () => (passou = true));
  assert.deepEqual([passou, r3.code], [false, 503], "ninguem leu os direitos: nega");
  const r4 = resp();
  requireFeature("ia")({ entitlements: { features: new Set(["agenda"]) } }, r4, () => (passou = true));
  assert.deepEqual([passou, r4.code, r4.body.code], [false, 403, "FEATURE_NOT_IN_PLAN"]);
  requireFeature("ia")({ entitlements: { features: new Set(["ia"]) } }, resp(), () => (passou = true));
  assert.equal(passou, true);
  // Clinica sem conta: so fora do SaaS segue sem restricao.
  assert.equal(await conferirDireitos(A.db, { clinic: {}, method: "POST", originalUrl: "/api/admin/x" }, { env: {} }), null);
  assert.equal((await conferirDireitos(A.db, { clinic: {}, method: "GET", originalUrl: "/api/admin/x" }, { env: { PULSO_SAAS: "1" } })).status, 503);
});

test("mapa rota -> recurso", () => {
  const casos = [
    ["/api/admin/whatsapp/ai/settings", "PUT", "ia"],
    ["/api/admin/whatsapp/conversations/c1/ai-draft", "POST", "ia"],
    ["/api/admin/whatsapp/conversations/c1/messages", "GET", "whatsapp"],
    ["/api/admin/whatsapp/status", "GET", "whatsapp"],
    ["/api/admin/finance/transactions", "GET", "financeiro"],
    ["/api/admin/caixa/hoje", "GET", "financeiro"],
    ["/api/admin/contracts", "GET", "contratos"],
    ["/api/admin/contracts/payers", "GET", null],
    ["/api/admin/agency/clinics", "GET", null],
    ["/api/admin/agency/clinics/clone", "POST", "agencia"],
    ["/api/admin/api-keys", "POST", "api"],
    ["/api/v1/patients", "GET", "api"],
    // D13: o prontuario fora do plano so barra a escrita.
    ["/api/admin/patients/p1/notes", "GET", null],
    ["/api/admin/patients/p1/notes", "POST", "prontuario"],
    ["/api/admin/exames/e1/arquivo", "GET", null],
    ["/api/admin/anexos", "POST", "prontuario"],
    ["/api/admin/patients/p1/problemas", "PATCH", "prontuario"],
    ["/api/admin/patients/p1", "GET", null],
    ["/api/admin/recovery", "GET", "crm"],
    ["/api/admin/sus/search", "GET", "sus"],
    ["/api/admin/reports/month?x=1", "GET", "relatorios"],
    ["/api/admin/studio/services", "GET", null],
    // I1: normalizacao (caixa, barra final, //).
    ["/api/admin/Recovery", "GET", "crm"],
    ["/api/admin/whatsapp/AI", "GET", "ia"],
    ["/api/admin/API-KEYS", "GET", "api"],
    ["/api/admin/whatsapp/conversations/c1/ai/", "POST", "ia"],
    ["/API/V1/patients", "GET", "api"],
    ["/api/admin//recovery//", "GET", "crm"],
    ["/api/admin/Contracts/Payers/", "GET", null],
    ["/api/admin/contracts/payersx", "GET", "contratos"],
    // Revisao M7a (minors): rotas de outro modulo dentro de /whatsapp, propostas e API v1.
    ["/api/admin/whatsapp/simulador", "POST", "ia"],
    ["/api/admin/whatsapp/recovery-send", "POST", "crm"],
    ["/api/admin/whatsapp/conversations/c1/pix", "POST", "financeiro"],
    ["/api/admin/proposals", "GET", "crm"],
    ["/api/admin/proposals/p1", "PATCH", "crm"],
    ["/api/admin/patients/p1/proposals", "POST", "crm"],
    ["/api/v1/recovery", "GET", "crm"],
    ["/api/v1/finance/summary", "GET", "financeiro"],
    ["/api/v1/pix/charge", "POST", "financeiro"],
    ["/api/v1/appointments", "GET", "agenda"],
  ];
  for (const [p, m, f] of casos) assert.equal(featureDaRota(p, m), f, `${m} ${p}`);
  assert.deepEqual(featuresDaRota("/api/v1/finance/summary"), ["api", "financeiro"]);
  assert.deepEqual(featuresDaRota("/api/v1/clinic"), ["api"]);
  assert.deepEqual(featuresDaRota("/api/admin/studio"), []);
  // Revisao M11 (contas I1): o assistente de IA do atendimento e do recurso `ia` (alem da recepcao).
  assert.deepEqual(featuresDaRota("/api/admin/fila/apt_1/ia", "POST"), ["recepcao", "ia"]);
  assert.deepEqual(featuresDaRota("/api/admin/fila/ia-medico", "GET"), ["recepcao", "ia"]);
  assert.deepEqual(featuresDaRota("/API/admin/Fila/apt_1/IA/", "POST"), ["recepcao", "ia"]);
  assert.deepEqual(featuresDaRota("/api/admin/fila/apt_1", "GET"), ["recepcao"]);
  assert.deepEqual(featuresDaRota("/api/admin/fila/apt_1/iax", "POST"), ["recepcao"]);
  assert.equal(negacaoPorDireitos({ features: new Set(["recepcao"]), readOnly: false, status: "active" }, { method: "POST", path: "/api/admin/fila/apt_1/ia" })?.body?.code, "FEATURE_NOT_IN_PLAN");
  const ent = { features: new Set(["agenda"]), readOnly: true, readOnlyReason: "read_only", status: "read_only" };
  assert.equal(negacaoPorDireitos(ent, { method: "OPTIONS", path: "/api/admin/patients" }), null);
  assert.equal(negacaoPorDireitos(ent, { method: "POST", path: "/api/admin/billing/checkout" }), null);
  assert.equal(negacaoPorDireitos(ent, { method: "POST", path: "/API/admin/Billing/checkout/" }), null);
  // Revisao M7b (Minor 5): a isencao nao colapsa `//` (normalizar a mais liberaria a mais).
  assert.equal(negacaoPorDireitos(ent, { method: "POST", path: "/api/admin//billing/checkout" })?.status, 423);
  assert.equal(negacaoPorDireitos(ent, { method: "POST", path: "//api/admin/billing" })?.status, 423);
});
