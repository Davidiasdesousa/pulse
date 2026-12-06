// M8-T2: dominio proprio da clinica. Cadastro, verificacao do TXT `_pulso.<dominio>` com
// resolvedor injetado, remocao, isolamento entre clinicas e o host so servindo depois da
// verificacao.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_ROOT_DOMAIN = "localhost";
process.env.PULSO_PUBLIC_URL = "http://app.localhost:4320";
const APP = "app.localhost:4320";

/** TXT publicados no "DNS" falso: nome -> lista de registros (cada um em pedacos). */
const dnsFalso = new Map();
let consultas = 0;
async function resolverTxt(nome) {
  consultas += 1;
  if (!dnsFalso.has(nome)) throw Object.assign(new Error("nao achou"), { code: "ENOTFOUND" });
  return dnsFalso.get(nome);
}

let A, donaA, donaB, recepcao;
before(async () => {
  A = await subirApp("dominios", { hostPadrao: APP, resolverTxt });
  const ua = await A.criarUsuario("dona-a@dominios.com");
  const ub = await A.criarUsuario("dona-b@dominios.com");
  const ur = await A.criarUsuario("recepcao@dominios.com");
  await A.criarClinicaComDono("cli_dom_a", ua);
  await A.criarClinicaComDono("cli_dom_b", ub);
  await A.db.run("UPDATE clinics SET slug = 'dom-a' WHERE id = 'cli_dom_a'");
  await A.db.run("UPDATE clinics SET slug = 'dom-b' WHERE id = 'cli_dom_b'");
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, created_at) VALUES (?, 'cli_dom_a', 'atendente', 'recepcao', ?)", [ur, new Date().toISOString()]);
  donaA = await A.login("dona-a@dominios.com");
  donaB = await A.login("dona-b@dominios.com");
  recepcao = await A.login("recepcao@dominios.com");
});
after(async () => {
  await A?.fechar();
});

