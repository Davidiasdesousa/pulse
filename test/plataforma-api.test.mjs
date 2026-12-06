// M6-T7: API do superadmin (permissao, efeito e auditoria por rota).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { inserirClinica } from "./helpers/contas.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

let A, dono, suporte, cMembro;
const DIA = 86_400_000;

before(async () => {
  A = await subirApp("plat-api");
  dono = await A.superadmin("dono-plat@pulso.app", "owner");
  suporte = await A.superadmin("suporte-plat@pulso.app", "support");
  const membro = await A.criarUsuario("membro-plat@clinica.com");
  await A.criarClinicaComDono("cli_m", membro);
  cMembro = await A.login("membro-plat@clinica.com");

  // Contas de exemplo: em teste vencendo em 3 dias, em teste vencendo em 10, ativa.
  const agora = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const ana = await A.criarUsuario("ana@sol.com", { nome: "Ana Sol" });
  await A.criarClinicaComDono("cli_sol", ana, { accountId: "acc_sol" });
  await A.db.run("UPDATE accounts SET name = 'Clínica Sol', status = 'trial', trial_ends_at = ? WHERE id = 'acc_sol'", [iso(agora + 3 * DIA)]);
  await inserirClinica(A.db, { id: "cli_sol2", name: "Sol Filial", accountId: "acc_sol" });
  const beto = await A.criarUsuario("beto@lua.com");
  await A.criarClinicaComDono("cli_lua", beto, { accountId: "acc_lua" });
  await A.db.run("UPDATE accounts SET name = 'Lua 100%', status = 'trial', trial_ends_at = ? WHERE id = 'acc_lua'", [iso(agora + 10 * DIA)]);
  const caio = await A.criarUsuario("caio@mar.com");
  await A.criarClinicaComDono("cli_mar", caio, { accountId: "acc_mar" });
  await A.db.run("UPDATE accounts SET name = 'Mar', status = 'active', plan_id = 'essencial' WHERE id = 'acc_mar'");
  // Paciente com dado clinico: nunca aparece no superadmin.
  await A.db.run(
    `INSERT INTO patients (id, clinic_id, name, phone, notes, allergies, created_at, updated_at)
     VALUES ('pac_sol', 'cli_sol', 'Paciente Secreto', '11999990000', 'nota clinica secreta', 'dipirona', ?, ?)`,
    [iso(agora), iso(agora)],
  );
});
after(async () => {
  await A?.fechar();
});

const get = (url, cookie = dono.cookie) => A.http("GET", url, { cookie });
const post = (url, body, cookie = dono.cookie) => A.http("POST", url, { cookie, body });
const ultimaAuditoria = (action) => A.db.one("SELECT * FROM platform_audit WHERE action = ? ORDER BY created_at DESC, id DESC LIMIT 1", [action]);

const ROTAS = [
  ["GET", "/api/platform/overview"],
  ["GET", "/api/platform/accounts"],
  ["GET", "/api/platform/accounts/acc_sol"],
  ["POST", "/api/platform/accounts/acc_sol/suspend"],
  ["POST", "/api/platform/accounts/acc_sol/reactivate"],
  ["POST", "/api/platform/accounts/acc_sol/extend-trial"],
  ["POST", "/api/platform/accounts/acc_sol/change-plan"],
  ["PUT", "/api/platform/accounts/acc_sol/overrides"],
  ["GET", "/api/platform/audit"],
  ["GET", "/api/platform/system"],
];

test("permissao: sem login 401, membro de clinica 403 e sessao sem 2FA 401 em todas as rotas", async () => {
  const semMfa = await A.login("dono-plat@pulso.app");
  for (const [m, url] of ROTAS) {
    const body = m === "GET" ? undefined : { reason: "teste" };
    assert.equal((await A.http(m, url, { body })).status, 401, `${m} ${url} sem login`);
    const r = await A.http(m, url, { cookie: cMembro, body });
    assert.equal(r.status, 403, `${m} ${url} membro`);
    assert.equal(r.json.code, "PLATFORM_FORBIDDEN");
    assert.equal((await A.http(m, url, { cookie: semMfa, body })).status, 401, `${m} ${url} sem 2FA`);
  }
  assert.equal(await A.db.one("SELECT 1 AS x FROM accounts WHERE id = 'acc_sol' AND status <> 'trial'"), undefined, "nada mudou");
});

test("suporte le tudo mas nao muda conta (403)", async () => {
  for (const [m, url] of ROTAS) {
    const r = await A.http(m, url, { cookie: suporte.cookie, body: m === "GET" ? undefined : { reason: "tentativa do suporte", days: 3 } });
    if (m === "GET") assert.equal(r.status, 200, url);
    else {
      assert.equal(r.status, 403, url);
      assert.equal(r.json.code, "PLATFORM_ROLE_FORBIDDEN");
    }
  }
});

