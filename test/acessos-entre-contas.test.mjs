// Revisao M11 (contas C1): no SaaS, a gestao de uma clinica nao anexa, nao troca a senha, nao
// desativa e nao derruba a sessao de quem e de outra conta ou admin da plataforma.
//   - anexar e-mail existente (POST /acessos e POST /whatsapp/team/members): so quem e membro
//     apenas de clinicas da mesma conta e nao e admin da plataforma; senao 409 EMAIL_UNAVAILABLE;
//   - troca de senha: 403 para admin da plataforma e para quem tem vinculo fora da conta;
//   - DELETE /acessos: tira da clinica; sessao e desativacao so quando a pessoa fica sem clinica
//     (e nunca para admin da plataforma ou dono de outra conta);
//   - remover clinica no Modo Agencia desativa quem ficou sem clinica.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_SAAS = "1";
process.env.PULSO_PUBLIC_URL = "http://app.pulso.test";
delete process.env.PULSO_TURNSTILE_SECRET;

const MSG = "Este e-mail já tem acesso em outra conta. Use outro e-mail.";
let S;
let A; // conta A: dono, clinicas A1 e A2
let B; // conta B: dono, clinica B1
let admin; // superadmin, sem clinica

before(async () => {
  S = await subirApp("acessos-contas");
  const donoA = await S.criarUsuario("dono-a@contas.test");
  const contaA = await S.criarClinicaComDono("cli_a1", donoA);
  await S.criarClinicaComDono("cli_a2", donoA, { accountId: contaA });
  const donoB = await S.criarUsuario("dono-b@contas.test");
  await S.criarClinicaComDono("cli_b1", donoB);
  A = { userId: donoA, cookie: await S.login("dono-a@contas.test") };
  B = { userId: donoB, cookie: await S.login("dono-b@contas.test") };
  admin = await S.superadmin("root@plataforma.test");
});
after(async () => {
  await S?.fechar();
});

const comClinica = (clinicId) => ({ "X-Clinic-Id": clinicId });
const membros = async (userId) => (await S.db.all("SELECT clinic_id FROM clinic_members WHERE user_id = ? ORDER BY clinic_id", [userId])).map((r) => r.clinic_id);
const ativo = async (userId) => Number((await S.db.one("SELECT active FROM users WHERE id = ?", [userId])).active);
const autenticado = async (cookie) => (await S.http("GET", "/api/auth/me", { cookie })).json.authenticated === true;

test("superadmin: POST /acessos e /whatsapp/team/members nao anexam (409 EMAIL_UNAVAILABLE)", async () => {
  for (const password of [undefined, "outra-senha-forte-123"]) {
    const r = await S.http("POST", "/api/admin/acessos", {
      cookie: A.cookie,
      headers: comClinica("cli_a1"),
      body: { name: "Root", email: "root@plataforma.test", accesses: ["recepcao"], ...(password ? { password } : {}) },
    });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal(r.json.code, "EMAIL_UNAVAILABLE");
    assert.equal(r.json.error, MSG);
  }
  const t = await S.http("POST", "/api/admin/whatsapp/team/members", {
    cookie: A.cookie,
    headers: comClinica("cli_a1"),
    body: { name: "Root", email: "root@plataforma.test", password: "outra-senha-forte-123" },
  });
  assert.equal(t.status, 409, JSON.stringify(t.json));
  assert.equal(t.json.code, "EMAIL_UNAVAILABLE");
  assert.deepEqual(await membros(admin.userId), []);
  // A sessao do superadmin segue de pe.
  assert.equal((await S.http("GET", "/api/platform/me", { cookie: admin.cookie })).status, 200);
});

test("dono de outra conta: nao e anexado", async () => {
  const r = await S.http("POST", "/api/admin/acessos", {
    cookie: A.cookie,
    headers: comClinica("cli_a1"),
    body: { name: "Dono B", email: "dono-b@contas.test", accesses: ["recepcao"] },
  });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "EMAIL_UNAVAILABLE");
  assert.deepEqual(await membros(B.userId), ["cli_b1"]);
});

