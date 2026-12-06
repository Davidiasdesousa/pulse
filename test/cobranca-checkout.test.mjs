// M7-T5: checkout no painel ("Minha conta" > Assinatura) contra um Asaas falso: criar cliente e
// assinatura, mostrar a fatura, trocar de plano (updateSubscription), falha do Asaas e corrida.
// O e2e no sandbox de verdade e manual: docs/saas/runbooks/cobranca.md.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createAsaasClient } from "../server/billing/asaas.mjs";
import { dataSp, primeiroVencimento } from "../server/billing/checkout.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

const DIA = 86_400_000;
let A, falso, baseAsaas, cookie;
const pedidos = [];
const comportamento = { falharAssinatura: false, atraso: 0, travarDepoisDeCriar: false, derrubarCriacao: false };
/** O que o Asaas falso "tem": clientes e assinaturas criados (para as buscas por externalReference). */
const criados = { customers: [], subscriptions: [] };
let n = 0;

before(async () => {
  falso = http.createServer((req, res) => {
    let corpo = "";
    req.on("data", (c) => (corpo += c));
    req.on("end", () => {
      const u = new URL(req.url, "http://x");
      pedidos.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: corpo ? JSON.parse(corpo) : null });
      const responder = (status, body) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      setTimeout(() => {
        n += 1;
        const b = corpo ? JSON.parse(corpo) : {};
        if (req.method === "POST" && u.pathname === "/v3/customers") {
          const c = { object: "customer", id: `cus_falso_${n}`, externalReference: b.externalReference };
          criados.customers.push(c);
          return responder(200, c);
        }
        if (req.method === "POST" && u.pathname === "/v3/subscriptions") {
          if (comportamento.derrubarCriacao) return res.socket.destroy();
          if (comportamento.falharAssinatura) return responder(400, { errors: [{ code: "invalid_value", description: "Valor invalido" }] });
          const sub = { object: "subscription", id: `sub_falso_${n}`, status: "ACTIVE", customer: b.customer, externalReference: b.externalReference, value: b.value };
          criados.subscriptions.push(sub);
          // Criou, mas a resposta nao chega a tempo (o cliente desiste antes).
          if (comportamento.travarDepoisDeCriar) return setTimeout(() => responder(200, sub), 1500);
          return responder(200, sub);
        }
        if (req.method === "DELETE" && u.pathname.startsWith("/v3/subscriptions/")) {
          if (comportamento.falharCancelamento) return responder(500, { errors: [] });
          return responder(200, { deleted: true, id: u.pathname.split("/").pop() });
        }
        const filtrar = (lista) => lista.filter((x) => Object.entries(Object.fromEntries(u.searchParams)).every(([k, v]) => ["limit", "offset"].includes(k) || String(x[k]) === v));
        if (req.method === "GET" && u.pathname === "/v3/customers") return responder(200, { hasMore: false, data: filtrar(criados.customers) });
        if (req.method === "GET" && u.pathname === "/v3/subscriptions") return responder(200, { hasMore: false, data: filtrar(criados.subscriptions) });
        if (req.method === "PUT" && u.pathname.startsWith("/v3/subscriptions/")) {
          if (comportamento.atrasoPut) return setTimeout(() => responder(200, { object: "subscription", id: u.pathname.split("/").pop() }), comportamento.atrasoPut);
          if (comportamento.falharAtualizacao) return responder(400, { errors: [{ code: "invalid_action", description: "Nao permitido" }] });
          return responder(200, { object: "subscription", id: u.pathname.split("/").pop() });
        }
        if (req.method === "GET" && u.pathname === "/v3/payments") {
          return responder(200, { hasMore: false, totalCount: 1, limit: 1, offset: 0, data: [{ id: `pay_falso_${n}`, invoiceUrl: `https://sandbox.asaas.com/i/fatura_${n}`, dueDate: "2026-12-20", status: "PENDING" }] });
        }
        return responder(404, { errors: [{ code: "not_found", description: "rota falsa" }] });
      }, req.method === "POST" && u.pathname === "/v3/subscriptions" ? comportamento.atraso : 0);
    });
  });
  await new Promise((r) => falso.listen(0, "127.0.0.1", r));
  baseAsaas = `http://127.0.0.1:${falso.address().port}/v3`;
  A = await subirApp("cobranca-checkout", { billingAsaas: () => createAsaasClient({ apiKey: "$aact_hmlg_teste", baseUrl: baseAsaas, env: {}, timeoutMs: 1000 }) });
  const dona = await A.criarUsuario("dona@checkout.com");
  await A.criarClinicaComDono("cli_ck", dona, { accountId: "acc_ck" });
  await A.db.run("UPDATE accounts SET status = 'trial', trial_ends_at = ? WHERE id = 'acc_ck'", [new Date(Date.now() + 10 * DIA).toISOString()]);
  await A.db.run("UPDATE plans SET price_cents = 19900 WHERE id = 'profissional'");
  await A.db.run("UPDATE plans SET price_cents = 9900 WHERE id = 'essencial'");
  cookie = await A.login("dona@checkout.com");
});
after(async () => {
  await A?.fechar();
  falso.closeAllConnections?.();
  await new Promise((r) => falso.close(r));
});

