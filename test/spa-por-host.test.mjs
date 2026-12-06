// M8-T5: SPA por host. O site descobre a clinica por GET /api/public/site (pelo host); o painel
// (/admin, /superadmin, cadastro) so abre no app; no host da clinica so a API publica dela.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { htmlDaPlataforma } from "../server/site-plataforma.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_ROOT_DOMAIN = "localhost";
process.env.PULSO_PUBLIC_URL = "http://app.localhost:4320";
const APP = "app.localhost:4320";
const CLI_A = "clinica-a.localhost:4320";
const CUSTOM_B = "www.clinicab.com.br";
const RAIZ = "localhost:4320";

let A;
before(async () => {
  A = await subirApp("spa-host", { hostPadrao: APP });
  const ua = await A.criarUsuario("dona-a@spa.com");
  const ub = await A.criarUsuario("dona-b@spa.com");
  await A.criarClinicaComDono("cli_spa_a", ua);
  await A.criarClinicaComDono("cli_spa_b", ub);
  await A.db.run("UPDATE clinics SET slug = 'clinica-a' WHERE id = 'cli_spa_a'");
  await A.db.run("UPDATE clinics SET slug = 'clinica-b' WHERE id = 'cli_spa_b'");
  const agora = new Date().toISOString();
  await A.db.run(
    "INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, verified_at, created_at, updated_at) VALUES ('www.clinicab.com.br', 'cli_spa_b', 'active', 't', ?, ?, ?)",
    [agora, agora, agora],
  );
});
after(async () => {
  await A?.fechar();
});

const ir = (host, url, extra = {}) => A.http("GET", url, { host, headers: { "X-Forwarded-Host": "evil.com", ...(extra.headers || {}) }, ...extra });

test("app: / vai para /admin; /c/<slug> e /agendar/<slug> vao para o site da clinica em <slug>.<raiz>", async () => {
  let r = await ir(APP, "/");
  assert.deepEqual([r.status, r.headers.get("location")], [302, "http://app.localhost:4320/admin"]);
  r = await ir(APP, "/c/clinica-a");
  assert.deepEqual([r.status, r.headers.get("location")], [302, "http://clinica-a.localhost:4320/"]);
  // Mesmo com dominio proprio ativo, o redirecionamento vai para <slug>.<raiz> (revisao M8, menor 3):
  // o dominio proprio pode nao estar roteado ainda, e o subdominio sempre esta.
  r = await ir(APP, "/agendar/clinica-b");
  assert.deepEqual([r.status, r.headers.get("location")], [302, "http://clinica-b.localhost:4320/agendar"]);
  // Slug que nao existe: segue para a SPA (sem redirecionar para lugar nenhum).
  assert.notEqual((await ir(APP, "/c/nao-existe")).status, 302);
  // Sem "clinica padrao" com a raiz: o app nao tem site.
  assert.equal((await ir(APP, "/api/public/site")).status, 404);
  assert.equal((await ir(APP, "/api/public/clinic")).status, 404);
  // Links antigos de paciente (por token ou slug explicito) seguem funcionando no app.
  assert.equal((await ir(APP, "/api/public/clinic/clinica-a")).status, 200);
});

test("host da clinica: o site dela por /api/public/site; paginas do painel e do cadastro redirecionam para o app", async () => {
  const site = await ir(CLI_A, "/api/public/site");
  assert.equal(site.status, 200);
  assert.deepEqual([site.json.kind, site.json.clinic.slug], ["clinic", "clinica-a"]);
  assert.equal((await ir(CUSTOM_B, "/api/public/site")).json.clinic.slug, "clinica-b");
  assert.equal((await ir(CLI_A, "/api/public/clinic")).json.clinic.slug, "clinica-a");
  for (const [url, destino] of [
    ["/admin", "/admin"],
    ["/admin/agenda?x=1", "/admin/agenda?x=1"],
    ["/cadastro", "/cadastro"],
    ["/redefinir-senha", "/redefinir-senha"],
    ["/superadmin", "/superadmin"],
  ]) {
    const r = await ir(CLI_A, url);
    assert.deepEqual([r.status, r.headers.get("location")], [302, `http://app.localhost:4320${destino}`], url);
  }
});