test("mesma conta: quem ja e da A1 entra na A2 (201), e quem tambem e de B nao", async () => {
  const novo = await S.http("POST", "/api/admin/acessos", {
    cookie: A.cookie,
    headers: comClinica("cli_a1"),
    body: { name: "Recepcionista", email: "recep@contas.test", password: "senha-inicial-123", accesses: ["recepcao"] },
  });
  assert.equal(novo.status, 201, JSON.stringify(novo.json));
  const anexo = await S.http("POST", "/api/admin/acessos", {
    cookie: A.cookie,
    headers: comClinica("cli_a2"),
    body: { name: "Recepcionista", email: "recep@contas.test", accesses: ["recepcao"] },
  });
  assert.equal(anexo.status, 201, JSON.stringify(anexo.json));
  assert.deepEqual(await membros(novo.json.id), ["cli_a1", "cli_a2"]);

  // Pelo time do WhatsApp tambem.
  const outro = await S.http("POST", "/api/admin/acessos", {
    cookie: A.cookie,
    headers: comClinica("cli_a1"),
    body: { name: "Atendente", email: "atend@contas.test", password: "senha-inicial-123", accesses: ["recepcao"] },
  });
  assert.equal(outro.status, 201);
  const time = await S.http("POST", "/api/admin/whatsapp/team/members", {
    cookie: A.cookie,
    headers: comClinica("cli_a2"),
    body: { name: "Atendente", email: "atend@contas.test" },
  });
  assert.equal(time.status, 201, JSON.stringify(time.json));
  assert.deepEqual(await membros(outro.json.id), ["cli_a1", "cli_a2"]);

  // Pessoa da A1 que tambem trabalha em B (vinculo antigo): nao entra na A2.
  await S.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, 'cli_b1', 'atendente', ?)", [novo.json.id, new Date().toISOString()]);
  await S.db.run("DELETE FROM clinic_members WHERE user_id = ? AND clinic_id = 'cli_a2'", [novo.json.id]);
  const misto = await S.http("POST", "/api/admin/acessos", {
    cookie: A.cookie,
    headers: comClinica("cli_a2"),
    body: { name: "Recepcionista", email: "recep@contas.test", accesses: ["recepcao"] },
  });
  assert.equal(misto.status, 409);
  assert.equal(misto.json.code, "EMAIL_UNAVAILABLE");
});

test("superadmin que ja estava na equipe (vinculo antigo): senha 403; remover nao desativa nem derruba a sessao", async () => {
  await S.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, created_at) VALUES (?, 'cli_a1', 'atendente', 'recepcao', ?)", [admin.userId, new Date().toISOString()]);
  const senha = await S.http("PUT", `/api/admin/acessos/${admin.userId}/senha`, { cookie: A.cookie, headers: comClinica("cli_a1"), body: { password: "senha-do-atacante-123" } });
  assert.equal(senha.status, 403, JSON.stringify(senha.json));
  const del = await S.http("DELETE", `/api/admin/acessos/${admin.userId}`, { cookie: A.cookie, headers: comClinica("cli_a1") });
  assert.equal(del.status, 200);
  assert.equal(del.json.deactivated, false);
  assert.deepEqual(await membros(admin.userId), []);
  assert.equal(await ativo(admin.userId), 1);
  assert.equal((await S.http("GET", "/api/platform/me", { cookie: admin.cookie })).status, 200);
  // A senha verdadeira continua valendo.
  await S.login("root@plataforma.test");
});

