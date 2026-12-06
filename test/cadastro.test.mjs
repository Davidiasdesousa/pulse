// M6-T3: cadastro aberto (POST /api/auth/signup) no modo SaaS.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-cadastro-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SAAS = "1";
process.env.PULSO_PUBLIC_URL = "https://app.pulso.test";
process.env.PULSO_SIGNUP_MAX_POR_IP = "200";
delete process.env.PULSO_TURNSTILE_SECRET;

let server, db, base;
before(async () => {
  const created = await createApp({
    db: await dbDeTeste(path.join(tmpDir, "cadastro.sqlite")),
    autoSeed: false,
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  db = created.db;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  // Rajadas longas: o keep-alive padrao (5 s) fecha sockets ociosos no meio do reuso (ECONNRESET).
  server.keepAliveTimeout = 120_000;
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const fetchReal = globalThis.fetch;
function signup(body) {
  return fetchReal(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Ana Souza", password: "senha-bem-forte-123", clinicName: "Clínica Sol", ...body }),
  });
}

test("cadastro cria usuario, conta em teste, clinica com slug, dono e manda o e-mail de verificacao", async () => {
  const antes = Date.now();
  const res = await signup({ email: "Ana@Exemplo.com" });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.ok(res.headers.get("set-cookie")?.startsWith("pulso_session="), "entra logado");
  assert.equal(json.authenticated, true);
  assert.equal(json.user.email, "ana@exemplo.com");
  assert.equal(json.user.emailVerified, false);
  assert.equal(json.clinics.length, 1);
  assert.equal(json.activeClinicId, json.clinics[0].id);

  const clinic = await db.one("SELECT * FROM clinics WHERE id = ?", [json.activeClinicId]);
  assert.equal(clinic.name, "Clínica Sol");
  assert.equal(clinic.slug, "clinica-sol");
  const conta = await db.one("SELECT * FROM accounts WHERE id = ?", [clinic.account_id]);
  assert.equal(conta.owner_user_id, json.user.id);
  assert.equal(conta.status, "trial");
  const dias = (new Date(conta.trial_ends_at).getTime() - antes) / 86_400_000;
  assert.ok(dias > 13.9 && dias < 14.1, `trial de 14 dias (deu ${dias})`);
  const membro = await db.one("SELECT role FROM clinic_members WHERE user_id = ? AND clinic_id = ?", [json.user.id, clinic.id]);
  assert.equal(membro.role, "owner");

  const email = await db.one("SELECT * FROM email_outbox WHERE to_email = 'ana@exemplo.com'");
  assert.equal(email.template, "verificar-email");
  const link = JSON.parse(email.payload_json).link;
  assert.match(link, /\/verificar-email#t=[\w-]{40,}$/);
  const token = await db.one("SELECT * FROM auth_tokens WHERE user_id = ? AND kind = 'verify_email'", [json.user.id]);
  assert.ok(token && !link.includes(token.token_hash), "so o hash do token fica no banco");

  // A sessao do cadastro abre o painel da clinica nova.
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const ctx = await fetchReal(`${base}/api/admin/context`, { headers: { Cookie: cookie } });
  assert.equal(ctx.status, 200);
});

test("e-mail duplicado (qualquer caixa) responde 409 e nao cria nada", async () => {
  assert.equal((await signup({ email: "dup@exemplo.com" })).status, 201);
  const contas = (await db.one("SELECT COUNT(*) AS n FROM accounts")).n;
  const res = await signup({ email: "DUP@exemplo.com", clinicName: "Outra" });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "EMAIL_IN_USE");
  assert.equal((await db.one("SELECT COUNT(*) AS n FROM accounts")).n, contas);
});

test("validacao: campos invalidos respondem 400", async () => {
  assert.equal((await signup({ email: "x" })).status, 400);
  assert.equal((await signup({ email: "a@b.com", password: "curta" })).status, 400);
  assert.equal((await signup({ email: "a@b.com", clinicName: "" })).status, 400);
});

test("captcha (Turnstile por env): invalido 400, valido 201, fora do ar ou segredo errado 503, outro hostname 400", async () => {
  process.env.PULSO_TURNSTILE_SECRET = "segredo-teste";
  let resposta = { success: false };
  const chamadas = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://challenges.cloudflare.com/")) {
      chamadas.push(String(init.body));
      if (resposta === "erro") throw new Error("rede");
      return new Response(JSON.stringify(resposta), { headers: { "Content-Type": "application/json" } });
    }
    return fetchReal(url, init);
  };
  try {
    const semToken = await signup({ email: "cap0@exemplo.com" });
    assert.equal(semToken.status, 400);
    assert.equal((await semToken.json()).code, "CAPTCHA_INVALID");
    assert.equal(chamadas.length, 0, "sem token nem consulta a Cloudflare");

    const invalido = await signup({ email: "cap1@exemplo.com", captchaToken: "tok-ruim" });
    assert.equal(invalido.status, 400);
    assert.equal((await invalido.json()).code, "CAPTCHA_INVALID");
    assert.match(chamadas[0], /secret=segredo-teste/);
    assert.match(chamadas[0], /response=tok-ruim/);
    assert.equal(await db.one("SELECT 1 AS x FROM users WHERE email = 'cap1@exemplo.com'"), undefined);

    resposta = "erro";
    assert.equal((await signup({ email: "cap2@exemplo.com", captchaToken: "tok" })).status, 503);

    // Segredo errado (configuracao nossa): 503, nao "robo".
    resposta = { success: false, "error-codes": ["invalid-input-secret"] };
    const seg = await signup({ email: "cap4@exemplo.com", captchaToken: "tok" });
    assert.equal(seg.status, 503);
    assert.equal((await seg.json()).code, "CAPTCHA_UNAVAILABLE");

    // Token valido, mas resolvido em outro site com a mesma chave.
    resposta = { success: true, hostname: "outro-site.example" };
    const outro = await signup({ email: "cap5@exemplo.com", captchaToken: "tok" });
    assert.equal(outro.status, 400);
    assert.equal((await outro.json()).code, "CAPTCHA_INVALID");

    resposta = { success: true, hostname: "app.pulso.test" };
    assert.equal((await signup({ email: "cap3@exemplo.com", captchaToken: "tok-bom" })).status, 201);

    const me = await (await fetchReal(`${base}/api/auth/me`)).json();
    assert.equal(me.turnstileSiteKey, "");
  } finally {
    globalThis.fetch = fetchReal;
    delete process.env.PULSO_TURNSTILE_SECRET;
  }
});

test("20 cadastros simultaneos com o mesmo nome de clinica geram 20 slugs unicos", async () => {
  const rs = await Promise.all(
    Array.from({ length: 20 }, (_, i) => signup({ email: `corrida${i}@exemplo.com`, clinicName: "Clínica Igual" })),
  );
  const status = rs.map((r) => r.status);
  assert.deepEqual(status, Array(20).fill(201), `status: ${status}`);
  const slugs = (await db.all("SELECT slug FROM clinics WHERE name = 'Clínica Igual'")).map((r) => r.slug);
  assert.equal(slugs.length, 20);
  assert.equal(new Set(slugs).size, 20, `slugs repetidos: ${slugs}`);
  assert.ok(slugs.includes("clinica-igual"));
});

test("20 cadastros simultaneos com o mesmo e-mail: um 201 e dezenove 409", async () => {
  const rs = await Promise.all(Array.from({ length: 20 }, () => signup({ email: "mesmo@exemplo.com" })));
  const status = rs.map((r) => r.status).sort();
  assert.equal(status.filter((s) => s === 201).length, 1, `status: ${status}`);
  assert.equal(status.filter((s) => s === 409).length, 19, `status: ${status}`);
});

test("modo SaaS: /setup responde 404 e o /me nao pede instalacao", async () => {
  const setup = await fetchReal(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "X", email: "x@x.com", password: "senha-bem-forte-123" }),
  });
  assert.equal(setup.status, 404);
  const me = await (await fetchReal(`${base}/api/auth/me`)).json();
  assert.equal(me.needsSetup, false);
  assert.equal(me.signupOpen, true);
  // Sem SMTP o link de redefinicao nunca chegaria: a tela nao oferece.
  assert.equal(me.passwordResetAvailable, false);
  process.env.PULSO_SMTP_HOST = "smtp.exemplo.com";
  try {
    assert.equal((await (await fetchReal(`${base}/api/auth/me`)).json()).passwordResetAvailable, true);
  } finally {
    delete process.env.PULSO_SMTP_HOST;
  }
});