test("overview: contas por status, testes vencendo em 7 dias, MRR pendente da M7; auditado", async () => {
  const r = await get("/api/platform/overview");
  assert.equal(r.status, 200);
  assert.ok(r.json.accounts.byStatus.trial >= 2);
  assert.ok(r.json.accounts.byStatus.active >= 1);
  const ids = r.json.trialsEndingSoon.map((c) => c.id);
  assert.ok(ids.includes("acc_sol"));
  assert.ok(!ids.includes("acc_lua"), "10 dias: fora da janela");
  assert.deepEqual(r.json.mrr, { cents: 0, accounts: 1 }, "acc_mar ativa no essencial (preco 0, Q6)");
  assert.equal((await ultimaAuditoria("view.overview")).admin_user_id, dono.userId);
});

test("lista de contas: busca por nome, e-mail do dono e clinica; filtro de status; curinga escapado", async () => {
  const q = async (s) => (await get(`/api/platform/accounts?${s}`)).json;
  assert.deepEqual((await q("q=sol")).items.map((c) => c.id), ["acc_sol"]);
  assert.deepEqual((await q("q=beto%40lua")).items.map((c) => c.id), ["acc_lua"]);
  assert.deepEqual((await q("q=filial")).items.map((c) => c.id), ["acc_sol"], "pela clinica");
  assert.deepEqual((await q("q=100%25")).items.map((c) => c.id), ["acc_lua"], "o % e literal");
  assert.equal((await q("q=%25")).items.length, 1, "% sozinho nao casa tudo");
  const sol = (await q("q=sol")).items[0];
  assert.equal(sol.clinics, 2);
  assert.equal(sol.owner.email, "ana@sol.com");
  assert.ok((await q("status=active")).items.every((c) => c.status === "active"));
  assert.equal((await get("/api/platform/accounts?status=xyz")).status, 400);
  const p = await q("page=1");
  assert.equal(p.pageSize, 25);
  assert.ok(p.total >= 4);
  assert.ok(await ultimaAuditoria("view.accounts"));
});

test("detalhe da conta: clinicas com uso (so contagens), assinatura, overrides; sem dado clinico", async () => {
  const r = await get("/api/platform/accounts/acc_sol");
  assert.equal(r.status, 200);
  assert.equal(r.json.account.name, "Clínica Sol");
  assert.equal(r.json.clinics.length, 2);
  const sol = r.json.clinics.find((c) => c.id === "cli_sol");
  assert.equal(sol.usage.patients, 1);
  assert.equal(sol.usage.members, 1);
  assert.equal(r.json.subscription.status, "trial");
  assert.deepEqual(r.json.overrides, { features: {}, limits: {} });
  const texto = JSON.stringify(r.json);
  for (const proibido of ["Paciente Secreto", "nota clinica secreta", "dipirona", "11999990000"]) assert.ok(!texto.includes(proibido), proibido);
  assert.equal((await ultimaAuditoria("view.account")).target_id, "acc_sol");
  assert.equal((await get("/api/platform/accounts/nao-existe")).status, 404);
});

