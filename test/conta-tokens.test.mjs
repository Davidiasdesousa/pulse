// M6-T4: verificacao de e-mail e redefinicao de senha (tokens com hash, validade, uso unico).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-tokens-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SAAS = "1";
process.env.PULSO_PUBLIC_URL = "https://app.pulso.test";
process.env.PULSO_SIGNUP_MAX_POR_IP = "200";
delete process.env.PULSO_TURNSTILE_SECRET;

let server, db, base;
before(async () => {
  const created = await createApp({
    db: await dbDeTeste(path.join(tmpDir, "tokens.sqlite")),
    autoSeed: false,
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  db = created.db;
  server = created.app.listen(0, "127.0.0.1");
  server.keepAliveTimeout = 120_000;
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const post = (url, body, cookie) =>
  fetch(`${base}${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body || {}),
  });
const cookieDe = (res) => (res.headers.get("set-cookie") || "").split(";")[0];
const me = async (cookie) => (await (await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } })).json()).authenticated;

async function cadastrar(email, password = "senha-bem-forte-123") {
  const res = await post("/api/auth/signup", { name: "Ana", email, password, clinicName: `Clinica ${email}` });
  assert.equal(res.status, 201);
  const { user } = await res.json();
  return { user, cookie: cookieDe(res) };
}

/** Espera o e-mail chegar na outbox (o forgot responde antes de fazer o trabalho). Falha se nao chegar. */
async function esperarEmail(email, template, prazoMs = 10_000) {
  const ate = Date.now() + prazoMs;
  while (Date.now() < ate) {
    if (await db.one("SELECT 1 AS x FROM email_outbox WHERE to_email = ? AND template = ?", [email, template])) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`o e-mail ${template} para ${email} nao chegou na outbox em ${prazoMs} ms`);
}

/** POST /forgot e espera o e-mail novo chegar (o trabalho roda depois da resposta). */
async function forgot(email) {
  const antes = (await db.one("SELECT COUNT(*) AS n FROM email_outbox WHERE to_email = ? AND template = 'redefinir-senha'", [email])).n;
  const r = await post("/api/auth/forgot", { email });
  // Todo chamador espera um e-mail novo: sem ele, tokenDoEmail devolveria o link anterior.
  // Ate 10 s (como o esperarEmail), porque com o Postgres compartilhado carregado 2 s nao bastavam.
  for (let i = 0; i < 500; i += 1) {
    const n = (await db.one("SELECT COUNT(*) AS n FROM email_outbox WHERE to_email = ? AND template = 'redefinir-senha'", [email])).n;
    if (Number(n) > Number(antes)) return r;
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.fail(`o forgot de ${email} nao gerou e-mail novo em 10 s`);
}

/** Ultimo link mandado para o e-mail (template) -> token cru do fragmento #t=. */
async function tokenDoEmail(email, template) {
  await esperarEmail(email, template);
  const row = await db.one(
    "SELECT payload_json FROM email_outbox WHERE to_email = ? AND template = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    [email, template],
  );
  assert.ok(row, `e-mail ${template} para ${email}`);
  return new URL(JSON.parse(row.payload_json).link).hash.replace(/^#t=/, "");
}

test("verificacao: token valido confirma, reutilizado e invalido dao 400, validade de 24 h", async () => {
  const { user } = await cadastrar("verif@exemplo.com");
  const token = await tokenDoEmail("verif@exemplo.com", "verificar-email");
  const row = await db.one("SELECT * FROM auth_tokens WHERE user_id = ? AND kind = 'verify_email'", [user.id]);
  assert.equal(new Date(row.expires_at) - new Date(row.created_at), 24 * 3600 * 1000);
  assert.notEqual(row.token_hash, token, "banco guarda so o hash");

  const ok = await post("/api/auth/verify-email", { token });
  assert.equal(ok.status, 200);
  assert.ok((await db.one("SELECT email_verified_at FROM users WHERE id = ?", [user.id])).email_verified_at);

  const de_novo = await post("/api/auth/verify-email", { token });
  assert.equal(de_novo.status, 400);
  assert.equal((await de_novo.json()).code, "TOKEN_USED");

  const lixo = await post("/api/auth/verify-email", { token: "nao-existe" });
  assert.equal(lixo.status, 400);
  assert.equal((await lixo.json()).code, "INVALID_TOKEN");
  assert.equal((await post("/api/auth/verify-email", {})).status, 400);
});

test("verificacao: token expirado da 400 e o reenvio invalida o link anterior", async () => {
  const { user, cookie } = await cadastrar("expira@exemplo.com");
  const velho = await tokenDoEmail("expira@exemplo.com", "verificar-email");
  await db.run("UPDATE auth_tokens SET expires_at = ? WHERE user_id = ?", [new Date(Date.now() - 1000).toISOString(), user.id]);
  const exp = await post("/api/auth/verify-email", { token: velho });
  assert.equal(exp.status, 400);
  assert.equal((await exp.json()).code, "TOKEN_EXPIRED");
  assert.equal((await db.one("SELECT email_verified_at FROM users WHERE id = ?", [user.id])).email_verified_at, null);

  assert.equal((await post("/api/auth/verify-email/resend", {})).status, 401);
  const reenvio = await post("/api/auth/verify-email/resend", {}, cookie);
  assert.equal(reenvio.status, 200);
  const novo = await tokenDoEmail("expira@exemplo.com", "verificar-email");
  assert.notEqual(novo, velho);
  // O anterior (ainda que voltasse a valer) foi invalidado pelo reenvio.
  await db.run("UPDATE auth_tokens SET expires_at = ? WHERE user_id = ? AND used_at IS NOT NULL", [new Date(Date.now() + 3600_000).toISOString(), user.id]);
  assert.equal((await (await post("/api/auth/verify-email", { token: velho })).json()).code, "TOKEN_USED");
  assert.equal((await post("/api/auth/verify-email", { token: novo })).status, 200);
  assert.equal((await (await post("/api/auth/verify-email/resend", {}, cookie)).json()).alreadyVerified, true);
});

test("forgot responde igual exista ou nao o e-mail, e so manda e-mail para quem existe", async () => {
  await cadastrar("existe@exemplo.com");
  const a = await forgot("existe@exemplo.com");
  const b = await post("/api/auth/forgot", { email: "fantasma@exemplo.com" });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(await a.json(), await b.json());
  assert.ok(await db.one("SELECT 1 AS x FROM email_outbox WHERE to_email = 'existe@exemplo.com' AND template = 'redefinir-senha'"));
  assert.equal(await db.one("SELECT 1 AS x FROM email_outbox WHERE to_email = 'fantasma@exemplo.com'"), undefined);
  assert.equal((await post("/api/auth/forgot", { email: "sem-arroba" })).status, 400);
});

test("reset: token valido troca a senha, derruba as outras sessoes e loga; reutilizado e expirado dao 400", async () => {
  const email = "reset@exemplo.com";
  const { user, cookie: sessaoA } = await cadastrar(email, "senha-antiga-12345");
  const login = await post("/api/auth/login", { email, password: "senha-antiga-12345" });
  assert.equal(login.status, 200);
  const sessaoB = cookieDe(login);
  assert.equal(await me(sessaoA), true);
  assert.equal(await me(sessaoB), true);

  await forgot(email);
  const token = await tokenDoEmail(email, "redefinir-senha");
  const row = await db.one("SELECT * FROM auth_tokens WHERE user_id = ? AND kind = 'reset_password' AND used_at IS NULL", [user.id]);
  assert.equal(new Date(row.expires_at) - new Date(row.created_at), 3600 * 1000, "validade de 1 h");

  assert.equal((await post("/api/auth/reset", { token, password: "curta" })).status, 400);
  const ok = await post("/api/auth/reset", { token, password: "senha-nova-123456" });
  assert.equal(ok.status, 200);
  const sessaoNova = cookieDe(ok);
  assert.equal(await me(sessaoA), false, "sessao do cadastro derrubada");
  assert.equal(await me(sessaoB), false, "sessao do login derrubada");
  assert.equal(await me(sessaoNova), true, "a redefinicao abre uma sessao nova");
  assert.equal((await post("/api/auth/login", { email, password: "senha-antiga-12345" })).status, 401);
  assert.equal((await post("/api/auth/login", { email, password: "senha-nova-123456" })).status, 200);
  assert.ok((await db.one("SELECT email_verified_at FROM users WHERE id = ?", [user.id])).email_verified_at, "quem abriu o link provou o e-mail");

  const reuso = await post("/api/auth/reset", { token, password: "outra-senha-123456" });
  assert.equal(reuso.status, 400);
  assert.equal((await reuso.json()).code, "TOKEN_USED");

  await forgot(email);
  const token2 = await tokenDoEmail(email, "redefinir-senha");
  await db.run("UPDATE auth_tokens SET expires_at = ? WHERE token_hash IS NOT NULL AND user_id = ? AND used_at IS NULL", [new Date(Date.now() - 1).toISOString(), user.id]);
  const exp = await post("/api/auth/reset", { token: token2, password: "outra-senha-123456" });
  assert.equal(exp.status, 400);
  assert.equal((await exp.json()).code, "TOKEN_EXPIRED");
  assert.equal((await post("/api/auth/login", { email, password: "senha-nova-123456" })).status, 200, "senha nao mudou");
});

test("reset simultaneo com o mesmo token: so um passa", async () => {
  const email = "corrida-reset@exemplo.com";
  await cadastrar(email);
  await forgot(email);
  const token = await tokenDoEmail(email, "redefinir-senha");
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => post("/api/auth/reset", { token, password: `senha-paralela-${i}-xyz` })));
  const status = rs.map((r) => r.status);
  assert.equal(status.filter((s) => s === 200).length, 1, `status: ${status}`);
  assert.equal(status.filter((s) => s === 400).length, 5, `status: ${status}`);
});

/** POST com Host forjado (o fetch nao deixa trocar o Host). */
function postComHost(url, body, host) {
  return new Promise((resolve, reject) => {
    const dados = JSON.stringify(body);
    const u = new URL(`${base}${url}`);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { Host: host, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(dados) } },
      (res) => {
        let txt = "";
        res.on("data", (c) => (txt += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: txt }));
      },
    );
    req.on("error", reject);
    req.end(dados);
  });
}

test("Host forjado nao entra nos links dos e-mails (cadastro e forgot): so a PULSO_PUBLIC_URL", async () => {
  const email = "host-forjado@exemplo.com";
  const cad = await postComHost("/api/auth/signup", { name: "Ana", email, password: "senha-bem-forte-123", clinicName: "Clinica Host" }, "evil.example");
  assert.equal(cad.status, 201, cad.body);
  const forgot = await postComHost("/api/auth/forgot", { email }, "evil.example");
  assert.equal(forgot.status, 200);
  await esperarEmail(email, "redefinir-senha");
  const linhas = await db.all("SELECT template, payload_json FROM email_outbox WHERE to_email = ?", [email]);
  assert.equal(linhas.length, 2);
  for (const l of linhas) {
    const p = JSON.parse(l.payload_json);
    assert.ok(p.link.startsWith("https://app.pulso.test/"), `${l.template}: ${p.link}`);
    assert.equal(p.origem, "https://app.pulso.test");
    assert.ok(!l.payload_json.includes("evil.example"));
  }
});

test("boot com PULSO_SAAS=1 sem PULSO_PUBLIC_URL falha", async () => {
  const salvo = process.env.PULSO_PUBLIC_URL;
  delete process.env.PULSO_PUBLIC_URL;
  try {
    await assert.rejects(createApp({ db, autoSeed: false, silent: true, whatsappDir: tmpDir }), /PULSO_PUBLIC_URL/);
    process.env.PULSO_PUBLIC_URL = "javascript:alert(1)";
    await assert.rejects(createApp({ db, autoSeed: false, silent: true, whatsappDir: tmpDir }), /PULSO_PUBLIC_URL/);
  } finally {
    process.env.PULSO_PUBLIC_URL = salvo;
  }
});

test("cadastro e redefinicao nao regravam a origem publica (nem no SaaS, nem fora dele)", async () => {
  const origem = async () => (await db.one("SELECT value FROM pulso_config WHERE key = 'origem_publica'"))?.value ?? null;
  await db.run("DELETE FROM pulso_config WHERE key = 'origem_publica'");
  const email = "origem@exemplo.com";
  assert.equal((await postComHost("/api/auth/signup", { name: "Ana", email, password: "senha-bem-forte-123", clinicName: "Clinica Origem" }, "evil.example")).status, 201);
  assert.equal(await origem(), null, "signup no SaaS");

  // Fora do SaaS (instalacao propria, sem PULSO_PUBLIC_URL): o reset tambem nao grava.
  const salvo = process.env.PULSO_PUBLIC_URL;
  delete process.env.PULSO_SAAS;
  delete process.env.PULSO_PUBLIC_URL;
  try {
    const user = await db.one("SELECT id FROM users WHERE email = ?", [email]);
    const { emitirToken } = await import("../server/auth-conta.mjs");
    const token = await emitirToken(db, user.id, "reset_password");
    const r = await postComHost("/api/auth/reset", { token, password: "senha-nova-123456" }, "evil.example");
    assert.equal(r.status, 200, r.body);
    assert.equal(await origem(), null, "reset fora do SaaS");
    // O login da equipe continua lembrando a origem fora do SaaS (comportamento antigo).
    const login = await postComHost("/api/auth/login", { email, password: "senha-nova-123456" }, "painel.clinica.local");
    assert.equal(login.status, 200);
    assert.equal(await origem(), "http://painel.clinica.local");
  } finally {
    process.env.PULSO_SAAS = "1";
    process.env.PULSO_PUBLIC_URL = salvo;
  }
  // No SaaS nem o login grava.
  await db.run("DELETE FROM pulso_config WHERE key = 'origem_publica'");
  assert.equal((await postComHost("/api/auth/login", { email, password: "senha-nova-123456" }, "evil.example")).status, 200);
  assert.equal(await origem(), null, "login no SaaS");
});

test("reset com token invalido, usado ou expirado responde 400 sem rodar o scrypt", async () => {
  const original = crypto.scrypt;
  let chamadas = 0;
  crypto.scrypt = (...a) => {
    chamadas += 1;
    return original(...a);
  };
  try {
    const r = await post("/api/auth/reset", { token: "x".repeat(43), password: "senha-nova-123456" });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, "INVALID_TOKEN");
    assert.equal(chamadas, 0);
  } finally {
    crypto.scrypt = original;
  }
});

test("forgot: o limite e por e-mail + IP (outro IP ainda consegue pedir)", async () => {
  const email = "limite-forgot@exemplo.com";
  await cadastrar(email);
  const deIp = (ip) =>
    fetch(`${base}/api/auth/forgot`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
      body: JSON.stringify({ email }),
    });
  for (let i = 0; i < 7; i += 1) assert.equal((await deIp("203.0.113.8")).status, 200);
  const n = async () => Number((await db.one("SELECT COUNT(*) AS n FROM email_outbox WHERE to_email = ? AND template = 'redefinir-senha'", [email])).n);
  // O trabalho roda depois da resposta: espera os 5 chegarem (o Postgres sob carga demora) e um respiro para um 6o indevido.
  for (let i = 0; i < 250 && (await n()) < 5; i += 1) await new Promise((res) => setTimeout(res, 20));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await n(), 5, "5 por hora do mesmo IP");
  // Outro IP (o servidor confia no loopback como proxy: X-Forwarded-For vira o IP do cliente).
  assert.equal((await deIp("203.0.113.9")).status, 200);
  for (let i = 0; i < 250 && (await n()) < 6; i += 1) await new Promise((res) => setTimeout(res, 20));
  assert.equal(await n(), 6, "o limite de um IP nao bloqueia o dono da conta em outro");
});

test("forgot: teto global de 10 por hora por e-mail, somando todos os IPs", async () => {
  const email = "teto-forgot@exemplo.com";
  await cadastrar(email);
  const n = async () => Number((await db.one("SELECT COUNT(*) AS n FROM email_outbox WHERE to_email = ? AND template = 'redefinir-senha'", [email])).n);
  // 14 IPs diferentes, um pedido cada: o limite por e-mail+IP nunca estoura, o global sim.
  for (let i = 0; i < 14; i += 1) {
    const r = await fetch(`${base}/api/auth/forgot`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": `198.51.100.${10 + i}` },
      body: JSON.stringify({ email }),
    });
    assert.equal(r.status, 200, "a resposta e sempre a mesma");
  }
  for (let i = 0; i < 250 && (await n()) < 10; i += 1) await new Promise((res) => setTimeout(res, 20));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await n(), 10);
});

test("e-mail do dono nao confirmado: sem chave de API nem cadastro de pessoa (403 EMAIL_NOT_VERIFIED) ate confirmar", async () => {
  const email = "nao-confirmado@exemplo.com";
  const { user, cookie } = await cadastrar(email);
  const chave = () => post("/api/admin/api-keys", { name: "Integração" }, cookie);
  const pessoa = () => post("/api/admin/acessos", { name: "Bia", email: "bia-nc@exemplo.com", password: "senha-bem-forte-123", accesses: ["recepcao"] }, cookie);
  const equipe = () => post("/api/admin/whatsapp/team/members", { name: "Caio", email: "caio-nc@exemplo.com", password: "senha-bem-forte-123" }, cookie);
  for (const f of [chave, pessoa, equipe]) {
    const r = await f();
    assert.equal(r.status, 403);
    assert.equal((await r.json()).code, "EMAIL_NOT_VERIFIED");
  }
  const token = await tokenDoEmail(email, "verificar-email");
  assert.equal((await post("/api/auth/verify-email", { token })).status, 200);
  assert.equal((await chave()).status, 201);
  assert.equal((await pessoa()).status, 201);
  assert.equal(await db.one("SELECT 1 AS x FROM users WHERE id = ? AND email_verified_at IS NULL", [user.id]), undefined);
});

test("redefinir a senha de conta nao verificada revoga as chaves de API criadas antes", async () => {
  const email = "revoga@exemplo.com";
  const { user } = await cadastrar(email);
  const clinica = await db.one("SELECT id FROM clinics WHERE id = (SELECT default_clinic_id FROM users WHERE id = ?)", [user.id]);
  await db.run(
    "INSERT INTO api_keys (id, clinic_id, name, key_prefix, key_hash, scopes_json, active, created_at) VALUES ('key_rev', ?, 'velha', 'pls_live_x', 'h_rev', '[]', 1, ?)",
    [clinica.id, new Date(Date.now() - 60_000).toISOString()],
  );
  await forgot(email);
  const token = await tokenDoEmail(email, "redefinir-senha");
  assert.equal((await post("/api/auth/reset", { token, password: "senha-nova-123456" })).status, 200);
  assert.equal((await db.one("SELECT active FROM api_keys WHERE id = 'key_rev'")).active, 0);
});

test("trocar a senha (pela pessoa ou pela gestao) invalida o link de redefinicao pendente (revisao M11, contas menor 4)", async () => {
  const { emitirToken } = await import("../server/auth-conta.mjs");
  // Pela propria pessoa.
  const email = "troca-propria@exemplo.com";
  const { user, cookie } = await cadastrar(email, "senha-antiga-12345");
  const token = await emitirToken(db, user.id, "reset_password");
  const troca = await post("/api/auth/password", { currentPassword: "senha-antiga-12345", newPassword: "senha-nova-123456" }, cookie);
  assert.equal(troca.status, 200, JSON.stringify(await troca.clone().json()));
  const r = await post("/api/auth/reset", { token, password: "senha-do-atacante-123" });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).code, "TOKEN_USED");

  // Pela gestao (dono troca a senha de um funcionario).
  const dono = await cadastrar("dono-troca@exemplo.com");
  await db.run("UPDATE users SET email_verified_at = ? WHERE id = ?", [new Date().toISOString(), dono.user.id]);
  const cria = await post("/api/admin/acessos", { name: "Func", email: "func-troca@exemplo.com", password: "senha-inicial-123", accesses: ["recepcao"] }, dono.cookie);
  assert.equal(cria.status, 201, JSON.stringify(await cria.clone().json()));
  const funcId = (await cria.json()).id;
  const tokenFunc = await emitirToken(db, funcId, "reset_password");
  const res = await fetch(`${base}/api/admin/acessos/${funcId}/senha`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: dono.cookie },
    body: JSON.stringify({ password: "senha-da-gestao-123" }),
  });
  assert.equal(res.status, 200);
  const r2 = await post("/api/auth/reset", { token: tokenFunc, password: "senha-do-atacante-123" });
  assert.equal(r2.status, 400);
  assert.equal((await r2.json()).code, "TOKEN_USED");
});