test("boot SaaS: Turnstile com segredo e sem chave do site falha; sem SMTP avisa alto no log", async () => {
  const { validarConfigSaas } = await import("../server/contas.mjs");
  const env = { PULSO_SAAS: "1", PULSO_PUBLIC_URL: "https://app.pulso.test" };
  const avisos = [];
  const log = { error: (m) => avisos.push(m) };
  assert.throws(() => validarConfigSaas({ ...env, PULSO_TURNSTILE_SECRET: "x" }, log), /PULSO_TURNSTILE_SITE_KEY/);
  validarConfigSaas(env, log);
  assert.equal(avisos.length, 1);
  assert.match(avisos[0], /PULSO_SMTP_HOST/);
  validarConfigSaas({ ...env, PULSO_SMTP_HOST: "smtp.x", PULSO_TURNSTILE_SECRET: "x", PULSO_TURNSTILE_SITE_KEY: "y" }, log);
  assert.equal(avisos.length, 1, "configurado: sem aviso");
  validarConfigSaas({}, log); // fora do SaaS nada e exigido
});

test("boot SaaS em producao com https exige PULSO_TRUST_PROXY (M10-T5: atras do Traefik, sem ele o cookie sai sem Secure e todo IP e o do proxy)", async () => {
  const { validarConfigSaas } = await import("../server/contas.mjs");
  const log = { error: () => {} };
  const prod = { PULSO_SAAS: "1", PULSO_PUBLIC_URL: "https://app.pulso.test", PULSO_SMTP_HOST: "smtp.x", NODE_ENV: "production", PULSO_SECRET_KEY: "b".repeat(64) };
  assert.throws(() => validarConfigSaas(prod, log), /PULSO_TRUST_PROXY/);
  assert.throws(() => validarConfigSaas({ ...prod, PULSO_TRUST_PROXY: "  " }, log), /PULSO_TRUST_PROXY/);
  validarConfigSaas({ ...prod, PULSO_TRUST_PROXY: "10.0.0.0/8" }, log);
  // Fora de producao (dev, testes) ou com http (dev local), nao exige.
  validarConfigSaas({ ...prod, NODE_ENV: "development" }, log);
  validarConfigSaas({ ...prod, PULSO_PUBLIC_URL: "http://app.localhost:4320" }, log);
});

