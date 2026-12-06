// M7-T1: catalogo de planos (seed da Q6), CRUD em /api/platform/plans e regra de que plano com
// assinatura ativa (ou em uso) nao se apaga, so se desativa.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { PLANOS_SEED } from "../server/billing/catalogo.mjs";
import { validarPlanoPadrao } from "../server/billing/planos.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

let A, dono, suporte;
const agora = () => new Date().toISOString();

before(async () => {
  A = await subirApp("planos");
  dono = await A.superadmin("dono-planos@pulso.app", "owner");
  suporte = await A.superadmin("suporte-planos@pulso.app", "support");
  const ana = await A.criarUsuario("ana@planos.com");
  await A.criarClinicaComDono("cli_pl", ana, { accountId: "acc_pl" });
});
after(async () => {
  await A?.fechar();
});

const req = (m, url, body, cookie = dono.cookie) => A.http(m, url, { cookie, body });
const NOVO = { reason: "plano de teste", code: "clinica-plus", name: "Clínica Plus", priceCents: 19900, billingInterval: "month", features: ["agenda", "site"], limits: { clinics: 2, members: null } };

test("seed: os 3 planos placeholder da Q6, preco 0, com recursos e limites", async () => {
  const r = await req("GET", "/api/platform/plans", undefined, suporte.cookie);
  assert.equal(r.status, 200);
  const porId = Object.fromEntries(r.json.items.map((p) => [p.id, p]));
  for (const p of PLANOS_SEED) {
    const x = porId[p.id];
    assert.ok(x, p.id);
    assert.deepEqual([x.code, x.name, x.priceCents, x.billingInterval, x.active, x.public], [p.code, p.name, 0, "month", true, true]);
    assert.deepEqual(x.features, p.features);
    assert.deepEqual(x.limits, p.limits);
  }
  assert.deepEqual(r.json.items.slice(0, 3).map((p) => p.id), ["essencial", "profissional", "agencia"], "ordem de venda");
  assert.ok(await A.db.one("SELECT 1 AS x FROM platform_audit WHERE action = 'view.plans' AND admin_user_id = ?", [suporte.userId]));
});

test("criar: so o dono da plataforma, com motivo e dados validos; codigo unico", async () => {
  assert.equal((await req("POST", "/api/platform/plans", NOVO, suporte.cookie)).status, 403);
  assert.equal((await req("POST", "/api/platform/plans", { ...NOVO, reason: "" })).json.code, "REASON_REQUIRED");
  for (const ruim of [
    { code: "Com Espaco" },
    { name: "" },
    { priceCents: -1 },
    { priceCents: 1.5 },
    { billingInterval: "week" },
    { features: ["teleporte"] },
    { features: "agenda" },
    { limits: { clinicas: 1 } },
    { limits: { clinics: -1 } },
    { active: "sim" },
  ]) {
    const r = await req("POST", "/api/platform/plans", { ...NOVO, ...ruim });
    assert.equal(r.status, 400, JSON.stringify(ruim));
    assert.equal(r.json.code, "INVALID_PLAN");
  }
  const r = await req("POST", "/api/platform/plans", NOVO);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.plan.id, "clinica-plus");
  assert.deepEqual(r.json.plan.features, ["site", "agenda"], "na ordem canonica");
  assert.deepEqual(r.json.plan.limits, { clinics: 2 }, "limite nulo = sem limite");
  assert.equal((await req("POST", "/api/platform/plans", NOVO)).json.code, "PLAN_CODE_TAKEN");
  const a = await A.db.one("SELECT * FROM platform_audit WHERE action = 'plan.create' AND target_id = 'clinica-plus'");
  assert.equal(a.reason, "plano de teste");
});

