// M6-T9: impersonacao de suporte (30 min, acesso de recepcao, prontuario redigido, auditado).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";

let A, dono, cDonaClinica;
const agoraIso = () => new Date().toISOString();

before(async () => {
  A = await subirApp("plat-suporte");
  dono = await A.superadmin("suporte-dono@pulso.app", "owner");
  const dona = await A.criarUsuario("dona@vida.com", { nome: "Dona Vida" });
  await A.criarClinicaComDono("cli_vida", dona, { accountId: "acc_vida" });
  cDonaClinica = await A.login("dona@vida.com");
  const outra = await A.criarUsuario("outra@x.com");
  await A.criarClinicaComDono("cli_outra", outra, { accountId: "acc_outra" });
  await A.db.run(
    `INSERT INTO patients (id, clinic_id, name, phone, notes, allergies, created_at, updated_at)
     VALUES ('pac_vida', 'cli_vida', 'Joana Paciente', '11988887777', 'nota clinica secreta', 'penicilina', ?, ?)`,
    [agoraIso(), agoraIso()],
  );
  await A.db.run(
    `INSERT INTO clinical_notes (id, clinic_id, patient_id, author_name, content, subjective, created_at)
     VALUES ('nota_vida', 'cli_vida', 'pac_vida', 'Dra. Vida', 'evolucao secreta', 'queixa secreta', ?)`,
    [agoraIso()],
  );
});
after(async () => {
  await A?.fechar();
});