const get = (c = cookie, url = "/api/admin/billing") => A.http("GET", url, { cookie: c });
const checkout = (body, c = cookie) => A.http("POST", "/api/admin/billing/checkout", { cookie: c, body });

test("GET: planos a venda, assinatura vazia e Asaas configurado; so o dono da conta ve", async () => {
  const r = await get();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.asaasConfigured, true);
  assert.equal(r.json.subscription, null);
  const pro = r.json.plans.find((p) => p.id === "profissional");
  assert.deepEqual([pro.priceCents, pro.purchasable], [19900, true]);
  assert.equal(r.json.plans.find((p) => p.id === "agencia").purchasable, false, "preco 0 nao se vende");

  const outra = await A.criarUsuario("recepcao@checkout.com");
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, created_at) VALUES (?, 'cli_ck', 'staff', 'recepcao', ?)", [outra, new Date().toISOString()]);
  const c2 = await A.login("recepcao@checkout.com");
  assert.equal((await get(c2)).status, 403);
  assert.equal((await checkout({ planId: "profissional" }, c2)).status, 403);
  // O status para as faixas, qualquer pessoa da clinica le.
  const st = await get(c2, "/api/admin/billing/status");
  assert.equal(st.status, 200, JSON.stringify(st.json));
  assert.deepEqual([st.json.status, st.json.readOnly, st.json.isOwner], ["trial", false, false]);
  assert.equal((await get(cookie, "/api/admin/billing/status")).json.isOwner, true);
});

test("validacoes: plano sem preco 409, plano inexistente 404, sem CPF/CNPJ no primeiro checkout 400", async () => {
  assert.equal((await checkout({ planId: "agencia" })).json.code, "PLAN_NOT_PURCHASABLE");
  assert.equal((await checkout({ planId: "nao-existe" })).status, 404);
  assert.equal((await checkout({})).json.code, "INVALID_PLAN");
  assert.equal((await checkout({ planId: "profissional" })).json.code, "CPF_CNPJ_REQUIRED");
  assert.equal((await checkout({ planId: "profissional", cpfCnpj: "123" })).json.code, "INVALID_CPF_CNPJ");
  assert.equal(pedidos.length, 0, "nada foi para o Asaas");
});