test("boot SaaS em producao: PULSO_TRUST_PROXY booleano e recusado; aceita saltos ou lista de IP/CIDR (revisao M11, contas menor 2)", async () => {
  const { validarConfigSaas } = await import("../server/contas.mjs");
  const log = { error: () => {} };
  const prod = { PULSO_SAAS: "1", PULSO_PUBLIC_URL: "https://app.pulso.test", PULSO_SMTP_HOST: "smtp.x", NODE_ENV: "production", PULSO_SECRET_KEY: "a".repeat(64) };
  // `true` confia em qualquer X-Forwarded-For do cliente: todo limitador por IP fica contornavel.
  for (const ruim of ["true", "TRUE", "false", "0", "-1", "1.5", "sim", "10.0.0.0/33", "10.0.0.300", "10.0.0.0/8, true"]) {
    assert.throws(() => validarConfigSaas({ ...prod, PULSO_TRUST_PROXY: ruim }, log), /PULSO_TRUST_PROXY/, ruim);
  }
  for (const bom of ["1", "2", "10.0.0.0/8", "10.0.0.0/8, 172.16.0.0/12", "127.0.0.1", "fd00::/8", "loopback, uniquelocal"]) {
    validarConfigSaas({ ...prod, PULSO_TRUST_PROXY: bom }, log);
  }
  // Fora de producao continua livre (dev atras de qualquer coisa).
  validarConfigSaas({ ...prod, NODE_ENV: "development", PULSO_TRUST_PROXY: "true" }, log);
});

test("fora do modo SaaS o cadastro nao existe (404)", async () => {
  delete process.env.PULSO_SAAS;
  try {
    assert.equal((await signup({ email: "fora@exemplo.com" })).status, 404);
    const me = await (await fetchReal(`${base}/api/auth/me`)).json();
    assert.equal(me.signupOpen, false);
  } finally {
    process.env.PULSO_SAAS = "1";
  }
});

test("e-mail com <>, :, ;, virgula ou espaco e recusado no cadastro e no forgot", async () => {
  for (const email of ["a<b>@x.com", "a@x.com,b@y.com", "a;b@x.com", "a b@x.com", "a:b@x.com", '"a"@x.com']) {
    const r = await signup({ email });
    assert.equal(r.status, 400, email);
    assert.equal((await r.json()).code, "INVALID_EMAIL", email);
    const f = await fetchReal(`${base}/api/auth/forgot`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.7" },
      body: JSON.stringify({ email }),
    });
    assert.equal(f.status, 400, `forgot ${email}`);
  }
  assert.equal((await signup({ email: "ana.b+teste@sub.exemplo.com.br" })).status, 201);
});

test("boot SaaS em producao exige PULSO_SECRET_KEY valida (revisao M11, publico menor 1: api e worker com a mesma chave)", async () => {
  const { validarConfigSaas } = await import("../server/contas.mjs");
  const log = { error: () => {} };
  const prod = { PULSO_SAAS: "1", PULSO_PUBLIC_URL: "https://app.pulso.test", PULSO_SMTP_HOST: "smtp.x", NODE_ENV: "production", PULSO_TRUST_PROXY: "1" };
  assert.throws(() => validarConfigSaas(prod, log), /PULSO_SECRET_KEY/);
  assert.throws(() => validarConfigSaas({ ...prod, PULSO_SECRET_KEY: "   " }, log), /PULSO_SECRET_KEY/);
  assert.throws(() => validarConfigSaas({ ...prod, PULSO_SECRET_KEY: "curta" }, log), /PULSO_SECRET_KEY/);
  validarConfigSaas({ ...prod, PULSO_SECRET_KEY: "c".repeat(64) }, log);
  validarConfigSaas({ ...prod, PULSO_SECRET_KEY: Buffer.alloc(32, 7).toString("base64") }, log);
  // Tambem com http em producao (o arquivo gerado por processo nao e compartilhado).
  assert.throws(() => validarConfigSaas({ ...prod, PULSO_PUBLIC_URL: "http://app.pulso.test" }, log), /PULSO_SECRET_KEY/);
  // Fora de producao, o arquivo local segue valendo.
  validarConfigSaas({ ...prod, NODE_ENV: "development" }, log);
});