/** Abre a impersonacao e devolve o cookie combinado (sessao do admin + suporte). */
async function entrar(clinicId = "cli_vida", reason = "cliente pediu ajuda com a agenda") {
  const r = await A.http("POST", "/api/platform/impersonate", { cookie: dono.cookie, body: { clinicId, reason } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const sup = r.setCookies.find((c) => c.startsWith("pulso_suporte="));
  assert.ok(sup, "cookie de suporte");
  return { r, cookie: `${dono.cookie}; ${sup.split(";")[0]}`, setCookie: sup };
}

test("impersonacao exige motivo e clinica existente; so admin com 2FA", async () => {
  assert.equal((await A.http("POST", "/api/platform/impersonate", { cookie: dono.cookie, body: { clinicId: "cli_vida" } })).status, 400);
  assert.equal((await A.http("POST", "/api/platform/impersonate", { cookie: dono.cookie, body: { clinicId: "nao", reason: "ajuda" } })).status, 404);
  assert.equal((await A.http("POST", "/api/platform/impersonate", { cookie: cDonaClinica, body: { clinicId: "cli_vida", reason: "ajuda" } })).status, 403);
});

test("sessao de 30 min com acesso de recepcao, so na clinica acessada; auditada na plataforma", async () => {
  const { r, cookie, setCookie } = await entrar();
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Max-Age=1800/);
  const imp = await A.db.one("SELECT * FROM impersonations WHERE id = ?", [r.json.impersonation.id]);
  assert.equal(new Date(imp.expires_at) - new Date(imp.started_at), 30 * 60_000);
  assert.equal(imp.reason, "cliente pediu ajuda com a agenda");
  const a = await A.db.one("SELECT * FROM platform_audit WHERE action = 'impersonate.start' AND target_id = 'cli_vida' ORDER BY created_at DESC LIMIT 1");
  assert.equal(a.reason, "cliente pediu ajuda com a agenda");
  assert.equal(JSON.parse(a.meta_json).impersonationId, imp.id);

  const me = await A.http("GET", "/api/auth/me", { cookie });
  assert.equal(me.json.authenticated, true);
  assert.equal(me.json.impersonation.clinicId, "cli_vida");
  assert.equal(me.json.impersonation.clinicName, "Clínica cli_vida");
  assert.deepEqual(me.json.clinics.map((c) => [c.id, c.accesses]), [["cli_vida", ["recepcao"]]]);

  // Pedir outra clinica nao muda nada: a sessao so enxerga a da impersonacao.
  const ctx = await A.http("GET", "/api/admin/context", { cookie, headers: { "X-Clinic-Id": "cli_outra" } });
  assert.equal(ctx.status, 200);
  assert.equal(ctx.json.clinic.id, "cli_vida");
  assert.deepEqual(ctx.json.clinics.map((c) => c.id), ["cli_vida"]);

  // Gestao (financeiro, configuracoes) fica fora.
  assert.equal((await A.http("GET", "/api/admin/overview", { cookie })).status, 403);
  // Conta da pessoa: nao troca senha de ninguem pelo suporte.
  const senha = await A.http("POST", "/api/auth/password", { cookie, body: { currentPassword: "x", newPassword: "senha-nova-123456" } });
  assert.equal(senha.status, 403);
  assert.equal(senha.json.code, "SUPPORT_SESSION");
  // Revisao M11 (contas menor 3): nem reenvia a verificacao de e-mail.
  const reenvio = await A.http("POST", "/api/auth/verify-email/resend", { cookie });
  assert.equal(reenvio.status, 403);
  assert.equal(reenvio.json.code, "SUPPORT_SESSION");
  // A sessao normal do superadmin continua de pe (rotas de plataforma nao leem o cookie de suporte).
  assert.equal((await A.http("GET", "/api/platform/me", { cookie })).status, 200);
  await A.http("POST", "/api/platform/impersonate/end", { cookie });
});

test("prontuario vem redigido e notas clinicas sao negadas; a trilha da clinica marca o suporte", async () => {
  const { r, cookie } = await entrar();
  const ficha = await A.http("GET", "/api/admin/patients/pac_vida", { cookie });
  assert.equal(ficha.status, 200, JSON.stringify(ficha.json));
  const texto = JSON.stringify(ficha.json);
  for (const proibido of ["nota clinica secreta", "penicilina", "evolucao secreta", "queixa secreta"]) assert.ok(!texto.includes(proibido), proibido);
  assert.equal(ficha.json.redacted, true);
  assert.ok(texto.includes("Joana Paciente"), "cadastro (recepcao) continua visivel");
  assert.equal((await A.http("GET", "/api/admin/patients/pac_vida/notes", { cookie })).status, 403);

  // A dona da clinica ve tudo (o redator so vale para quem nao tem acesso clinico).
  const daDona = JSON.stringify((await A.http("GET", "/api/admin/patients/pac_vida", { cookie: cDonaClinica })).json);
  assert.ok(daDona.includes("penicilina"));

  await new Promise((res) => setTimeout(res, 100)); // auditoria grava no "finish"
  const trilha = await A.db.one(
    "SELECT * FROM audit_log WHERE user_id = ? AND clinic_id = 'cli_vida' AND action = 'admin.read_patient' ORDER BY created_at DESC LIMIT 1",
    [dono.userId],
  );
  assert.ok(trilha, "leitura de paciente auditada na clinica");
  const sup = JSON.parse(trilha.meta_json).suporte;
  assert.equal(sup.id, r.json.impersonation.id);
  assert.equal(sup.admin, dono.userId);
  assert.equal(sup.motivo, "cliente pediu ajuda com a agenda");
  await A.http("POST", "/api/platform/impersonate/end", { cookie });
});

test("a sessao expira: depois dos 30 min o cookie de suporte nao abre nada (nem cai na sessao do admin)", async () => {
  const { r, cookie } = await entrar();
  await A.db.run("UPDATE impersonations SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), r.json.impersonation.id]);
  assert.equal((await A.http("GET", "/api/admin/context", { cookie })).status, 401);
  const me = await A.http("GET", "/api/auth/me", { cookie });
  assert.equal(me.json.authenticated, false);
  assert.equal(me.json.suporteEncerrado, true, "a tela sabe que o acesso de suporte acabou");
  assert.ok(me.setCookies.some((c) => /^pulso_suporte=;.*Max-Age=0/.test(c)), "e o cookie e limpo");
  assert.equal(await A.db.one("SELECT 1 AS x FROM sessions WHERE impersonation_id = ?", [r.json.impersonation.id]), undefined, "sessao apagada");
  // Encerrar depois de expirar: limpa o cookie, sem erro.
  const fim = await A.http("POST", "/api/platform/impersonate/end", { cookie });
  assert.equal(fim.status, 200);
  assert.ok(fim.setCookies.some((c) => /^pulso_suporte=;.*Max-Age=0/.test(c)));
});

test("encerrar: grava ended_at, audita, limpa o cookie; o token antigo para de valer", async () => {
  const { r, cookie } = await entrar();
  const fim = await A.http("POST", "/api/platform/impersonate/end", { cookie });
  assert.equal(fim.json.ended, r.json.impersonation.id);
  const imp = await A.db.one("SELECT * FROM impersonations WHERE id = ?", [r.json.impersonation.id]);
  assert.ok(imp.ended_at);
  const a = await A.db.one("SELECT * FROM platform_audit WHERE action = 'impersonate.end' ORDER BY created_at DESC LIMIT 1");
  assert.equal(JSON.parse(a.meta_json).impersonationId, imp.id);
  assert.equal(a.admin_user_id, dono.userId);
  assert.equal((await A.http("GET", "/api/admin/context", { cookie })).status, 401);
});

test("abrir uma nova impersonacao encerra a anterior do mesmo admin; sair (logout) encerra tambem", async () => {
  const um = await entrar();
  const dois = await entrar("cli_outra", "segunda clinica, outro chamado");
  assert.ok((await A.db.one("SELECT ended_at FROM impersonations WHERE id = ?", [um.r.json.impersonation.id])).ended_at);
  assert.equal((await A.http("GET", "/api/admin/context", { cookie: um.cookie })).status, 401);
  assert.equal((await A.http("GET", "/api/admin/context", { cookie: dois.cookie })).json.clinic.id, "cli_outra");

  // Sessao separada do admin para nao perder a do resto dos testes.
  const outraSessao = await A.login("suporte-dono@pulso.app");
  const logout = await A.http("POST", "/api/auth/logout", { cookie: `${outraSessao}; ${dois.cookie.split("; ").pop()}`, body: {} });
  assert.equal(logout.status, 200);
  assert.ok((await A.db.one("SELECT ended_at FROM impersonations WHERE id = ?", [dois.r.json.impersonation.id])).ended_at);
});

test("Minha conta (M6-T10): o dono ve conta, clinicas e o historico do suporte; os outros nao", async () => {
  // Gera historico: um acesso encerrado.
  const { cookie } = await entrar("cli_vida", "conferir a agenda de amanha");
  await A.http("POST", "/api/platform/impersonate/end", { cookie });
  const r = await A.http("GET", "/api/admin/conta", { cookie: cDonaClinica });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.account.id, "acc_vida");
  assert.deepEqual(r.json.clinics.map((c) => c.id), ["cli_vida"]);
  assert.equal(r.json.owner.email, "dona@vida.com");
  assert.equal(r.json.subscription.available, false);
  const ultimo = r.json.supportAccess[0];
  assert.equal(ultimo.reason, "conferir a agenda de amanha");
  assert.equal(ultimo.clinicName, "Clínica cli_vida");
  assert.equal(ultimo.active, false);
  assert.ok(ultimo.endedAt);
  assert.equal(ultimo.by, "Admin owner");
  assert.ok(!JSON.stringify(r.json).includes("suporte-dono@pulso.app"), "sem o e-mail interno da equipe");
  assert.ok(r.json.supportAccess.length >= 4, "todos os acessos a clinica");

  // Membro da gestao que nao e dono da conta: 403. Recepcao: 403 (roleGuard).
  const gestor = await A.criarUsuario("gestor@vida.com");
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, created_at) VALUES (?, 'cli_vida', 'admin', 'gestao', ?)", [gestor, agoraIso()]);
  const rec = await A.criarUsuario("recepcao@vida.com");
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, created_at) VALUES (?, 'cli_vida', 'atendente', 'recepcao', ?)", [rec, agoraIso()]);
  const g = await A.http("GET", "/api/admin/conta", { cookie: await A.login("gestor@vida.com") });
  assert.equal(g.status, 403);
  assert.equal(g.json.code, "ACCOUNT_FORBIDDEN");
  assert.equal((await A.http("GET", "/api/admin/conta", { cookie: await A.login("recepcao@vida.com") })).status, 403);
  // O suporte (recepcao) tambem nao ve a conta.
  const sup = await entrar("cli_vida", "tentar ver a conta");
  assert.equal((await A.http("GET", "/api/admin/conta", { cookie: sup.cookie })).status, 403);
  await A.http("POST", "/api/platform/impersonate/end", { cookie: sup.cookie });
});

test("platform_mfa_at e sessoes de suporte caem quando o admin redefine a senha", async () => {
  const { r } = await entrar();
  const { emitirToken } = await import("../server/auth-conta.mjs");
  const token = await emitirToken(A.db, dono.userId, "reset_password");
  const reset = await A.http("POST", "/api/auth/reset", { body: { token, password: "senha-trocada-123456" } });
  assert.equal(reset.status, 200);
  assert.equal(await A.db.one("SELECT 1 AS x FROM sessions WHERE impersonation_id = ?", [r.json.impersonation.id]), undefined);
  assert.equal(await A.db.one("SELECT 1 AS x FROM sessions WHERE user_id = ? AND platform_mfa_at IS NOT NULL", [dono.userId]), undefined);
});
