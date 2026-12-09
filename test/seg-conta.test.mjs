// Frente SEG (porte do projeto original): 2FA da equipe da clinica, bloqueio da sessao e politica de
// seguranca da clinica (2FA obrigatorio, bloqueio por inatividade).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { totpGenerate } from "../server/platform/totp.mjs";
import { decryptSecret } from "../server/secrets.mjs";
import { SENHA, subirApp } from "./helpers/plataforma.mjs";

/** @type {Awaited<ReturnType<typeof subirApp>>} */
let A;

before(async () => {
  A = await subirApp("seg-conta");
});
after(async () => {
  await A?.fechar();
});

const proximoCodigo = (secret) => totpGenerate(secret, Date.now() + 30_000);

/** Liga o 2FA da sessao e devolve o segredo e os codigos de recuperacao. */
async function ligar2fa(cookie) {
  const setup = await A.http("POST", "/api/auth/2fa/setup", { cookie, body: {} });
  assert.equal(setup.status, 200, JSON.stringify(setup.json));
  const en = await A.http("POST", "/api/auth/2fa/enable", { cookie, body: { currentPassword: SENHA, code: totpGenerate(setup.json.secret) } });
  assert.equal(en.status, 200, JSON.stringify(en.json));
  return { secret: setup.json.secret, codigos: en.json.recoveryCodes, setup: setup.json };
}

async function membro(clinicId, email, { accesses = "profissional", professionalId = null } = {}) {
  const userId = await A.criarUsuario(email);
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, professional_id, created_at) VALUES (?, ?, 'atendente', ?, ?, ?)", [
    userId,
    clinicId,
    accesses,
    professionalId,
    new Date().toISOString(),
  ]);
  await A.db.run("UPDATE users SET default_clinic_id = ? WHERE id = ?", [clinicId, userId]);
  return userId;
}