test("cadastro: valida o nome, recusa a raiz da plataforma e devolve as instrucoes de DNS", async () => {
  for (const domain of ["", "nao valido", "localhost", "x.localhost", "10.0.0.1", "a".repeat(70) + ".com"]) {
    const r = await A.http("POST", "/api/admin/domains", { cookie: donaA, body: { domain } });
    assert.equal(r.status, 400, domain);
    assert.equal(r.json.code, "DOMAIN_INVALID");
  }
  const r = await A.http("POST", "/api/admin/domains", { cookie: donaA, body: { domain: "WWW.ClinicaA.com.br." } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.domain.domain, "www.clinicaa.com.br");
  assert.equal(r.json.domain.status, "pending");
  assert.equal(r.json.domain.dns.txt.name, "_pulso.www.clinicaa.com.br");
  assert.match(r.json.domain.dns.txt.value, /^pulso-[\w-]{20,}$/);
  assert.equal(r.json.domain.dns.cname.value, "dom-a.localhost");
  const lista = await A.http("GET", "/api/admin/domains", { cookie: donaA });
  assert.equal(lista.status, 200);
  assert.equal(lista.json.enabled, true);
  assert.equal(lista.json.subdomain, "dom-a.localhost");
  assert.deepEqual(lista.json.domains.map((d) => d.domain), ["www.clinicaa.com.br"]);
  // Mesmo dominio de novo: 409 na mesma clinica e em outra.
  assert.equal((await A.http("POST", "/api/admin/domains", { cookie: donaA, body: { domain: "www.clinicaa.com.br" } })).json.code, "DOMAIN_EXISTS");
  assert.equal((await A.http("POST", "/api/admin/domains", { cookie: donaB, body: { domain: "www.clinicaa.com.br" } })).json.code, "DOMAIN_TAKEN");
  // A outra clinica nao ve.
  assert.deepEqual((await A.http("GET", "/api/admin/domains", { cookie: donaB })).json.domains, []);
});

test("verificacao: sem TXT ou com token errado fica pendente e o host nao serve; com o token, ativa e serve", async () => {
  const host = "www.clinicaa.com.br";
  const token = (await A.http("GET", "/api/admin/domains", { cookie: donaA })).json.domains[0].dns.txt.value;
  let v = await A.http("POST", `/api/admin/domains/${host}/verify`, { cookie: donaA });
  assert.equal(v.status, 200);
  assert.equal(v.json.verified, false);
  assert.equal(v.json.reason, "TXT_NOT_FOUND");
  assert.equal((await A.http("GET", "/api/public/clinic/dom-a", { host })).status, 404);

  dnsFalso.set(`_pulso.${host}`, [["outro-valor"], ["v=spf1 -all"]]);
  v = await A.http("POST", `/api/admin/domains/${host}/verify`, { cookie: donaA });
  assert.equal(v.json.verified, false);
  assert.equal(v.json.reason, "TXT_MISMATCH");
  assert.equal(v.json.domain.status, "pending");

  // Registro longo vem em pedacos de ate 255 caracteres: junta antes de comparar.
  dnsFalso.set(`_pulso.${host}`, [["v=spf1 -all"], [token.slice(0, 10), token.slice(10)]]);
  // A dona da outra clinica nao verifica nem apaga o dominio de A (404, como inexistente).
  assert.equal((await A.http("POST", `/api/admin/domains/${host}/verify`, { cookie: donaB })).status, 404);
  assert.equal((await A.http("DELETE", `/api/admin/domains/${host}`, { cookie: donaB })).status, 404);
  v = await A.http("POST", `/api/admin/domains/${host}/verify`, { cookie: donaA });
  assert.equal(v.json.verified, true, JSON.stringify(v.json));
  assert.equal(v.json.domain.status, "active");
  assert.ok(v.json.domain.verifiedAt);
  assert.equal((await A.http("GET", "/api/public/clinic/dom-a", { host })).status, 200);
  // Ja ativo: verificar de novo nao consulta o DNS.
  const antes = consultas;
  assert.equal((await A.http("POST", `/api/admin/domains/${host}/verify`, { cookie: donaA })).json.verified, true);
  assert.equal(consultas, antes);
  const audit = await A.db.all("SELECT action FROM audit_log WHERE action LIKE 'domain.%' ORDER BY created_at");
  assert.deepEqual(audit.map((a) => a.action), ["domain.add", "domain.verify"]);
});

test("remocao: o host deixa de servir; so a gestao mexe em dominio", async () => {
  const host = "www.clinicaa.com.br";
  assert.equal((await A.http("POST", "/api/admin/domains", { cookie: recepcao, body: { domain: "recepcao.com.br" } })).status, 403);
  assert.equal((await A.http("GET", "/api/admin/domains", { cookie: recepcao })).status, 403);
  const d = await A.http("DELETE", `/api/admin/domains/${host}`, { cookie: donaA });
  assert.equal(d.status, 200);
  assert.equal((await A.http("GET", "/api/public/clinic/dom-a", { host })).status, 404);
  assert.equal((await A.http("DELETE", `/api/admin/domains/${host}`, { cookie: donaA })).status, 404);
});

test("limite por clinica e corrida: o mesmo dominio cadastrado ao mesmo tempo por duas clinicas fica com uma so", async () => {
  const rs = await Promise.all(
    Array.from({ length: 8 }, (_, i) => A.http("POST", "/api/admin/domains", { cookie: i % 2 ? donaA : donaB, body: { domain: "disputado.com.br" } })),
  );
  assert.deepEqual(rs.map((r) => r.status).filter((s) => s === 201).length, 1, rs.map((r) => r.status).join(","));
  const row = await A.db.all("SELECT clinic_id FROM clinic_domains WHERE domain = 'disputado.com.br'");
  assert.equal(row.length, 1);
  // Limite: 3 por clinica.
  const dona = row[0].clinic_id === "cli_dom_a" ? donaA : donaB;
  await A.http("POST", "/api/admin/domains", { cookie: dona, body: { domain: "dois.com.br" } });
  await A.http("POST", "/api/admin/domains", { cookie: dona, body: { domain: "tres.com.br" } });
  const quarto = await A.http("POST", "/api/admin/domains", { cookie: dona, body: { domain: "quatro.com.br" } });
  assert.equal(quarto.status, 409);
  assert.equal(quarto.json.code, "DOMAIN_LIMIT");
});

test("slug reservado (app, admin, www, ...) nao se escolhe no estudio: viraria o host da plataforma (revisao M8, menor 1)", async () => {
  for (const slug of ["admin", "APP", "www", "api", "superadmin"]) {
    const r = await A.http("PATCH", "/api/admin/studio/clinic", { cookie: donaA, body: { slug } });
    assert.deepEqual([r.status, r.json.code], [400, "SLUG_RESERVED"], slug);
  }
  assert.equal((await A.db.one("SELECT slug FROM clinics WHERE id = 'cli_dom_a'")).slug, "dom-a");
  const ok = await A.http("PATCH", "/api/admin/studio/clinic", { cookie: donaA, body: { slug: "dom-a-nova" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  await A.http("PATCH", "/api/admin/studio/clinic", { cookie: donaA, body: { slug: "dom-a" } });
});
