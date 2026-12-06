// Revisao M11 (publico I-3): o HSTS com includeSubDomains so sai nos hosts da plataforma (raiz,
// app, <slug>.<raiz>). No dominio proprio da clinica sai so max-age: um ano de includeSubDomains
// quebraria os outros subdominios dela sem HTTPS (webmail, intranet), sem volta pelo servidor.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";

const RAIZ = "pulso.test";
process.env.PULSO_ROOT_DOMAIN = RAIZ;
process.env.PULSO_PUBLIC_URL = `http://app.${RAIZ}`;

let S;
before(async () => {
  S = await subirApp("hsts-host");
  const dono = await S.criarUsuario("dono@hsts.test");
  await S.criarClinicaComDono("cli_hsts", dono);
  await S.db.run("UPDATE clinics SET slug = 'clinica-hsts' WHERE id = 'cli_hsts'");
  const agora = new Date().toISOString();
  await S.db.run("INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, verified_at, created_at, updated_at) VALUES ('clinicaexemplo.com.br', 'cli_hsts', 'active', 't', ?, ?, ?)", [agora, agora, agora]);
});
after(async () => {
  delete process.env.PULSO_ROOT_DOMAIN;
  delete process.env.PULSO_PUBLIC_URL;
  await S?.fechar();
});

const HTTPS = { "X-Forwarded-Proto": "https" };
const hsts = async (host, url = "/api/public/site") => (await S.http("GET", url, { host, headers: HTTPS })).headers.get("strict-transport-security");

test("hosts da plataforma: max-age com includeSubDomains", async () => {
  assert.equal(await hsts(`app.${RAIZ}`, "/api/health"), "max-age=31536000; includeSubDomains");
  assert.equal(await hsts(RAIZ), "max-age=31536000; includeSubDomains");
  assert.equal(await hsts(`clinica-hsts.${RAIZ}`), "max-age=31536000; includeSubDomains");
});

test("dominio proprio da clinica (ativo ou nao): so max-age, sem includeSubDomains", async () => {
  assert.equal(await hsts("clinicaexemplo.com.br"), "max-age=31536000");
  assert.equal(await hsts("www.outro-dominio.com.br"), "max-age=31536000");
  // Subdominio de dois niveis da raiz nao e da plataforma.
  assert.equal(await hsts(`a.b.${RAIZ}`), "max-age=31536000");
});

test("sem HTTPS nao ha HSTS", async () => {
  assert.equal((await S.http("GET", "/api/public/site", { host: RAIZ })).headers.get("strict-transport-security"), null);
});
