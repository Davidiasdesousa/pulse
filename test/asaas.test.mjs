// M7-T4: cliente do Asaas contra um servidor falso (sem rede externa).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ASAAS_URLS, AsaasError, asaasConfigurado, avisoChaveAmbiente, centavosParaReais, cicloDoPlano, createAsaasClient } from "../server/billing/asaas.mjs";

const CHAVE = "$aact_chave_de_teste_123";
let servidor;
let base;
/** Pedidos recebidos e a proxima resposta (por metodo + caminho). */
const recebidos = [];
let respostas = {};

before(async () => {
  servidor = http.createServer((req, res) => {
    let corpo = "";
    req.on("data", (c) => (corpo += c));
    req.on("end", () => {
      const u = new URL(req.url, "http://x");
      recebidos.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, body: corpo ? JSON.parse(corpo) : null });
      const r = respostas[`${req.method} ${u.pathname}`] || { status: 404, body: { errors: [{ code: "not_found", description: "Rota falsa" }] } };
      if (r.atraso) return setTimeout(() => res.end(), r.atraso);
      if (r.corpoTravado) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"id":');
        return; // o corpo nunca termina
      }
      if (r.html) {
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end("<html>proxy</html>");
      }
      res.writeHead(r.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise((r) => servidor.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${servidor.address().port}/v3`;
});
after(() => new Promise((r) => {
  servidor.closeAllConnections?.(); // o teste do corpo travado deixa uma conexao aberta
  servidor.close(r);
}));

const cliente = (extra = {}) => createAsaasClient({ apiKey: CHAVE, baseUrl: base, env: {}, ...extra });
const ultimo = () => recebidos[recebidos.length - 1];

test("ambiente: sandbox por padrao, production pela env, URLs oficiais; ambiente invalido recusa", () => {
  assert.deepEqual(ASAAS_URLS, { sandbox: "https://api-sandbox.asaas.com/v3", production: "https://api.asaas.com/v3" });
  assert.equal(createAsaasClient({ env: { ASAAS_API_KEY: "x" } }).baseUrl, ASAAS_URLS.sandbox);
  assert.equal(createAsaasClient({ env: { ASAAS_API_KEY: "x", ASAAS_ENV: "production" } }).baseUrl, ASAAS_URLS.production);
  assert.throws(() => createAsaasClient({ env: { ASAAS_ENV: "prod" } }), (e) => e instanceof AsaasError && e.code === "ASAAS_ENV_INVALID");
  assert.equal(asaasConfigurado({}), false);
  assert.equal(asaasConfigurado({ ASAAS_API_KEY: "k" }), true);
  assert.equal(asaasConfigurado({ ASAAS_API_KEY: "k", ASAAS_ENV: "qa" }), false);
});

test("createCustomer: POST /customers com access_token, User-Agent e JSON; so campos conhecidos", async () => {
  respostas["POST /v3/customers"] = { status: 200, body: { object: "customer", id: "cus_000005219613", name: "Clínica Sol" } };
  const r = await cliente().createCustomer({ name: " Clínica Sol ", email: "ana@sol.com", cpfCnpj: "12345678909", externalReference: "acc_sol", extra: "nao vai" });
  assert.equal(r.id, "cus_000005219613");
  const p = ultimo();
  assert.equal(p.method, "POST");
  assert.equal(p.path, "/v3/customers");
  assert.equal(p.headers.access_token, CHAVE);
  assert.match(p.headers["user-agent"], /BioLeitura/);
  assert.match(p.headers["content-type"], /application\/json/);
  assert.deepEqual(p.body, { name: "Clínica Sol", email: "ana@sol.com", cpfCnpj: "12345678909", externalReference: "acc_sol" });
  await assert.rejects(cliente().createCustomer({ name: "  " }), (e) => e.code === "INVALID_CUSTOMER");
});

test("createSubscription: billingType UNDEFINED, valor em reais, ciclo e referencia da conta", async () => {
  respostas["POST /v3/subscriptions"] = { status: 200, body: { object: "subscription", id: "sub_VXJBYgP2u0eO", status: "ACTIVE" } };
  const r = await cliente().createSubscription({
    customer: "cus_000005219613",
    valueCents: 19990,
    nextDueDate: "2026-12-20",
    cycle: cicloDoPlano("month"),
    description: "Bio Leitura - Profissional",
    externalReference: "acc_sol",
    callback: { successUrl: "https://app.bioleitura.test/admin/conta", autoRedirect: true },
  });
  assert.equal(r.id, "sub_VXJBYgP2u0eO");
  assert.deepEqual(ultimo().body, {
    customer: "cus_000005219613",
    billingType: "UNDEFINED",
    value: 199.9,
    nextDueDate: "2026-12-20",
    cycle: "MONTHLY",
    description: "Bio Leitura - Profissional",
    externalReference: "acc_sol",
    callback: { successUrl: "https://app.bioleitura.test/admin/conta", autoRedirect: true },
  });
  assert.equal(cicloDoPlano("year"), "YEARLY");
  await assert.rejects(cliente().createSubscription({ customer: "cus_1", valueCents: 100, nextDueDate: "20/12/2026" }), (e) => e.code === "INVALID_DATE");
  await assert.rejects(cliente().createSubscription({ customer: "cus_1", valueCents: 1.5, nextDueDate: "2026-12-20" }), (e) => e.code === "INVALID_VALUE");
  await assert.rejects(cliente().createSubscription({ customer: "../x", valueCents: 100, nextDueDate: "2026-12-20" }), (e) => e.code === "INVALID_ID");
  await assert.rejects(
    cliente().createSubscription({ customer: "cus_1", valueCents: 100, nextDueDate: "2026-12-20", billingType: "DINHEIRO" }),
    (e) => e.code === "INVALID_BILLING_TYPE",
  );
});

test("updateSubscription: PUT /subscriptions/:id com o valor novo e updatePendingPayments", async () => {
  respostas["PUT /v3/subscriptions/sub_VXJBYgP2u0eO"] = { status: 200, body: { id: "sub_VXJBYgP2u0eO", value: 299 } };
  await cliente().updateSubscription("sub_VXJBYgP2u0eO", { valueCents: 29900, description: "Agência", updatePendingPayments: true });
  const p = ultimo();
  assert.deepEqual([p.method, p.path], ["PUT", "/v3/subscriptions/sub_VXJBYgP2u0eO"]);
  assert.deepEqual(p.body, { value: 299, description: "Agência", updatePendingPayments: true });
  await assert.rejects(cliente().updateSubscription("sub_VXJBYgP2u0eO", {}), (e) => e.code === "EMPTY_UPDATE");
  await assert.rejects(cliente().updateSubscription("sub_x", { cycle: "DAILY" }), (e) => e.code === "INVALID_CYCLE");
});

test("cancelSubscription: DELETE /subscriptions/:id", async () => {
  respostas["DELETE /v3/subscriptions/sub_VXJBYgP2u0eO"] = { status: 200, body: { deleted: true, id: "sub_VXJBYgP2u0eO" } };
  const r = await cliente().cancelSubscription("sub_VXJBYgP2u0eO");
  assert.deepEqual(r, { deleted: true, id: "sub_VXJBYgP2u0eO" });
  assert.deepEqual([ultimo().method, ultimo().path, ultimo().body], ["DELETE", "/v3/subscriptions/sub_VXJBYgP2u0eO", null]);
});

test("listPayments: GET /payments com filtros, paginacao normalizada e limite de 100", async () => {
  respostas["GET /v3/payments"] = {
    status: 200,
    body: { object: "list", hasMore: true, totalCount: 3, limit: 2, offset: 0, data: [{ id: "pay_1", status: "CONFIRMED" }, { id: "pay_2", status: "OVERDUE" }] },
  };
  const r = await cliente().listPayments({ subscription: "sub_VXJBYgP2u0eO", status: "OVERDUE", limit: 500 });
  assert.deepEqual(ultimo().query, { subscription: "sub_VXJBYgP2u0eO", status: "OVERDUE", offset: "0", limit: "100" });
  assert.deepEqual([r.hasMore, r.totalCount, r.data.length], [true, 3, 2]);
  await assert.rejects(cliente().listPayments({ customer: "a b" }), (e) => e.code === "INVALID_ID");
});

test("erros: 400 com errors[] do Asaas, 401, 404; nunca leva a chave na mensagem", async () => {
  respostas["POST /v3/customers"] = { status: 400, body: { errors: [{ code: "invalid_cpfCnpj", description: "O CPF/CNPJ informado é inválido." }] } };
  await assert.rejects(cliente().createCustomer({ name: "X", cpfCnpj: "1" }), (e) => {
    assert.ok(e instanceof AsaasError);
    assert.equal(e.status, 400);
    assert.equal(e.code, "invalid_cpfCnpj");
    assert.match(e.message, /CPF\/CNPJ informado/);
    assert.ok(!e.message.includes(CHAVE) && !JSON.stringify(e).includes(CHAVE));
    return true;
  });
  respostas["GET /v3/payments"] = { status: 401, body: {} };
  await assert.rejects(cliente().listPayments(), (e) => e.status === 401 && e.code === "ASAAS_UNAUTHORIZED");
  await assert.rejects(cliente().cancelSubscription("sub_nao_existe"), (e) => e.status === 404 && e.code === "ASAAS_NOT_FOUND");
});

test("sem chave nao chama; tempo esgotado e falha de rede viram AsaasError", async () => {
  const antes = recebidos.length;
  await assert.rejects(createAsaasClient({ env: {}, baseUrl: base }).createCustomer({ name: "X" }), (e) => e.code === "ASAAS_NOT_CONFIGURED");
  assert.equal(recebidos.length, antes, "nenhum pedido saiu");
  respostas["POST /v3/customers"] = { status: 200, body: {}, atraso: 2000 };
  await assert.rejects(cliente({ timeoutMs: 100 }).createCustomer({ name: "X" }), (e) => e.code === "ASAAS_TIMEOUT");
  await assert.rejects(cliente({ baseUrl: "http://127.0.0.1:1/v3" }).createCustomer({ name: "X" }), (e) => e.code === "ASAAS_NETWORK");
  assert.equal(centavosParaReais(1), 0.01);
});

test("revisao M7a: corpo travado vira ASAAS_TIMEOUT; 200 sem JSON ou sem id nao e sucesso; ASAAS_ENV vazio igual nos dois lugares; aviso de chave x ambiente", async () => {
  respostas["POST /v3/customers"] = { corpoTravado: true };
  await assert.rejects(cliente({ timeoutMs: 300 }).createCustomer({ name: "X" }), (e) => e instanceof AsaasError && e.code === "ASAAS_TIMEOUT");
  respostas["POST /v3/customers"] = { html: true };
  await assert.rejects(cliente().createCustomer({ name: "X" }), (e) => e instanceof AsaasError && e.code === "ASAAS_INVALID_RESPONSE");
  respostas["GET /v3/payments"] = { html: true };
  await assert.rejects(cliente().listPayments(), (e) => e.code === "ASAAS_INVALID_RESPONSE");
  respostas["POST /v3/customers"] = { status: 200, body: { object: "customer" } };
  await assert.rejects(cliente().createCustomer({ name: "X" }), (e) => e.code === "ASAAS_INVALID_RESPONSE");
  respostas["POST /v3/subscriptions"] = { status: 200, body: {} };
  await assert.rejects(
    cliente().createSubscription({ customer: "cus_1", valueCents: 100, nextDueDate: "2026-12-10" }),
    (e) => e.code === "ASAAS_INVALID_RESPONSE",
  );
  for (const v of ["", "  "]) {
    assert.equal(createAsaasClient({ env: { ASAAS_API_KEY: "k", ASAAS_ENV: v } }).ambiente, "sandbox");
    assert.equal(asaasConfigurado({ ASAAS_API_KEY: "k", ASAAS_ENV: v }), true, JSON.stringify(v));
  }
  assert.match(avisoChaveAmbiente("$aact_hmlg_abc", "production"), /sandbox/);
  assert.match(avisoChaveAmbiente("$aact_prod_abc", "sandbox"), /producao/);
  assert.equal(avisoChaveAmbiente("$aact_prod_abc", "production"), null);
  assert.equal(avisoChaveAmbiente("$aact_antiga", "production"), null);
  const avisos = [];
  createAsaasClient({ env: { ASAAS_API_KEY: "$aact_hmlg_x", ASAAS_ENV: "production" }, log: { warn: (m) => avisos.push(m) } });
  assert.equal(avisos.length, 1);
});