test("2FA: setup cifrado no cofre (v2 do usuario), enable pede senha e codigo, recuperacao so como HMAC", async () => {
  const userId = await A.criarUsuario("dono-2fa@seg.test");
  await A.criarClinicaComDono("cli_seg_2fa", userId);
  const cookie = await A.login("dono-2fa@seg.test");

  const st0 = await A.http("GET", "/api/auth/2fa/status", { cookie });
  assert.deepEqual(st0.json, { enabled: false, verifiedAt: null, recoveryCodesRemaining: 0 });

  const setup = await A.http("POST", "/api/auth/2fa/setup", { cookie, body: {} });
  assert.equal(setup.status, 200);
  assert.match(setup.json.otpauthUrl, /^otpauth:\/\/totp\/Bio%20Leitura:/);
  assert.match(setup.json.otpauthUrl, /issuer=Bio\+Leitura/);
  assert.match(setup.json.qrDataUrl, /^data:image\/png;base64,/);
  const linha = await A.db.one("SELECT totp_secret_enc, totp_enabled FROM users WHERE id = ?", [userId]);
  assert.match(linha.totp_secret_enc, new RegExp(`^v2:${userId}:`), "segredo no v2 preso ao usuario");
  assert.ok(!linha.totp_secret_enc.includes(setup.json.secret));
  assert.equal(decryptSecret(linha.totp_secret_enc, { clinicId: userId }), setup.json.secret);
  assert.equal(decryptSecret(linha.totp_secret_enc, { clinicId: "usr_outro" }), "", "nao abre como de outro usuario");
  assert.equal(Number(linha.totp_enabled), 0);

  // Senha errada e codigo errado nao ligam.
  const semSenha = await A.http("POST", "/api/auth/2fa/enable", { cookie, body: { currentPassword: "errada-123456", code: totpGenerate(setup.json.secret) } });
  assert.equal(semSenha.status, 401);
  const codigoErrado = await A.http("POST", "/api/auth/2fa/enable", { cookie, body: { currentPassword: SENHA, code: "000000" } });
  assert.equal(codigoErrado.status, 400);
  assert.equal(codigoErrado.json.code, "INVALID_TOTP");

  const en = await A.http("POST", "/api/auth/2fa/enable", { cookie, body: { currentPassword: SENHA, code: totpGenerate(setup.json.secret) } });
  assert.equal(en.status, 200, JSON.stringify(en.json));
  assert.equal(en.json.recoveryCodes.length, 8);
  for (const c of en.json.recoveryCodes) assert.match(c, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  const depois = await A.db.one("SELECT totp_recovery_hashes_json, totp_enabled FROM users WHERE id = ?", [userId]);
  assert.equal(Number(depois.totp_enabled), 1);
  for (const c of en.json.recoveryCodes) assert.ok(!depois.totp_recovery_hashes_json.includes(c.replace("-", "")), "codigo nao fica em claro");

  const st1 = await A.http("GET", "/api/auth/2fa/status", { cookie });
  assert.equal(st1.json.enabled, true);
  assert.equal(st1.json.recoveryCodesRemaining, 8);
  const me = await A.http("GET", "/api/auth/me", { cookie });
  assert.equal(me.json.user.totpEnabled, true);

  // Ja ligado: setup recusa.
  assert.equal((await A.http("POST", "/api/auth/2fa/setup", { cookie, body: {} })).status, 409);
});

test("login com 2FA: sem codigo pede, codigo certo entra uma vez so, recuperacao vale uma vez, errado falha", async () => {
  const userId = await A.criarUsuario("login-2fa@seg.test");
  await A.criarClinicaComDono("cli_seg_login", userId);
  const cookie = await A.login("login-2fa@seg.test");
  const { secret, codigos } = await ligar2fa(cookie);

  const semCodigo = await A.http("POST", "/api/auth/login", { body: { email: "login-2fa@seg.test", password: SENHA } });
  assert.equal(semCodigo.status, 401);
  assert.equal(semCodigo.json.code, "TOTP_REQUIRED");
  assert.equal(semCodigo.setCookies.length, 0, "sem sessao");

  const errado = await A.http("POST", "/api/auth/login", { body: { email: "login-2fa@seg.test", password: SENHA, totpCode: "123456" } });
  assert.equal(errado.status, 401);
  assert.equal(errado.json.code, "INVALID_TOTP");

  const codigo = proximoCodigo(secret);
  const ok = await A.http("POST", "/api/auth/login", { body: { email: "login-2fa@seg.test", password: SENHA, totpCode: codigo } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(ok.setCookies.length > 0);
  const replay = await A.http("POST", "/api/auth/login", { body: { email: "login-2fa@seg.test", password: SENHA, totpCode: codigo } });
  assert.equal(replay.status, 401, "o mesmo codigo nao vale duas vezes");

  const rec = await A.http("POST", "/api/auth/login", { body: { email: "login-2fa@seg.test", password: SENHA, totpCode: codigos[0].toLowerCase() } });
  assert.equal(rec.status, 200, "codigo de recuperacao (qualquer caixa)");
  const rec2 = await A.http("POST", "/api/auth/login", { body: { email: "login-2fa@seg.test", password: SENHA, totpCode: codigos[0] } });
  assert.equal(rec2.status, 401, "recuperacao usada nao vale de novo");
  const st = await A.http("GET", "/api/auth/2fa/status", { cookie: rec.setCookies.map((c) => c.split(";")[0]).join("; ") });
  assert.equal(st.json.recoveryCodesRemaining, 7);

  const trilha = await A.db.all("SELECT action, meta_json FROM audit_log WHERE user_id = ? AND action IN ('auth.login', 'auth.totp_failed') ORDER BY seq", [userId]);
  assert.ok(trilha.some((l) => l.action === "auth.login" && JSON.parse(l.meta_json).mfa === "recuperacao"));
  assert.ok(trilha.some((l) => l.action === "auth.totp_failed"));
});

test("desligar o 2FA pede senha e codigo; redefinir a senha com 2FA nao entra sem o codigo", async () => {
  const userId = await A.criarUsuario("off-2fa@seg.test");
  await A.criarClinicaComDono("cli_seg_off", userId);
  const cookie = await A.login("off-2fa@seg.test");
  const { codigos } = await ligar2fa(cookie);

  const semCodigo = await A.http("POST", "/api/auth/2fa/disable", { cookie, body: { currentPassword: SENHA, code: "" } });
  assert.equal(semCodigo.status, 401);
  const off = await A.http("POST", "/api/auth/2fa/disable", { cookie, body: { currentPassword: SENHA, code: codigos[1] } });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  const linha = await A.db.one("SELECT totp_enabled, totp_secret_enc, totp_recovery_hashes_json FROM users WHERE id = ?", [userId]);
  assert.deepEqual([Number(linha.totp_enabled), linha.totp_secret_enc, linha.totp_recovery_hashes_json], [0, "", "[]"]);

  // Liga de novo e redefine a senha pelo link: a senha troca, mas a sessao nao e criada.
  await ligar2fa(cookie);
  // Token gravado como o /forgot grava (sha256 do token cru).
  const crypto = await import("node:crypto");
  const cru = crypto.randomBytes(24).toString("base64url");
  const hash = crypto.createHash("sha256").update(cru, "utf8").digest("hex");
  await A.db.run("INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at, created_at) VALUES (?, ?, 'reset_password', ?, ?, ?)", [
    `atk_seg_${Date.now()}`,
    userId,
    hash,
    new Date(Date.now() + 3_600_000).toISOString(),
    new Date().toISOString(),
  ]);
  const r = await A.http("POST", "/api/auth/reset", { body: { token: cru, password: "senha-nova-bem-forte-456" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.authenticated, false);
  assert.equal(r.json.totpRequired, true);
  assert.equal(r.setCookies.filter((c) => /pulso_session=[^;]/.test(c)).length, 0, "nenhuma sessao aberta pelo link");
});

test("bloqueio da sessao: 423 em todo dado, /me avisa, desbloqueio com senha (e codigo com 2FA)", async () => {
  const userId = await A.criarUsuario("lock@seg.test");
  await A.criarClinicaComDono("cli_seg_lock", userId);
  const cookie = await A.login("lock@seg.test");
  assert.equal((await A.http("GET", "/api/admin/context", { cookie })).status, 200);

  const lock = await A.http("POST", "/api/auth/session/lock", { cookie, body: { reason: "idle_timeout" } });
  assert.equal(lock.status, 200);
  assert.equal(lock.json.locked, true);
  for (const url of ["/api/admin/context", "/api/admin/patients", "/api/admin/appointments"]) {
    const r = await A.http("GET", url, { cookie });
    assert.equal(r.status, 423, url);
    assert.equal(r.json.code, "SESSION_LOCKED");
  }
  assert.equal((await A.http("GET", "/api/auth/2fa/status", { cookie })).status, 423);
  assert.equal((await A.http("POST", "/api/auth/password", { cookie, body: { currentPassword: SENHA, newPassword: "outra-senha-forte-1" } })).status, 423);
  const me = await A.http("GET", "/api/auth/me", { cookie });
  assert.equal(me.json.authenticated, true);
  assert.equal(me.json.locked, true);

  const errada = await A.http("POST", "/api/auth/session/unlock", { cookie, body: { password: "senha-errada-99" } });
  assert.equal(errada.status, 401);
  const ok = await A.http("POST", "/api/auth/session/unlock", { cookie, body: { password: SENHA } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal((await A.http("GET", "/api/admin/context", { cookie })).status, 200);

  // Com 2FA o desbloqueio pede o codigo tambem.
  const { secret } = await ligar2fa(cookie);
  await A.http("POST", "/api/auth/session/lock", { cookie, body: {} });
  const semCodigo = await A.http("POST", "/api/auth/session/unlock", { cookie, body: { password: SENHA } });
  assert.equal(semCodigo.status, 401);
  assert.equal(semCodigo.json.code, "TOTP_REQUIRED");
  const comCodigo = await A.http("POST", "/api/auth/session/unlock", { cookie, body: { password: SENHA, totpCode: proximoCodigo(secret) } });
  assert.equal(comCodigo.status, 200, JSON.stringify(comCodigo.json));
  const acoes = (await A.db.all("SELECT action FROM audit_log WHERE user_id = ? AND action LIKE 'auth.session_%'", [userId])).map((r) => r.action);
  assert.ok(acoes.includes("auth.session_locked") && acoes.includes("auth.session_unlocked") && acoes.includes("auth.session_unlock_failed"));
});

test("politica: so a gestao muda; limites do tempo; exigir 2FA so com o proprio 2FA; quem ve prontuario sem 2FA fica barrado", async () => {
  const dono = await A.criarUsuario("dono-pol@seg.test");
  await A.criarClinicaComDono("cli_seg_pol", dono);
  const cDono = await A.login("dono-pol@seg.test");
  await membro("cli_seg_pol", "prof-pol@seg.test", { accesses: "profissional" });
  await membro("cli_seg_pol", "rec-pol@seg.test", { accesses: "recepcao" });
  const cProf = await A.login("prof-pol@seg.test");
  const cRec = await A.login("rec-pol@seg.test");

  const pol = await A.http("GET", "/api/admin/clinic/security-policy", { cookie: cDono });
  assert.deepEqual(pol.json, { professionalScope: "clinic", clinicalIdleTimeoutMin: 15, require2faClinical: false, meuTotpAtivo: false });
  assert.equal((await A.http("PATCH", "/api/admin/clinic/security-policy", { cookie: cProf, body: { clinicalIdleTimeoutMin: 5 } })).status, 403);
  assert.equal((await A.http("PATCH", "/api/admin/clinic/security-policy", { cookie: cDono, body: { clinicalIdleTimeoutMin: 3 } })).status, 400);
  assert.equal((await A.http("PATCH", "/api/admin/clinic/security-policy", { cookie: cDono, body: { clinicalIdleTimeoutMin: 121 } })).status, 400);
  const zero = await A.http("PATCH", "/api/admin/clinic/security-policy", { cookie: cDono, body: { clinicalIdleTimeoutMin: 0 } });
  assert.equal(zero.json.clinicalIdleTimeoutMin, 0);
  const dez = await A.http("PATCH", "/api/admin/clinic/security-policy", { cookie: cDono, body: { clinicalIdleTimeoutMin: 10 } });
  assert.deepEqual(dez.json, { professionalScope: "clinic", clinicalIdleTimeoutMin: 10, require2faClinical: false });
  const ctx = await A.http("GET", "/api/admin/context", { cookie: cProf });
  assert.equal(ctx.json.clinic.clinicalIdleTimeoutMin, 10, "o contexto leva o tempo para a tela");

  const semMeu2fa = await A.http("PATCH", "/api/admin/clinic/security-policy", { cookie: cDono, body: { require2faClinical: true } });
  assert.equal(semMeu2fa.status, 409);
  assert.equal(semMeu2fa.json.code, "TOTP_REQUIRED_FIRST");
  await ligar2fa(cDono);
  const exigir = await A.http("PATCH", "/api/admin/clinic/security-policy", { cookie: cDono, body: { require2faClinical: true } });
  assert.equal(exigir.status, 200);
  assert.equal(exigir.json.require2faClinical, true);
  assert.equal(exigir.json.clinicalIdleTimeoutMin, 10, "o tempo ficou");

  // Profissional sem 2FA: contexto e perfil sim, pacientes nao. Recepcao (sem prontuario) segue.
  assert.equal((await A.http("GET", "/api/admin/context", { cookie: cProf })).status, 200);
  const barrado = await A.http("GET", "/api/admin/patients", { cookie: cProf });
  assert.equal(barrado.status, 403);
  assert.equal(barrado.json.code, "TOTP_REQUIRED_BY_POLICY");
  assert.equal((await A.http("GET", "/api/admin/patients", { cookie: cRec })).status, 200);
  assert.equal((await A.http("GET", "/api/admin/patients", { cookie: cDono })).status, 200, "o dono ja tem 2FA");
  await ligar2fa(cProf);
  assert.equal((await A.http("GET", "/api/admin/patients", { cookie: cProf })).status, 200, "ligou o 2FA, passa");

  const trilha = await A.db.all("SELECT action FROM audit_log WHERE clinic_id = 'cli_seg_pol' AND action IN ('clinic.security_policy.updated', 'access.denied_2fa_policy')");
  assert.ok(trilha.some((t) => t.action === "clinic.security_policy.updated"));
  assert.ok(trilha.some((t) => t.action === "access.denied_2fa_policy"));
});

test("sessao de suporte (impersonacao) nao mexe no 2FA nem bloqueia", async () => {
  const dono = await A.criarUsuario("dono-sup@seg.test");
  await A.criarClinicaComDono("cli_seg_sup", dono);
  const adm = await A.superadmin("adm-sup@seg.test");
  const imp = await A.http("POST", "/api/platform/impersonate", { cookie: adm.cookie, body: { clinicId: "cli_seg_sup", reason: "Teste de suporte da frente SEG" } });
  assert.equal(imp.status, 201, JSON.stringify(imp.json));
  const sup = imp.setCookies.find((c) => c.startsWith("pulso_suporte="));
  const cookieSup = `${adm.cookie}; ${sup.split(";")[0]}`;
  assert.equal((await A.http("POST", "/api/auth/2fa/setup", { cookie: cookieSup, body: {} })).status, 403);
  assert.equal((await A.http("POST", "/api/auth/session/lock", { cookie: cookieSup, body: {} })).status, 403);
});

test("gestao desliga o 2FA de quem perdeu o celular (so quem e so desta clinica); a pessoa sai de todos os aparelhos", async () => {
  const dono = await A.criarUsuario("dono-rec@seg.test");
  await A.criarClinicaComDono("cli_seg_rec", dono);
  await A.criarClinicaComDono("cli_seg_rec_outra", await A.criarUsuario("dono-outra@seg.test"));
  const cDono = await A.login("dono-rec@seg.test");
  const prof = await membro("cli_seg_rec", "prof-rec@seg.test");
  const cProf = await A.login("prof-rec@seg.test");
  await ligar2fa(cProf);
  const dupla = await membro("cli_seg_rec", "dupla-rec@seg.test");
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, created_at) VALUES (?, 'cli_seg_rec_outra', 'atendente', 'recepcao', ?)", [dupla, new Date().toISOString()]);
  await A.db.run("UPDATE users SET totp_enabled = 1 WHERE id = ?", [dupla]);

  const lista = await A.http("GET", "/api/admin/acessos", { cookie: cDono });
  assert.equal(lista.json.members.find((m) => m.id === prof).totpEnabled, true);
  assert.equal((await A.http("POST", `/api/admin/acessos/${prof}/desligar-2fa`, { cookie: cProf, body: {} })).status, 403, "so a gestao");
  const fora = await A.http("POST", `/api/admin/acessos/${dupla}/desligar-2fa`, { cookie: cDono, body: {} });
  assert.equal(fora.status, 403, "quem tem acesso em outra clinica cuida do proprio 2FA");
  const ok = await A.http("POST", `/api/admin/acessos/${prof}/desligar-2fa`, { cookie: cDono, body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const linha = await A.db.one("SELECT totp_enabled, totp_secret_enc FROM users WHERE id = ?", [prof]);
  assert.deepEqual([Number(linha.totp_enabled), linha.totp_secret_enc], [0, ""]);
  assert.equal((await A.http("GET", "/api/admin/context", { cookie: cProf })).status, 401, "saiu dos aparelhos");
  assert.equal((await A.http("POST", `/api/admin/acessos/${prof}/desligar-2fa`, { cookie: cDono, body: {} })).status, 409);
  assert.ok(await A.db.one("SELECT 1 AS ok FROM audit_log WHERE clinic_id = 'cli_seg_rec' AND action = 'staff.totp_reset'"));
});