test("editar: preco, recursos, limites e desativar; o codigo nao muda", async () => {
  assert.equal((await req("PUT", "/api/platform/plans/clinica-plus", { reason: "x1x", name: "Y" }, suporte.cookie)).status, 403);
  assert.equal((await req("PUT", "/api/platform/plans/nao-existe", { reason: "ajuste", name: "Y" })).status, 404);
  assert.equal((await req("PUT", "/api/platform/plans/clinica-plus", { reason: "ajuste", code: "outro" })).status, 400);
  assert.equal((await req("PUT", "/api/platform/plans/clinica-plus", { reason: "ajuste" })).status, 400, "nada para mudar");
  const r = await req("PUT", "/api/platform/plans/clinica-plus", {
    reason: "reajuste anual",
    priceCents: 24900,
    billingInterval: "year",
    features: ["agenda", "whatsapp"],
    limits: { clinics: 3, storage_mb: 500 },
    active: false,
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(
    [r.json.plan.priceCents, r.json.plan.billingInterval, r.json.plan.features, r.json.plan.limits, r.json.plan.active, r.json.plan.code],
    [24900, "year", ["agenda", "whatsapp"], { clinics: 3, storage_mb: 500 }, false, "clinica-plus"],
  );
  const a = await A.db.one("SELECT meta_json FROM platform_audit WHERE action = 'plan.update' AND target_id = 'clinica-plus'");
  assert.equal(JSON.parse(a.meta_json).de.price_cents, 19900);
});

test("apagar: plano com assinatura ativa so desativa (409); em uso por conta tambem; sem uso apaga", async () => {
  await req("POST", "/api/platform/plans", { ...NOVO, code: "com-assinatura", name: "Com assinatura" });
  await req("POST", "/api/platform/plans", { ...NOVO, code: "sem-uso", name: "Sem uso" });
  await A.db.run(
    "INSERT INTO subscriptions (id, account_id, plan_id, status, created_at, updated_at) VALUES ('sub_pl', 'acc_pl', 'com-assinatura', 'active', ?, ?)",
    [agora(), agora()],
  );
  assert.equal((await req("DELETE", "/api/platform/plans/com-assinatura", { reason: "limpeza" }, suporte.cookie)).status, 403);
  assert.equal((await req("DELETE", "/api/platform/plans/com-assinatura", {})).json.code, "REASON_REQUIRED");
  const r = await req("DELETE", "/api/platform/plans/com-assinatura", { reason: "limpeza" });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "PLAN_HAS_ACTIVE_SUBSCRIPTION");
  assert.ok(await A.db.one("SELECT 1 AS x FROM plans WHERE id = 'com-assinatura'"), "continua no catalogo");
  // O caminho e desativar.
  const d = await req("PUT", "/api/platform/plans/com-assinatura", { reason: "sai de venda", active: false });
  assert.equal(d.json.plan.active, false);
  assert.equal(d.json.plan.activeSubscriptions, 1);
  // Assinatura cancelada (historico) ainda segura o plano.
  await A.db.run("UPDATE subscriptions SET status = 'cancelled' WHERE id = 'sub_pl'");
  assert.equal((await req("DELETE", "/api/platform/plans/com-assinatura", { reason: "limpeza" })).json.code, "PLAN_IN_USE");
  // Conta no plano tambem.
  await A.db.run("UPDATE accounts SET plan_id = 'essencial' WHERE id = 'acc_pl'");
  assert.equal((await req("DELETE", "/api/platform/plans/essencial", { reason: "limpeza" })).json.code, "PLAN_IN_USE");
  // Sem uso: apaga, auditado.
  assert.equal((await req("DELETE", "/api/platform/plans/sem-uso", { reason: "criado por engano" })).status, 200);
  assert.equal(await A.db.one("SELECT 1 AS x FROM plans WHERE id = 'sem-uso'"), undefined);
  assert.ok(await A.db.one("SELECT 1 AS x FROM platform_audit WHERE action = 'plan.delete' AND target_id = 'sem-uso'"));
  assert.equal((await req("DELETE", "/api/platform/plans/sem-uso", { reason: "de novo" })).status, 404);
});

test("trocar plano da conta valida no catalogo; MRR soma o preco mensal das contas ativas", async () => {
  const nao = await req("POST", "/api/platform/accounts/acc_pl/change-plan", { reason: "upgrade", planId: "nao-existe" });
  assert.equal(nao.status, 404);
  assert.equal(nao.json.code, "PLAN_NOT_FOUND");
  await req("POST", "/api/platform/plans", { ...NOVO, code: "mensal-100", name: "Mensal 100", priceCents: 10000 });
  await req("POST", "/api/platform/plans", { ...NOVO, code: "anual-1200", name: "Anual 1200", priceCents: 120000, billingInterval: "year" });
  const r = await req("POST", "/api/platform/accounts/acc_pl/change-plan", { reason: "upgrade", planId: "mensal-100" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await A.db.run("UPDATE accounts SET status = 'active' WHERE id = 'acc_pl'");
  const b = await A.criarUsuario("beto@planos.com");
  await A.criarClinicaComDono("cli_pl2", b, { accountId: "acc_pl2" });
  await A.db.run("UPDATE accounts SET status = 'overdue', plan_id = 'anual-1200' WHERE id = 'acc_pl2'");
  const c = await A.criarUsuario("caio@planos.com");
  await A.criarClinicaComDono("cli_pl3", c, { accountId: "acc_pl3" });
  await A.db.run("UPDATE accounts SET status = 'trial', plan_id = 'mensal-100' WHERE id = 'acc_pl3'");
  const ov = await req("GET", "/api/platform/overview");
  assert.equal(ov.status, 200);
  assert.deepEqual(ov.json.mrr, { cents: 10000 + 10000, accounts: 2 }, "trial fora; anual / 12");
});

test("revisao M7a I5: o plano padrao nao se apaga (409) e o boot do SaaS exige que ele exista", async () => {
  await A.db.run("UPDATE accounts SET plan_id = 'essencial' WHERE plan_id = 'agencia'");
  const r = await req("DELETE", "/api/platform/plans/agencia", { reason: "limpeza" });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "PLAN_IS_DEFAULT");
  assert.ok(await A.db.one("SELECT id FROM plans WHERE id = 'agencia'"));
  await validarPlanoPadrao(A.db, { PULSO_SAAS: "1" });
  await validarPlanoPadrao(A.db, { PULSO_SAAS: "0", PULSO_PLANO_PADRAO: "sumido" });
  await assert.rejects(validarPlanoPadrao(A.db, { PULSO_SAAS: "1", PULSO_PLANO_PADRAO: "sumido" }), /PULSO_PLANO_PADRAO=sumido/);
});