test("dono de outra conta na equipe (vinculo antigo): senha 403 e remover nao derruba a sessao dele", async () => {
  await S.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, created_at) VALUES (?, 'cli_a1', 'atendente', 'recepcao', ?)", [B.userId, new Date().toISOString()]);
  const senha = await S.http("PUT", `/api/admin/acessos/${B.userId}/senha`, { cookie: A.cookie, headers: comClinica("cli_a1"), body: { password: "senha-do-atacante-123" } });
  assert.equal(senha.status, 403);
  const del = await S.http("DELETE", `/api/admin/acessos/${B.userId}`, { cookie: A.cookie, headers: comClinica("cli_a1") });
  assert.equal(del.status, 200);
  assert.equal(del.json.deactivated, false);
  assert.equal(await autenticado(B.cookie), true);
  assert.equal(await ativo(B.userId), 1);
});

test("funcionario so da conta: remover da ultima clinica desativa e derruba a sessao; com outra clinica da conta, a sessao fica", async () => {
  const cria = await S.http("POST", "/api/admin/acessos", {
    cookie: A.cookie,
    headers: comClinica("cli_a1"),
    body: { name: "Duas Casas", email: "duas@contas.test", password: "senha-bem-forte-123", accesses: ["recepcao"] },
  });
  assert.equal(cria.status, 201);
  const uid = cria.json.id;
  assert.equal((await S.http("POST", "/api/admin/acessos", { cookie: A.cookie, headers: comClinica("cli_a2"), body: { name: "Duas Casas", email: "duas@contas.test", accesses: ["recepcao"] } })).status, 201);
  const cookie = await S.login("duas@contas.test");
  const tira1 = await S.http("DELETE", `/api/admin/acessos/${uid}`, { cookie: A.cookie, headers: comClinica("cli_a1") });
  assert.equal(tira1.status, 200);
  assert.equal(tira1.json.deactivated, false);
  assert.equal(await autenticado(cookie), true);
  const tira2 = await S.http("DELETE", `/api/admin/acessos/${uid}`, { cookie: A.cookie, headers: comClinica("cli_a2") });
  assert.equal(tira2.json.deactivated, true);
  assert.equal(await autenticado(cookie), false);
  assert.equal(await ativo(uid), 0);
});

test("Modo Agencia: remover a clinica desativa quem ficou sem nenhuma (e derruba a sessao)", async () => {
  const nova = await S.http("POST", "/api/admin/agency/clinics", { cookie: A.cookie, headers: comClinica("cli_a1"), body: { name: "A3" } });
  assert.equal(nova.status, 201, JSON.stringify(nova.json));
  const a3 = nova.json.clinic.id;
  const so = await S.http("POST", "/api/admin/acessos", { cookie: A.cookie, headers: comClinica(a3), body: { name: "Só A3", email: "so-a3@contas.test", password: "senha-bem-forte-123", accesses: ["recepcao"] } });
  assert.equal(so.status, 201);
  const dupla = await S.http("POST", "/api/admin/acessos", { cookie: A.cookie, headers: comClinica(a3), body: { name: "A3 e A1", email: "a3a1@contas.test", password: "senha-bem-forte-123", accesses: ["recepcao"] } });
  assert.equal(dupla.status, 201);
  assert.equal((await S.http("POST", "/api/admin/acessos", { cookie: A.cookie, headers: comClinica("cli_a1"), body: { name: "A3 e A1", email: "a3a1@contas.test", accesses: ["recepcao"] } })).status, 201);
  const cookieSo = await S.login("so-a3@contas.test");
  const cookieDupla = await S.login("a3a1@contas.test");

  const del = await S.http("DELETE", `/api/admin/agency/clinics/${a3}`, { cookie: A.cookie, headers: comClinica("cli_a1") });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal(await ativo(so.json.id), 0);
  assert.equal(await autenticado(cookieSo), false);
  assert.equal(await ativo(dupla.json.id), 1);
  assert.equal(await autenticado(cookieDupla), true);
  // O dono da conta segue ativo.
  assert.equal(await ativo(A.userId), 1);
});
