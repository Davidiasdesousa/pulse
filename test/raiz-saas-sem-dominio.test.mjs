// Producao no InstaCloud sem dominio proprio (PULSO_SAAS=1, sem PULSO_ROOT_DOMAIN): a raiz e o site
// da plataforma, e nao existe "clinica padrao" (antes a raiz mostrava a clinica mais antiga, ou seja,
// o site do primeiro cliente). O site de cada clinica segue em /c/<slug>.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_SAAS = "1";
process.env.PULSO_PUBLIC_URL = "https://app.exemplo.com";
delete process.env.PULSO_ROOT_DOMAIN;

let A;
before(async () => {
  A = await subirApp("raiz-saas");
  const u = await A.criarUsuario("dona@raiz-saas.com");
  await A.criarClinicaComDono("cli_raiz_a", u);
  await A.db.run("UPDATE clinics SET slug = 'clinica-a' WHERE id = 'cli_raiz_a'");
});
after(async () => {
  await A?.fechar();
});

test("sem dominio: /api/public/site e o site da plataforma, nao a clinica mais antiga", async () => {
  const r = await A.http("GET", "/api/public/site");
  assert.equal(r.status, 200);
  assert.equal(r.json.kind, "platform");
  assert.equal(r.json.brand.name, "Bio Leitura");
  assert.equal(r.json.signupUrl, "/cadastro");
  assert.equal(r.json.loginUrl, "/admin");
  assert.equal(r.json.clinic, undefined);
});

test("sem dominio: nao ha clinica padrao; o site da clinica so pelo slug", async () => {
  assert.equal((await A.http("GET", "/api/public/clinic")).status, 404);
  assert.equal((await A.http("GET", "/api/public/clinic/default")).status, 404);
  const r = await A.http("GET", "/api/public/clinic/clinica-a");
  assert.equal(r.status, 200);
  assert.equal(r.json.clinic.slug, "clinica-a");
});

const temBuild = fs.existsSync(path.join(process.cwd(), "dist", "index.html"));

test("sem dominio: GET / entrega o HTML com a marca da plataforma; /c/<slug> o da clinica", { skip: !temBuild && "sem dist/ (rode npm run build)" }, async () => {
  const raiz = await A.http("GET", "/");
  assert.equal(raiz.status, 200);
  assert.match(raiz.json._texto, /<meta name="pulso-host" content="root" \/>/);
  const site = await A.http("GET", "/c/clinica-a");
  assert.equal(site.status, 200);
  assert.doesNotMatch(site.json._texto, /pulso-host/);
  // O painel continua sendo o painel.
  assert.doesNotMatch((await A.http("GET", "/admin")).json._texto, /pulso-host/);
});