test("criar: cliente + assinatura no Asaas, ids gravados, link da fatura; o plano so vale no pagamento", async () => {
  const r = await checkout({ planId: "profissional", cpfCnpj: "123.456.789-09" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.subscription.planId, "profissional");
  assert.match(r.json.subscription.invoiceUrl, /^https:\/\/sandbox\.asaas\.com\/i\//);
  const cli = pedidos.find((p) => p.path === "/v3/customers" && p.method === "POST");
  assert.deepEqual([cli.body.cpfCnpj, cli.body.externalReference, cli.body.email], ["12345678909", "acc_ck", "dona@checkout.com"]);
  const sub = pedidos.find((p) => p.path === "/v3/subscriptions" && p.method === "POST");
  const conta = await A.db.one("SELECT * FROM accounts WHERE id = 'acc_ck'");
  assert.deepEqual([sub.body.value, sub.body.cycle, sub.body.billingType], [199, "MONTHLY", "UNDEFINED"]);
  // A referencia externa da assinatura e o id da reserva (I3); a do cliente, o id da conta.
  const reserva = await A.db.one("SELECT id FROM subscriptions WHERE account_id = 'acc_ck' AND status <> 'cancelled'");
  assert.equal(sub.body.externalReference, reserva.id);
  assert.equal(sub.body.customer, conta.asaas_customer_id);
  assert.equal(sub.body.nextDueDate, dataSp(new Date(conta.trial_ends_at)), "em teste, vence no fim do teste");
  assert.equal(pedidos.find((p) => p.path === "/v3/payments").query.subscription, sub ? (await A.db.one("SELECT asaas_subscription_id FROM subscriptions WHERE account_id = 'acc_ck' AND status <> 'cancelled'")).asaas_subscription_id : "");
  assert.equal(conta.plan_id, null, "o plano escolhido so vale quando o pagamento confirmar");
  assert.equal(conta.status, "trial");
  const g = await get();
  assert.equal(g.json.subscription.linked, true);
  assert.equal(g.json.account.hasCustomer, true);
});

test("pagamento pelo webhook ativa a conta com o plano escolhido", async () => {
  process.env.ASAAS_WEBHOOK_TOKEN = "tok_checkout";
  try {
    const subId = (await A.db.one("SELECT asaas_subscription_id FROM subscriptions WHERE account_id = 'acc_ck' AND status <> 'cancelled'")).asaas_subscription_id;
    const r = await A.http("POST", "/api/public/billing/asaas", {
      headers: { "asaas-access-token": "tok_checkout" },
      body: { id: `evt_ck_${Date.now()}`, event: "PAYMENT_CONFIRMED", dateCreated: "2026-12-06 10:00:00", payment: { id: "pay_ck", subscription: subId } },
    });
    assert.equal(r.status, 200);
    const conta = await A.db.one("SELECT status, plan_id FROM accounts WHERE id = 'acc_ck'");
    assert.deepEqual([conta.status, conta.plan_id], ["active", "profissional"]);
  } finally {
    delete process.env.ASAAS_WEBHOOK_TOKEN;
  }
});

test("trocar de plano: updateSubscription com o valor novo (tambem nas faturas em aberto); conta paga troca na hora", async () => {
  const antes = pedidos.length;
  const r = await checkout({ planId: "essencial" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.mode, "change");
  const put = pedidos.slice(antes).find((p) => p.method === "PUT");
  assert.ok(put, "PUT /subscriptions/:id");
  assert.deepEqual([put.body.value, put.body.updatePendingPayments, put.body.cycle], [99, true, "MONTHLY"]);
  assert.equal(pedidos.slice(antes).filter((p) => p.method === "POST").length, 0, "nao cria cliente nem assinatura nova");
  assert.equal((await A.db.one("SELECT plan_id FROM accounts WHERE id = 'acc_ck'")).plan_id, "essencial");
  assert.equal((await checkout({ planId: "essencial" })).json.code, "SAME_PLAN");
});

test("falha do Asaas ao criar a assinatura: 502, reserva desfeita e o cliente ja criado e reaproveitado", async () => {
  const dona = await A.criarUsuario("dona2@checkout.com");
  await A.criarClinicaComDono("cli_ck2", dona, { accountId: "acc_ck2" });
  const c = await A.login("dona2@checkout.com");
  comportamento.falharAssinatura = true;
  const r = await A.http("POST", "/api/admin/billing/checkout", { cookie: c, body: { planId: "essencial", cpfCnpj: "11222333000181" }, headers: { "X-Clinic-Id": "cli_ck2" } });
  comportamento.falharAssinatura = false;
  assert.deepEqual([r.status, r.json.code], [502, "ASAAS_FAILED"]);
  const subs = await A.db.all("SELECT status, last_error FROM subscriptions WHERE account_id = 'acc_ck2'");
  assert.deepEqual(subs.map((s) => s.status), ["cancelled"]);
  assert.match(subs[0].last_error, /assinatura/);
  const cus = (await A.db.one("SELECT asaas_customer_id FROM accounts WHERE id = 'acc_ck2'")).asaas_customer_id;
  assert.ok(cus);
  const antes = pedidos.length;
  const ok = await A.http("POST", "/api/admin/billing/checkout", { cookie: c, body: { planId: "essencial" }, headers: { "X-Clinic-Id": "cli_ck2" } });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.equal(pedidos.slice(antes).filter((p) => p.path === "/v3/customers").length, 0, "nao cria outro cliente");
  assert.equal(pedidos.slice(antes).find((p) => p.path === "/v3/subscriptions" && p.method === "POST").body.customer, cus);
});

test("corrida: 5 checkouts ao mesmo tempo criam uma assinatura so (os outros 409)", async () => {
  const dona = await A.criarUsuario("dona3@checkout.com");
  await A.criarClinicaComDono("cli_ck3", dona, { accountId: "acc_ck3" });
  const c = await A.login("dona3@checkout.com");
  comportamento.atraso = 300;
  const rs = await Promise.all(
    Array.from({ length: 5 }, () =>
      A.http("POST", "/api/admin/billing/checkout", { cookie: c, body: { planId: "essencial", cpfCnpj: "12345678909" }, headers: { "X-Clinic-Id": "cli_ck3" } }),
    ),
  );
  comportamento.atraso = 0;
  const st = rs.map((r) => (r.status === 201 ? "201" : `${r.status}:${r.json.code}`)).sort();
  assert.deepEqual(st, ["201", "409:CHECKOUT_IN_PROGRESS", "409:CHECKOUT_IN_PROGRESS", "409:CHECKOUT_IN_PROGRESS", "409:CHECKOUT_IN_PROGRESS"]);
  assert.equal(Number((await A.db.one("SELECT COUNT(*) AS n FROM subscriptions WHERE account_id = 'acc_ck3' AND asaas_subscription_id IS NOT NULL")).n), 1);
});

test("somente leitura nao barra o checkout (pagar destrava); cancelada e suspensa recusam", async () => {
  const dona = await A.criarUsuario("dona4@checkout.com");
  await A.criarClinicaComDono("cli_ck4", dona, { accountId: "acc_ck4" });
  const c = await A.login("dona4@checkout.com");
  const ir = () => A.http("POST", "/api/admin/billing/checkout", { cookie: c, body: { planId: "essencial", cpfCnpj: "12345678909" }, headers: { "X-Clinic-Id": "cli_ck4" } });
  await A.db.run("UPDATE accounts SET status = 'cancelled' WHERE id = 'acc_ck4'");
  assert.equal((await ir()).json.code, "ACCOUNT_CANCELLED");
  await A.db.run("UPDATE accounts SET status = 'suspended' WHERE id = 'acc_ck4'");
  assert.equal((await ir()).json.code, "ACCOUNT_SUSPENDED");
  await A.db.run("UPDATE accounts SET status = 'read_only' WHERE id = 'acc_ck4'");
  const r = await ir();
  assert.equal(r.status, 201, JSON.stringify(r.json));
});

// Revisao M7b, I3: o checkout nunca duplica a assinatura no Asaas.
async function contaNova(n, { status = "active" } = {}) {
  const dona = await A.criarUsuario(`dona-i3-${n}@checkout.com`);
  await A.criarClinicaComDono(`cli_i3_${n}`, dona, { accountId: `acc_i3_${n}` });
  await A.db.run("UPDATE accounts SET status = ? WHERE id = ?", [status, `acc_i3_${n}`]);
  const c = await A.login(`dona-i3-${n}@checkout.com`);
  return (body) => A.http("POST", "/api/admin/billing/checkout", { cookie: c, body, headers: { "X-Clinic-Id": `cli_i3_${n}` } });
}

test("I3 tempo esgotado depois do Asaas criar: o checkout acha a assinatura pela referencia e adota (uma so)", async () => {
  const ir = await contaNova(1);
  comportamento.travarDepoisDeCriar = true;
  const r = await ir({ planId: "essencial", cpfCnpj: "12345678909" });
  comportamento.travarDepoisDeCriar = false;
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const reserva = await A.db.one("SELECT id, asaas_subscription_id, status FROM subscriptions WHERE account_id = 'acc_i3_1'");
  const noAsaas = criados.subscriptions.filter((x) => x.externalReference === reserva.id);
  assert.equal(noAsaas.length, 1, "uma assinatura so no Asaas");
  assert.equal(reserva.asaas_subscription_id, noAsaas[0].id);
  // De novo: a conta ja tem a assinatura; nada novo no Asaas.
  const antes = criados.subscriptions.length;
  assert.equal((await ir({ planId: "essencial" })).json.code, "SAME_PLAN");
  assert.equal(criados.subscriptions.length, antes);
});

test("I3 queda entre o create e a tx 2: a reserva parada e reaproveitada e a assinatura que ja existe no Asaas e adotada", async () => {
  const ir = await contaNova(2);
  const velho = new Date(Date.now() - 10 * 60_000).toISOString();
  await A.db.run("UPDATE accounts SET asaas_customer_id = 'cus_i3_2' WHERE id = 'acc_i3_2'");
  await A.db.run("INSERT INTO subscriptions (id, account_id, plan_id, status, created_at, updated_at) VALUES ('sub_reserva_i3', 'acc_i3_2', 'essencial', 'pending', ?, ?)", [velho, velho]);
  criados.subscriptions.push({ object: "subscription", id: "sub_asaas_orfa", customer: "cus_i3_2", externalReference: "sub_reserva_i3", value: 99, status: "ACTIVE" });
  const antes = pedidos.length;
  const r = await ir({ planId: "essencial" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(pedidos.slice(antes).filter((p) => p.method === "POST" && p.path === "/v3/subscriptions").length, 0, "nao cria outra");
  const subs = await A.db.all("SELECT id, asaas_subscription_id FROM subscriptions WHERE account_id = 'acc_i3_2'");
  assert.deepEqual(subs, [{ id: "sub_reserva_i3", asaas_subscription_id: "sub_asaas_orfa" }]);
});

test("I3 cliente: busca pela referencia (id da conta) antes de criar; rede caida sem nada criado mantem a reserva", async () => {
  const ir = await contaNova(3);
  criados.customers.push({ object: "customer", id: "cus_ja_existe", externalReference: "acc_i3_3" });
  const antes = pedidos.length;
  const r = await ir({ planId: "essencial", cpfCnpj: "12345678909" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(pedidos.slice(antes).filter((p) => p.method === "POST" && p.path === "/v3/customers").length, 0, "nao cria outro cliente");
  assert.equal((await A.db.one("SELECT asaas_customer_id FROM accounts WHERE id = 'acc_i3_3'")).asaas_customer_id, "cus_ja_existe");

  // Rede caiu ao criar a assinatura e nada foi criado: 502, mas a reserva fica (so 4xx a desfaz).
  const ir5 = await contaNova(5);
  comportamento.derrubarCriacao = true;
  const f = await ir5({ planId: "essencial", cpfCnpj: "12345678909" });
  comportamento.derrubarCriacao = false;
  assert.deepEqual([f.status, f.json.code], [502, "ASAAS_FAILED"]);
  const reserva = await A.db.one("SELECT id, status, last_error FROM subscriptions WHERE account_id = 'acc_i3_5'");
  assert.equal(reserva.status, "pending");
  assert.match(reserva.last_error, /ASAAS_NETWORK/);
  // Passado o prazo da reserva, a proxima tentativa usa o mesmo id.
  await A.db.run("UPDATE subscriptions SET updated_at = ? WHERE id = ?", [new Date(Date.now() - 10 * 60_000).toISOString(), reserva.id]);
  assert.equal((await ir5({ planId: "essencial" })).status, 201);
  assert.deepEqual((await A.db.all("SELECT id FROM subscriptions WHERE account_id = 'acc_i3_5'")).map((x) => x.id), [reserva.id]);
});

test("menor 5 (revisao M8): na adocao, 4xx ao atualizar o valor nao desfaz a reserva da assinatura viva; marca para conferir e a proxima tentativa resolve", async () => {
  const { RESERVA_MS } = await import("../server/billing/checkout.mjs");
  assert.ok(RESERVA_MS >= 5 * 60_000, "reserva maior que o pior caso das chamadas ao Asaas (8 x 15 s)");
  const ir = await contaNova(6);
  const velho = new Date(Date.now() - 10 * 60_000).toISOString();
  await A.db.run("UPDATE accounts SET asaas_customer_id = 'cus_i3_6' WHERE id = 'acc_i3_6'");
  await A.db.run("INSERT INTO subscriptions (id, account_id, plan_id, status, created_at, updated_at) VALUES ('sub_reserva_m5', 'acc_i3_6', 'essencial', 'pending', ?, ?)", [velho, velho]);
  criados.subscriptions.push({ object: "subscription", id: "sub_asaas_viva_m5", customer: "cus_i3_6", externalReference: "sub_reserva_m5", value: 99, status: "ACTIVE" });
  comportamento.falharAtualizacao = true;
  let r;
  try {
    r = await ir({ planId: "profissional" });
  } finally {
    comportamento.falharAtualizacao = false;
  }
  assert.deepEqual([r.status, r.json.code], [502, "ASAAS_FAILED"]);
  let sub = await A.db.one("SELECT status, asaas_subscription_id, last_error, cancelled_at FROM subscriptions WHERE id = 'sub_reserva_m5'");
  assert.equal(sub.status, "pending", "a reserva da assinatura viva nao e desfeita");
  assert.equal(sub.cancelled_at, null);
  assert.match(sub.last_error, /conferir/);
  assert.match(sub.last_error, /sub_asaas_viva_m5/);
  // Proxima tentativa (passado o prazo da reserva): adota e atualiza o valor.
  await A.db.run("UPDATE subscriptions SET updated_at = ? WHERE id = 'sub_reserva_m5'", [velho]);
  r = await ir({ planId: "profissional" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  sub = await A.db.one("SELECT status, asaas_subscription_id, last_error FROM subscriptions WHERE id = 'sub_reserva_m5'");
  assert.deepEqual([sub.asaas_subscription_id, sub.last_error], ["sub_asaas_viva_m5", null]);
});

// Revisao M7b, I4: plano publico; upgrade so no pagamento da fatura com o valor novo.
test("I4 plano nao publico nao se contrata pelo painel", async () => {
  const ir = await contaNova(4);
  await A.db.run("UPDATE plans SET public = 0 WHERE id = 'essencial'");
  try {
    assert.equal((await ir({ planId: "essencial", cpfCnpj: "12345678909" })).status, 404);
  } finally {
    await A.db.run("UPDATE plans SET public = 1 WHERE id = 'essencial'");
  }
});

test("I4 sobe, desce, paga, sobe: o Premium nunca sai pelo preco do Essencial", async () => {
  process.env.ASAAS_WEBHOOK_TOKEN = "tok_i4";
  const pagar = (valor, n) =>
    A.http("POST", "/api/public/billing/asaas", {
      headers: { "asaas-access-token": "tok_i4" },
      body: { id: `evt_i4_${n}_${Date.now()}`, event: "PAYMENT_CONFIRMED", dateCreated: "2026-12-06 10:0" + n + ":00", payment: { id: `pay_i4_${n}`, subscription: subId, value: valor } },
    });
  const plano = async () => (await A.db.one("SELECT plan_id FROM accounts WHERE id = 'acc_ck'")).plan_id;
  const pendente = async () => (await A.db.one("SELECT pending_plan_id FROM subscriptions WHERE account_id = 'acc_ck' AND status <> 'cancelled'")).pending_plan_id;
  const subId = (await A.db.one("SELECT asaas_subscription_id FROM subscriptions WHERE account_id = 'acc_ck' AND status <> 'cancelled'")).asaas_subscription_id;
  try {
    await A.db.run("UPDATE accounts SET billing_state_at = NULL WHERE id = 'acc_ck'");
    assert.equal(await plano(), "essencial");
    // Sobe: fica pendente; a conta segue no Essencial.
    let r = await checkout({ planId: "profissional" });
    assert.deepEqual([r.status, r.json.pending, r.json.subscription.pendingPlanId], [200, true, "profissional"]);
    assert.equal(await plano(), "essencial");
    // Desce (desiste do upgrade): vale na hora, pendencia some.
    r = await checkout({ planId: "essencial" });
    assert.deepEqual([r.status, r.json.pending], [200, false]);
    assert.deepEqual([await plano(), await pendente()], ["essencial", null]);
    // Paga a fatura do Essencial.
    await pagar(99, 1);
    assert.equal(await plano(), "essencial");
    // Sobe de novo; paga uma fatura com o valor antigo: continua Essencial.
    await checkout({ planId: "profissional" });
    await pagar(99, 2);
    assert.deepEqual([await plano(), await pendente()], ["essencial", "profissional"]);
    // So a fatura com o valor novo promove.
    await pagar(199, 3);
    assert.deepEqual([await plano(), await pendente()], ["profissional", null]);
  } finally {
    delete process.env.ASAAS_WEBHOOK_TOKEN;
  }
});

test("menor 7 (revisao M8): a troca compara o preco com o plano da conta (sob medida), nao com o da assinatura", async () => {
  const ir = await contaNova(7);
  const agora = new Date().toISOString();
  await A.db.run(
    "INSERT INTO plans (id, code, name, price_cents, billing_interval, features_json, limits_json, active, public, sort_order, created_at, updated_at) VALUES ('sob_medida_ck', 'sob_medida_ck', 'Sob medida', 50000, 'month', '[\"site\"]', '{}', 1, 0, 9, ?, ?)",
    [agora, agora],
  );
  await A.db.run("UPDATE plans SET price_cents = 29900 WHERE id = 'agencia'");
  try {
    await A.db.run("UPDATE accounts SET plan_id = 'sob_medida_ck' WHERE id = 'acc_i3_7'");
    await A.db.run(
      "INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at) VALUES ('sub_m7', 'acc_i3_7', 'profissional', 'active', 'sub_asaas_m7', ?, ?)",
      [agora, agora],
    );
    // Agencia (299) e mais cara que a da assinatura (199), mas mais barata que a da conta (500): desce na hora.
    const r = await ir({ planId: "agencia" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.pending, false);
    assert.equal((await A.db.one("SELECT plan_id FROM accounts WHERE id = 'acc_i3_7'")).plan_id, "agencia");
  } finally {
    await A.db.run("UPDATE plans SET price_cents = 0 WHERE id = 'agencia'");
  }
});

test("menor 8 (revisao M8): trocas de plano ao mesmo tempo: uma so passa (as outras 409), e o Asaas e o banco ficam no mesmo plano", async () => {
  const ir = await contaNova(8);
  const agora = new Date().toISOString();
  await A.db.run("UPDATE accounts SET plan_id = 'essencial' WHERE id = 'acc_i3_8'");
  await A.db.run(
    "INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at) VALUES ('sub_m8', 'acc_i3_8', 'essencial', 'active', 'sub_asaas_m8', ?, ?)",
    [agora, agora],
  );
  comportamento.atrasoPut = 300;
  const antes = pedidos.length;
  let rs;
  try {
    rs = await Promise.all(["profissional", "essencial", "profissional", "essencial"].map((planId) => ir({ planId })));
  } finally {
    comportamento.atrasoPut = 0;
  }
  const ok = rs.filter((r) => r.status === 200);
  assert.equal(ok.length, 1, rs.map((r) => `${r.status}:${r.json.code || ""}`).join(","));
  assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.json.code === "CHECKOUT_IN_PROGRESS" || r.json.code === "SAME_PLAN"));
  const puts = pedidos.slice(antes).filter((p) => p.method === "PUT");
  assert.equal(puts.length, 1, "uma chamada so ao Asaas");
  const sub = await A.db.one("SELECT pending_plan_id, change_reserved_at FROM subscriptions WHERE id = 'sub_m8'");
  assert.equal(sub.pending_plan_id, "profissional");
  assert.equal(puts[0].body.value, 199);
  assert.equal(sub.change_reserved_at, null, "a reserva da troca e solta no fim");
  // Depois da primeira, a seguinte passa.
  assert.equal((await ir({ planId: "essencial" })).status, 200);
});

test("superadmin forca cancelled: cancela a assinatura no Asaas (fora da tx); falha do Asaas vira aviso e auditoria (Minor 3)", async () => {
  const dono = await A.superadmin("dono-cancel@checkout.com", "owner");
  const sub = await A.db.one("SELECT asaas_subscription_id FROM subscriptions WHERE account_id = 'acc_i3_1'");
  const antes = pedidos.length;
  const r = await A.http("POST", "/api/platform/accounts/acc_i3_1/billing-status", { cookie: dono.cookie, body: { status: "cancelled", reason: "teste do cancelamento" } });
  assert.deepEqual([r.status, r.json.asaasCancel], [200, "done"], JSON.stringify(r.json));
  assert.ok(pedidos.slice(antes).some((p) => p.method === "DELETE" && p.path === `/v3/subscriptions/${sub.asaas_subscription_id}`));
  assert.equal((await A.db.one("SELECT status FROM subscriptions WHERE account_id = 'acc_i3_1' AND asaas_subscription_id = ?", [sub.asaas_subscription_id])).status, "cancelled");
  // Asaas fora: a conta cancela mesmo assim, a resposta avisa e a auditoria registra.
  comportamento.falharCancelamento = true;
  const r2 = await A.http("POST", "/api/platform/accounts/acc_i3_2/billing-status", { cookie: dono.cookie, body: { status: "cancelled", reason: "teste da falha" } });
  comportamento.falharCancelamento = false;
  assert.deepEqual([r2.status, r2.json.asaasCancel], [200, "failed"]);
  assert.equal((await A.db.one("SELECT status FROM accounts WHERE id = 'acc_i3_2'")).status, "cancelled");
  const aud = await A.db.one("SELECT meta_json FROM platform_audit WHERE action = 'account.asaas_cancel' AND target_id = 'acc_i3_2'");
  assert.match(aud.meta_json, /failed/);
  // Revisao M8 (menor 6): forcar cancelled de novo, com o cancelamento no Asaas pendente, tenta de
  // novo (nao 409) e cancela todas as assinaturas vivas da conta, inclusive a que so existe no Asaas.
  criados.subscriptions.push({ object: "subscription", id: "sub_asaas_so_la", customer: "cus_i3_2", externalReference: "outra", value: 99, status: "ACTIVE" });
  const subLocal = (await A.db.one("SELECT asaas_subscription_id FROM subscriptions WHERE account_id = 'acc_i3_2' AND asaas_subscription_id IS NOT NULL")).asaas_subscription_id;
  const antes3 = pedidos.length;
  const r3 = await A.http("POST", "/api/platform/accounts/acc_i3_2/billing-status", { cookie: dono.cookie, body: { status: "cancelled", reason: "tentar de novo" } });
  assert.deepEqual([r3.status, r3.json.asaasCancel], [200, "done"], JSON.stringify(r3.json));
  const apagadas = pedidos.slice(antes3).filter((p) => p.method === "DELETE").map((p) => p.path.split("/").pop()).sort();
  assert.deepEqual(apagadas, [subLocal, "sub_asaas_so_la"].sort());
  assert.equal((await A.db.one("SELECT COUNT(*) AS n FROM subscriptions WHERE account_id = 'acc_i3_2' AND status <> 'cancelled'")).n, 0);
  // Nada mais a cancelar: agora sim 409.
  for (const x of criados.subscriptions) if (x.customer === "cus_i3_2") x.status = "INACTIVE";
  const r4 = await A.http("POST", "/api/platform/accounts/acc_i3_2/billing-status", { cookie: dono.cookie, body: { status: "cancelled", reason: "de novo" } });
  assert.deepEqual([r4.status, r4.json.code], [409, "SAME_STATUS"]);
});

test("primeiro vencimento: fim do teste se ainda vale; senao hoje (Brasilia)", () => {
  const agora = new Date("2026-12-06T02:00:00.000Z"); // 05/12 23h em Brasilia
  assert.equal(primeiroVencimento({ status: "active" }, agora), "2026-12-05");
  assert.equal(primeiroVencimento({ status: "trial", trial_ends_at: "2026-12-15T12:00:00.000Z" }, agora), "2026-12-15");
  assert.equal(primeiroVencimento({ status: "trial", trial_ends_at: "2026-12-01T12:00:00.000Z" }, agora), "2026-12-05");
});