test("suspender e reativar: motivo obrigatorio, efeito e auditoria com o motivo", async () => {
  const semMotivo = await post("/api/platform/accounts/acc_sol/suspend", {});
  assert.equal(semMotivo.status, 400);
  assert.equal(semMotivo.json.code, "REASON_REQUIRED");
  const r = await post("/api/platform/accounts/acc_sol/suspend", { reason: "chargeback no cartão" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.account.status, "suspended");
  assert.equal((await A.db.one("SELECT status FROM accounts WHERE id = 'acc_sol'")).status, "suspended");
  const a = await ultimaAuditoria("account.suspend");
  assert.deepEqual([a.target_type, a.target_id, a.reason, a.admin_user_id], ["account", "acc_sol", "chargeback no cartão", dono.userId]);
  assert.deepEqual(JSON.parse(a.meta_json), { de: "trial" });
  assert.equal((await post("/api/platform/accounts/acc_sol/suspend", { reason: "de novo" })).status, 409);

  // O teste ainda vale e nao ha plano: volta para trial.
  const re = await post("/api/platform/accounts/acc_sol/reactivate", { reason: "resolvido com o cliente" });
  assert.equal(re.status, 200);
  assert.equal(re.json.account.status, "trial");
  assert.deepEqual(JSON.parse((await ultimaAuditoria("account.reactivate")).meta_json), { de: "suspended", para: "trial" });
  assert.equal((await post("/api/platform/accounts/acc_sol/reactivate", { reason: "nada a fazer" })).status, 409);
  assert.equal((await post("/api/platform/accounts/nao-existe/suspend", { reason: "xyz" })).status, 404);

  // Com plano e assinatura viva no Asaas: reativar ativa.
  const agoraIso = new Date().toISOString();
  await A.db.run(
    "INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at) VALUES ('sub_mar', 'acc_mar', 'essencial', 'active', 'sub_asaas_mar', ?, ?)",
    [agoraIso, agoraIso],
  );
  await post("/api/platform/accounts/acc_mar/suspend", { reason: "teste de plano" });
  assert.equal((await post("/api/platform/accounts/acc_mar/reactivate", { reason: "pagou" })).json.account.status, "active");
});

test("reativar ou forcar active sem assinatura viva: volta para teste de 7 dias (revisao M11, contas M1)", async () => {
  const dona = await A.criarUsuario("dona@vento.com");
  await A.criarClinicaComDono("cli_vento", dona, { accountId: "acc_vento" });
  const agoraIso = new Date().toISOString();
  // Cancelada, com a assinatura do Asaas ja cancelada: nada mais a cobraria.
  await A.db.run("UPDATE accounts SET status = 'cancelled', plan_id = 'essencial', cancelled_at = ? WHERE id = 'acc_vento'", [agoraIso]);
  await A.db.run(
    "INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at) VALUES ('sub_vento', 'acc_vento', 'essencial', 'cancelled', 'sub_asaas_vento', ?, ?)",
    [agoraIso, agoraIso],
  );
  const antes = Date.now();
  const re = await post("/api/platform/accounts/acc_vento/reactivate", { reason: "cliente voltou" });
  assert.equal(re.status, 200, JSON.stringify(re.json));
  assert.equal(re.json.account.status, "trial");
  const fim = new Date((await A.db.one("SELECT trial_ends_at FROM accounts WHERE id = 'acc_vento'")).trial_ends_at).getTime();
  assert.ok(Math.abs(fim - (antes + 7 * DIA)) < 60_000, "prazo de 7 dias");
  const meta = JSON.parse((await ultimaAuditoria("account.reactivate")).meta_json);
  assert.equal(meta.para, "trial");
  assert.equal(meta.semAssinatura, true);
  assert.ok(meta.trialEndsAt);

  // Forcar active sem assinatura viva: tambem teste de 7 dias, e a resposta diz.
  await A.db.run("UPDATE accounts SET status = 'read_only', trial_ends_at = ? WHERE id = 'acc_vento'", [new Date(antes - DIA).toISOString()]);
  const f = await post("/api/platform/accounts/acc_vento/billing-status", { status: "active", reason: "teste manual" });
  assert.equal(f.status, 200, JSON.stringify(f.json));
  assert.equal(f.json.status, "trial");
  assert.ok(f.json.trialEndsAt);
  assert.equal((await A.db.one("SELECT status FROM accounts WHERE id = 'acc_vento'")).status, "trial");
  const aud = JSON.parse((await ultimaAuditoria("account.billing_status")).meta_json);
  assert.deepEqual([aud.pedido, aud.para, aud.semAssinatura], ["active", "trial", true]);

  // Com assinatura viva, forcar active ativa.
  await A.db.run("UPDATE subscriptions SET status = 'active' WHERE id = 'sub_vento'");
  await A.db.run("UPDATE accounts SET status = 'suspended' WHERE id = 'acc_vento'");
  const g = await post("/api/platform/accounts/acc_vento/billing-status", { status: "active", reason: "pagou" });
  assert.equal(g.json.status, "active");
});

test("estender teste: dias validos, soma a partir do fim atual, tira do somente leitura; auditado", async () => {
  assert.equal((await post("/api/platform/accounts/acc_lua/extend-trial", { reason: "pediu mais prazo", days: 0 })).status, 400);
  assert.equal((await post("/api/platform/accounts/acc_lua/extend-trial", { reason: "pediu mais prazo", days: 91 })).status, 400);
  const antes = (await A.db.one("SELECT trial_ends_at FROM accounts WHERE id = 'acc_lua'")).trial_ends_at;
  const r = await post("/api/platform/accounts/acc_lua/extend-trial", { reason: "pediu mais prazo", days: 7 });
  assert.equal(r.status, 200);
  assert.equal(new Date(r.json.account.trialEndsAt).getTime() - new Date(antes).getTime(), 7 * DIA);
  const a = await ultimaAuditoria("account.extend_trial");
  assert.equal(a.reason, "pediu mais prazo");
  assert.equal(JSON.parse(a.meta_json).dias, 7);

  await A.db.run("UPDATE accounts SET status = 'read_only', trial_ends_at = ? WHERE id = 'acc_lua'", [new Date(Date.now() - DIA).toISOString()]);
  const ro = await post("/api/platform/accounts/acc_lua/extend-trial", { reason: "segunda chance", days: 5 });
  assert.equal(ro.json.account.status, "trial");
  const dias = (new Date(ro.json.account.trialEndsAt).getTime() - Date.now()) / DIA;
  assert.ok(dias > 4.9 && dias <= 5, "a partir de hoje, nao do fim vencido");
  assert.equal((await post("/api/platform/accounts/acc_mar/extend-trial", { reason: "conta paga", days: 5 })).status, 409);
});

test("trocar plano: id valido, efeito e auditoria de/para", async () => {
  assert.equal((await post("/api/platform/accounts/acc_mar/change-plan", { reason: "upgrade", planId: "Plano Bom!" })).status, 400);
  const r = await post("/api/platform/accounts/acc_mar/change-plan", { reason: "upgrade pedido", planId: "profissional" });
  assert.equal(r.status, 200);
  assert.equal(r.json.account.planId, "profissional");
  assert.deepEqual(JSON.parse((await ultimaAuditoria("account.change_plan")).meta_json), { de: "essencial", para: "profissional" });
  assert.equal((await post("/api/platform/accounts/acc_mar/change-plan", { reason: "de novo", planId: "profissional" })).status, 409);
});

test("overrides: recursos e limites validados, gravados e auditados", async () => {
  const put = (body) => A.http("PUT", "/api/platform/accounts/acc_sol/overrides", { cookie: dono.cookie, body });
  assert.equal((await put({ reason: "x" })).status, 400, "motivo curto");
  assert.equal((await put({ reason: "liberar", limits: { inventado: 3 } })).status, 400);
  assert.equal((await put({ reason: "liberar", limits: { clinics: -1 } })).status, 400);
  assert.equal((await put({ reason: "liberar", features: { ia: "sim" } })).status, 400);
  const r = await put({ reason: "cliente piloto", features: { ia: true, site: false }, limits: { clinics: 5, members: null } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const det = await get("/api/platform/accounts/acc_sol");
  assert.deepEqual(det.json.overrides, { features: { ia: true, site: false }, limits: { clinics: 5 } });
  const meta = JSON.parse((await ultimaAuditoria("account.overrides")).meta_json);
  assert.deepEqual(meta.para, { features: { ia: true, site: false }, limits: { clinics: 5 } });
  // O historico da conta mostra as acoes.
  const acoes = det.json.events.map((e) => e.action);
  for (const a of ["account.overrides", "account.suspend", "account.reactivate"]) assert.ok(acoes.includes(a), a);
});

test("auditoria: lista com filtro por acao e alvo, com o nome do admin", async () => {
  const r = await get("/api/platform/audit?action=account.&targetId=acc_sol");
  assert.equal(r.status, 200);
  assert.ok(r.json.items.length >= 3);
  assert.ok(r.json.items.every((e) => e.action.startsWith("account.") && e.targetId === "acc_sol"));
  assert.equal(r.json.items[0].admin.email, "dono-plat@pulso.app");
  assert.ok(await ultimaAuditoria("view.audit"));
});

test("sistema: filas do pg-boss (com as de falhas), Evolution sem configurar, e-mails e suporte ativo", async () => {
  const r = await get("/api/platform/system");
  assert.equal(r.status, 200);
  const filas = new Map(r.json.queues.queues.map((q) => [q.name, q]));
  for (const nome of ["wa.inbound", "webhook.deliver", "sus.sync", "email.send", "billing.daily", "domains.sync", "tenant.purge"]) assert.ok(filas.has(nome), nome);
  assert.equal(typeof filas.get("wa.inbound").dead, "number", "wa.inbound tem fila de falhas");
  assert.equal(filas.get("sus.sync").dead, null);
  for (const q of filas.values()) for (const k of ["pending", "active", "failed"]) assert.equal(typeof q[k], "number", `${q.name}.${k}`);
  // Sem PULSO_EVOLUTION_URL e sem clinica no gerenciado: indisponivel, com o motivo.
  assert.equal(r.json.evolution.instances, null);
  assert.match(r.json.evolution.reason, /Evolution/);
  assert.equal(typeof r.json.email.failed, "number");
  assert.ok(Array.isArray(r.json.activeSupportSessions));
  assert.ok(await ultimaAuditoria("view.system"));
});