test("host da clinica: so a API publica, e so da propria clinica", async () => {
  for (const url of ["/api/admin/context", "/api/auth/me", "/api/platform/me", "/api/v1/clinic", "/api/admin/domains"]) {
    const r = await ir(CLI_A, url);
    assert.deepEqual([r.status, r.json.code], [404, "NOT_FOUND"], url);
  }
  assert.equal((await A.http("POST", "/api/auth/login", { host: CLI_A, body: { email: "dona-a@spa.com", password: "x" } })).status, 404);
  assert.equal((await ir(CLI_A, "/api/public/clinic/clinica-b")).status, 404, "outra clinica pelo host de A");
  assert.equal((await ir(CLI_A, "/api/public/clinic/clinica-b/slots")).status, 404);
  assert.equal((await ir(CLI_A, "/api/public/tv/clinica-b")).status, 404);
  assert.equal((await ir(CUSTOM_B, "/api/public/clinic/clinica-a")).status, 404);
  assert.equal((await ir(CLI_A, "/api/public/clinic/clinica-a")).status, 200);
  assert.equal((await ir(CLI_A, "/api/public/clinic/cli_spa_a")).status, 200, "pelo id tambem");
});

test("raiz: site da plataforma; API so /api/public/site; painel vai para o app e /c/<slug> para a clinica", async () => {
  const site = await ir(RAIZ, "/api/public/site");
  assert.deepEqual([site.status, site.json.kind, site.json.brand.name], [200, "platform", "Bio Leitura"]);
  assert.equal(site.json.signupUrl, "http://app.localhost:4320/cadastro");
  assert.equal((await ir("www.localhost", "/api/public/site")).json.kind, "platform");
  assert.equal((await ir(RAIZ, "/api/public/clinic/clinica-a")).status, 404);
  assert.equal((await ir(RAIZ, "/api/admin/context")).status, 404);
  let r = await ir(RAIZ, "/admin");
  assert.deepEqual([r.status, r.headers.get("location")], [302, "http://app.localhost:4320/admin"]);
  r = await ir(RAIZ, "/cadastro");
  assert.equal(r.headers.get("location"), "http://app.localhost:4320/cadastro");
  r = await ir(RAIZ, "/c/clinica-a");
  assert.equal(r.headers.get("location"), "http://clinica-a.localhost:4320/");
});

test("site da plataforma (M8-T6): so planos publicos e ativos, na ordem, sem dados internos", async () => {
  const agora = new Date().toISOString();
  await A.db.run(
    `INSERT INTO plans (id, code, name, description, price_cents, billing_interval, features_json, limits_json, active, public, sort_order, created_at, updated_at) VALUES
       ('pl_privado', 'privado', 'Privado', '', 100, 'month', '["site"]', '{}', 1, 0, 0, ?, ?),
       ('pl_inativo', 'inativo', 'Inativo', '', 100, 'month', '["site"]', '{}', 0, 1, 0, ?, ?)`,
    [agora, agora, agora, agora],
  );
  const site = await ir(RAIZ, "/api/public/site");
  const ids = site.json.plans.map((p) => p.id);
  assert.ok(ids.length >= 1);
  assert.ok(!ids.includes("pl_privado") && !ids.includes("pl_inativo"), ids.join(","));
  const esperados = (await A.db.all("SELECT id FROM plans WHERE public = 1 AND active = 1 ORDER BY sort_order, price_cents, id")).map((r) => r.id);
  assert.deepEqual(ids, esperados);
  const p = site.json.plans[0];
  assert.deepEqual(Object.keys(p).sort(), ["billingInterval", "description", "features", "id", "limits", "name", "priceCents"]);
  assert.ok(Array.isArray(p.features));
});

test("htmlDaPlataforma: titulo da Bio Leitura e a marca pulso-host=root para a SPA", () => {
  const html = htmlDaPlataforma('<head><title>Pulso</title><meta name="description" content="x" /></head>');
  assert.match(html, /<title>Bio Leitura/);
  assert.match(html, /<meta name="pulso-host" content="root" \/>/);
  assert.doesNotMatch(html, /content="x"/);
});
