// M6-T6: TOTP (RFC 6238) e autenticacao da plataforma.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { inserirClinica } from "./helpers/contas.mjs";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { base32Decode, base32Encode, otpauthUri, totpGenerate, totpVerify } from "../server/platform/totp.mjs";
import { emitirCodigoAtivacao } from "../server/platform/auth.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

// RFC 6238, apendice B (SHA1, segredo ASCII "12345678901234567890", 8 digitos).
const RFC = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
  [20000000000, "65353130"],
];
const SEGREDO_RFC = Buffer.from("12345678901234567890", "ascii");

test("totpGenerate bate com os vetores do RFC 6238 (SHA1)", () => {
  for (const [t, esperado] of RFC) {
    assert.equal(totpGenerate(SEGREDO_RFC, t * 1000, { digitos: 8 }), esperado, `t=${t}`);
    // O mesmo segredo em base32 (como o app autenticador recebe).
    assert.equal(totpGenerate(base32Encode(SEGREDO_RFC), t * 1000, { digitos: 8 }), esperado);
  }
});

test("base32 (RFC 4648) ida e volta", () => {
  assert.equal(base32Encode(Buffer.from("foobar")), "MZXW6YTBOI");
  assert.equal(base32Encode(Buffer.from("f")), "MY");
  assert.equal(base32Decode("mzxw6ytboi").toString(), "foobar");
  assert.equal(base32Decode("MZXW 6YTB OI==").toString(), "foobar");
  assert.equal(base32Encode(SEGREDO_RFC), "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.throws(() => base32Decode("MZ1W"), /base32/);
});

test("totpVerify aceita 1 passo de folga e devolve o passo; recusa fora da janela e lixo", () => {
  const t = 1_700_000_000_000;
  const codigo = totpGenerate(SEGREDO_RFC, t);
  const passo = Math.floor(t / 30000);
  assert.equal(totpVerify(SEGREDO_RFC, codigo, 1, { t }), passo);
  assert.equal(totpVerify(SEGREDO_RFC, codigo, 1, { t: t + 30_000 }), passo, "celular 30 s atrasado");
  assert.equal(totpVerify(SEGREDO_RFC, codigo, 1, { t: t - 30_000 }), passo, "celular 30 s adiantado");
  assert.equal(totpVerify(SEGREDO_RFC, codigo, 1, { t: t + 90_000 }), null);
  assert.equal(totpVerify(SEGREDO_RFC, codigo, 0, { t: t + 30_000 }), null);
  assert.equal(totpVerify(SEGREDO_RFC, "abc123", 1, { t }), null);
  assert.equal(totpVerify(SEGREDO_RFC, "", 1, { t }), null);
  assert.equal(totpVerify("!!", codigo, 1, { t }), null);
});

test("otpauthUri leva emissor, conta e segredo", () => {
  const uri = otpauthUri({ secret: "ABC234", conta: "davi@pulso.app" });
  assert.match(uri, /^otpauth:\/\/totp\/Pulso:davi%40pulso\.app\?/);
  assert.match(uri, /secret=ABC234/);
  assert.match(uri, /issuer=Pulso/);
});

let A;
before(async () => {
  A = await subirApp("plat-auth");
});
after(async () => {
  await A?.fechar();
});

test("rota de plataforma: sem login 401, membro de clinica 403, admin sem 2FA 401", async () => {
  assert.equal((await A.http("GET", "/api/platform/me")).status, 401);

  const membro = await A.criarUsuario("membro@clinica.com");
  await A.criarClinicaComDono("cli_membro", membro);
  const cMembro = await A.login("membro@clinica.com");
  const r403 = await A.http("GET", "/api/platform/me", { cookie: cMembro });
  assert.equal(r403.status, 403);
  assert.equal(r403.json.code, "PLATFORM_FORBIDDEN");
  assert.equal((await A.http("GET", "/api/platform/auth/status", { cookie: cMembro })).status, 403);

  const adminId = await A.criarUsuario("sem2fa@pulso.app");
  await A.db.run("INSERT INTO platform_admins (user_id, role, created_at) VALUES (?, 'owner', ?)", [adminId, new Date().toISOString()]);
  const cAdmin = await A.login("sem2fa@pulso.app");
  const r401 = await A.http("GET", "/api/platform/me", { cookie: cAdmin });
  assert.equal(r401.status, 401);
  assert.equal(r401.json.code, "MFA_REQUIRED");
  assert.equal(r401.json.totpEnabled, false);
  const st = await A.http("GET", "/api/platform/auth/status", { cookie: cAdmin });
  assert.equal(st.status, 200);
  assert.deepEqual([st.json.totpEnabled, st.json.mfaValid, st.json.role], [false, false, "owner"]);
});

test("primeiro acesso: cadastra o TOTP cifrado, confirma e a sessao ganha platform_mfa_at", async () => {
  const userId = await A.criarUsuario("novo@pulso.app");
  await A.db.run("INSERT INTO platform_admins (user_id, role, created_at) VALUES (?, 'support', ?)", [userId, new Date().toISOString()]);
  const cookie = await A.login("novo@pulso.app");

  // Sem o codigo de ativacao da CLI, so a senha nao cadastra o autenticador (revisao M6b).
  const semCodigo = await A.http("POST", "/api/platform/auth/totp/setup", { cookie, body: {} });
  assert.equal(semCodigo.status, 403);
  assert.equal(semCodigo.json.code, "ACTIVATION_CODE_INVALID");
  const activationCode = await emitirCodigoAtivacao(A.db, userId);
  assert.match(activationCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal((await A.http("POST", "/api/platform/auth/totp/setup", { cookie, body: { activationCode: "AAAA-BBBB-CCCC" } })).status, 403);

  const setup = await A.http("POST", "/api/platform/auth/totp/setup", { cookie, body: { activationCode: activationCode.toLowerCase() } });
  assert.equal(setup.status, 200);
  // A tela recarregou: o mesmo segredo pendente volta (o QR nao muda); "gerar novo" troca.
  const deNovo = await A.http("POST", "/api/platform/auth/totp/setup", { cookie, body: { activationCode } });
  assert.equal(deNovo.json.secret, setup.json.secret);
  const novo = await A.http("POST", "/api/platform/auth/totp/setup", { cookie, body: { activationCode, novo: true } });
  assert.notEqual(novo.json.secret, setup.json.secret);
  setup.json = novo.json;
  assert.match(setup.json.secret, /^[A-Z2-7]{32}$/);
  assert.match(setup.json.uri, /^otpauth:\/\/totp\//);
  assert.match(setup.json.qrDataUrl, /^data:image\/png;base64,/);
  const linha = await A.db.one("SELECT * FROM platform_admins WHERE user_id = ?", [userId]);
  assert.match(linha.totp_secret_enc, /^enc1:/, "segredo cifrado no cofre");
  assert.ok(!linha.totp_secret_enc.includes(setup.json.secret));
  assert.equal(linha.totp_enabled_at, null);

  const errado = await A.http("POST", "/api/platform/auth/totp/confirm", { cookie, body: { code: "000000" } });
  assert.equal(errado.status, 400);
  const ok = await A.http("POST", "/api/platform/auth/totp/confirm", { cookie, body: { code: totpGenerate(setup.json.secret) } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const ses = await A.db.one("SELECT platform_mfa_at FROM sessions WHERE user_id = ? AND platform_mfa_at IS NOT NULL", [userId]);
  assert.ok(ses?.platform_mfa_at);

  const me = await A.http("GET", "/api/platform/me", { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.role, "support");
  // Depois de ativo, nao da para trocar o segredo pela web (so pela CLI); o codigo foi consumido.
  assert.equal((await A.http("POST", "/api/platform/auth/totp/setup", { cookie, body: { activationCode } })).status, 409);
  const linhaAtiva = await A.db.one("SELECT totp_activation_hash, totp_activation_expires_at FROM platform_admins WHERE user_id = ?", [userId]);
  assert.deepEqual([linhaAtiva.totp_activation_hash, linhaAtiva.totp_activation_expires_at], [null, null]);

  const acoes = (await A.db.all("SELECT action FROM platform_audit WHERE target_id = ? ORDER BY created_at, id", [userId])).map((r) => r.action);
  assert.equal(acoes.filter((a) => a === "mfa.activation_failed").length, 2);
  assert.deepEqual(acoes.filter((a) => a !== "mfa.activation_failed"), ["mfa.setup", "mfa.setup", "mfa.setup", "mfa.enroll_failed", "mfa.enroll"]);
});

test("codigo de ativacao vencido e recusado; confirmar com segredo trocado no meio nao ativa", async () => {
  const userId = await A.criarUsuario("vencido@pulso.app");
  await A.db.run("INSERT INTO platform_admins (user_id, role, created_at) VALUES (?, 'support', ?)", [userId, new Date().toISOString()]);
  const cookie = await A.login("vencido@pulso.app");
  const activationCode = await emitirCodigoAtivacao(A.db, userId, new Date(Date.now() - 25 * 3_600_000));
  const r = await A.http("POST", "/api/platform/auth/totp/setup", { cookie, body: { activationCode } });
  assert.equal(r.status, 403);
  const valido = await emitirCodigoAtivacao(A.db, userId);
  const a = await A.http("POST", "/api/platform/auth/totp/setup", { cookie, body: { activationCode: valido } });
  assert.equal(a.status, 200);
  // Outro setup troca o segredo: o codigo do segredo antigo nao ativa.
  await A.http("POST", "/api/platform/auth/totp/setup", { cookie, body: { activationCode: valido, novo: true } });
  const velho = await A.http("POST", "/api/platform/auth/totp/confirm", { cookie, body: { code: totpGenerate(a.json.secret) } });
  assert.equal(velho.status, 400);
  assert.equal((await A.db.one("SELECT totp_enabled_at FROM platform_admins WHERE user_id = ?", [userId])).totp_enabled_at, null);
});

test("login novo pede o codigo de novo; codigo reusado e recusado; 2FA vence em 12 h", async () => {
  const { userId, secret } = await A.superadmin("dono@pulso.app", "owner");
  const cookie = await A.login("dono@pulso.app");
  assert.equal((await A.http("GET", "/api/platform/me", { cookie })).status, 401, "sessao nova sem 2FA");

  // O codigo do cadastro (mesmo passo) nao vale de novo. Os codigos saem do passo gravado no banco,
  // nao do relogio: se o passo virar entre o cadastro e aqui, o "reuso" continua sendo o passo usado.
  const usado = Number((await A.db.one("SELECT totp_last_step FROM platform_admins WHERE user_id = ?", [userId])).totp_last_step);
  assert.ok(Number.isInteger(usado) && usado > 0, "o cadastro gravou o passo usado");
  const reuso = await A.http("POST", "/api/platform/auth/mfa", { cookie, body: { code: totpGenerate(secret, usado * 30_000) } });
  assert.equal(reuso.status, 400);
  const proximo = totpGenerate(secret, (usado + 1) * 30_000);
  const ok = await A.http("POST", "/api/platform/auth/mfa", { cookie, body: { code: proximo } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal((await A.http("GET", "/api/platform/me", { cookie })).status, 200);

  const treze = new Date(Date.now() - 13 * 3_600_000).toISOString();
  await A.db.run("UPDATE sessions SET platform_mfa_at = ? WHERE user_id = ? AND platform_mfa_at IS NOT NULL", [treze, userId]);
  const vencido = await A.http("GET", "/api/platform/me", { cookie });
  assert.equal(vencido.status, 401);
  assert.equal(vencido.json.code, "MFA_REQUIRED");
});

test("codigo errado em sequencia: 429 depois de 6 tentativas", async () => {
  await A.superadmin("chute@pulso.app", "support");
  const cookie = await A.login("chute@pulso.app");
  const status = [];
  for (let i = 0; i < 8; i += 1) {
    status.push((await A.http("POST", "/api/platform/auth/mfa", { cookie, body: { code: "123456" } })).status);
  }
  assert.deepEqual(status, [400, 400, 400, 400, 400, 400, 429, 429]);
});

test("CSRF: POST de outra origem e bloqueado em /api/platform", async () => {
  const r = await A.http("POST", "/api/platform/auth/mfa", { body: { code: "123456" }, headers: { Origin: "https://malicioso.example" } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, "CSRF_BLOCKED");
});

test("CLI scripts/superadmin.mjs cria, troca o papel, reinicia o TOTP e remove", async () => {
  const run = promisify(execFile);
  const script = path.resolve("scripts/superadmin.mjs");
  const t = await criarDbDeTeste({ max: 2 });
  const env = { ...process.env, DATABASE_URL: t.url };
  const abrir = async () => t.db;
  try {
    const criado = await run(process.execPath, [script, "--email", "cli@pulso.app", "--role", "owner", "--senha", "senha-bem-forte-123"], { env });
    assert.match(criado.stdout, /Codigo de ativacao .*: [A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/);
    let db = await abrir();
    const u = await db.one("SELECT id FROM users WHERE email = 'cli@pulso.app'");
    const comCodigo = await db.one("SELECT totp_activation_hash FROM platform_admins WHERE user_id = ?", [u.id]);
    assert.match(comCodigo.totp_activation_hash, /^[0-9a-f]{64}$/, "so o hash fica no banco");
    assert.ok(!criado.stdout.includes(comCodigo.totp_activation_hash));
    assert.equal((await db.one("SELECT role FROM platform_admins WHERE user_id = ?", [u.id])).role, "owner");

    await run(process.execPath, [script, "--email", "cli@pulso.app", "--role", "support"], { env });
    db = await abrir();
    assert.equal((await db.one("SELECT role FROM platform_admins WHERE user_id = ?", [u.id])).role, "support");
    await db.run("UPDATE platform_admins SET totp_secret_enc = 'enc1:x', totp_enabled_at = 'x' WHERE user_id = ?", [u.id]);
    // Sessoes abertas (comum e de plataforma) caem no reset.
    const agoraIso = new Date().toISOString();
    for (const id of ["ses_cli_a", "ses_cli_b"]) {
      await db.run(
        "INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
        [id, u.id, `hash_${id}`, agoraIso, new Date(Date.now() + 3_600_000).toISOString(), agoraIso],
      );
    }
    await assert.rejects(run(process.execPath, [script, "--email", "cli@pulso.app", "--codigo-ativacao"], { env }), "TOTP ativo: so com --reset-totp");
    // Acesso de suporte aberto pelo admin: o reset encerra (revisao M7a).
    await inserirClinica(db, { id: "cli_cli" });
    await db.run(
      "INSERT INTO impersonations (id, admin_user_id, clinic_id, reason, started_at, expires_at) VALUES ('imp_cli', ?, 'cli_cli', 'teste', ?, ?)",
      [u.id, agoraIso, new Date(Date.now() + 1_800_000).toISOString()],
    );

    const reset = await run(process.execPath, [script, "--email", "cli@pulso.app", "--reset-totp"], { env });
    assert.match(reset.stdout, /Codigo de ativacao/);
    db = await abrir();
    const pa = await db.one("SELECT * FROM platform_admins WHERE user_id = ?", [u.id]);
    assert.deepEqual([pa.totp_secret_enc, pa.totp_enabled_at], [null, null]);
    assert.equal((await db.one("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", [u.id])).n * 1, 0, "sessoes derrubadas");
    assert.ok((await db.one("SELECT ended_at FROM impersonations WHERE id = 'imp_cli'")).ended_at, "acesso de suporte encerrado");

    await run(process.execPath, [script, "--email", "cli@pulso.app", "--remover"], { env });
    db = await abrir();
    assert.equal(await db.one("SELECT 1 AS x FROM platform_admins WHERE user_id = ?", [u.id]), undefined);
    const acoes = (await db.all("SELECT action FROM platform_audit WHERE target_id = ? ORDER BY created_at", [u.id])).map((r) => r.action);
    assert.deepEqual(acoes, ["admin.create", "admin.activation_code", "admin.role", "admin.activation_code", "admin.reset_totp", "admin.activation_code", "admin.remove"]);

    await assert.rejects(run(process.execPath, [script, "--email", "naoexiste@pulso.app"], { env }));
  } finally {
    await t.drop();
  }
});

test("usuario.mjs com PULSO_SAAS=1 recusa rodar sem --clinica (antes de abrir o banco)", async () => {
  const run = promisify(execFile);
  await assert.rejects(
    run(process.execPath, [path.resolve("scripts/usuario.mjs"), "--email", "x@pulso.app", "--senha", "senha-bem-forte-123"], {
      env: { ...process.env, PULSO_SAAS: "1", DATABASE_URL: "postgres://ninguem@127.0.0.1:1/nada" },
    }),
    (e) => /PULSO_SAAS=1/.test(String(e.stderr)) && e.code === 1,
  );
});
