// M8-T1: classificar o host (PULSO_ROOT_DOMAIN, PULSO_APP_HOST). Sem a raiz, tudo e o app.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { classifyHost, configDeHosts, normalizarHost, dominioValido } from "../server/hosts.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_ROOT_DOMAIN = "localhost";
process.env.PULSO_PUBLIC_URL = "http://app.localhost:4320";

let A;
before(async () => {
  A = await subirApp("hosts");
  const dona = await A.criarUsuario("dona@hosts.com");
  await A.criarClinicaComDono("cli_hosts", dona);
  await A.db.run("UPDATE clinics SET slug = 'clinica-hosts' WHERE id = 'cli_hosts'");
  const agora = new Date().toISOString();
  await A.db.run(
    "INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, verified_at, created_at, updated_at) VALUES ('clinicahosts.com.br', 'cli_hosts', 'active', 'tok', ?, ?, ?), ('pendente.com.br', 'cli_hosts', 'pending', 'tok2', NULL, ?, ?)",
    [agora, agora, agora, agora, agora],
  );
});
after(async () => {
  await A?.fechar();
});

test("normalizarHost: minusculo, sem porta e sem ponto final; IP literal, IPv6 e lixo viram vazio", () => {
  assert.equal(normalizarHost("App.Localhost:4320"), "app.localhost");
  assert.equal(normalizarHost("clinica.bioleitura.com.br."), "clinica.bioleitura.com.br");
  assert.equal(normalizarHost("[::1]:4320"), "");
  assert.equal(normalizarHost("evil.com/x"), "");
  assert.equal(normalizarHost("a_b.com"), "");
  assert.equal(normalizarHost(""), "");
  assert.equal(dominioValido("clinica.com.br"), "clinica.com.br");
  assert.equal(dominioValido("localhost"), "");
  assert.equal(dominioValido("10.0.0.1"), "");
});

test("configDeHosts: sem a raiz e null; app padrao app.<raiz>; PUBLIC_URL precisa ser do app", () => {
  assert.equal(configDeHosts({}), null);
  const c = configDeHosts({ PULSO_ROOT_DOMAIN: "bioleitura.com.br", PULSO_PUBLIC_URL: "https://app.bioleitura.com.br" });
  assert.equal(c.appHost, "app.bioleitura.com.br");
  assert.equal(c.appOrigin, "https://app.bioleitura.com.br");
  assert.equal(c.origem("x.bioleitura.com.br"), "https://x.bioleitura.com.br");
  const dev = configDeHosts({ PULSO_ROOT_DOMAIN: "localhost", PULSO_PUBLIC_URL: "http://app.localhost:4320" });
  assert.equal(dev.origem("clinica.localhost"), "http://clinica.localhost:4320");
  assert.equal(configDeHosts({ PULSO_ROOT_DOMAIN: "x.com", PULSO_APP_HOST: "painel.x.com" }).appOrigin, "https://painel.x.com");
  assert.throws(() => configDeHosts({ PULSO_ROOT_DOMAIN: "bioleitura.com.br", PULSO_PUBLIC_URL: "https://outro.com" }), /PULSO_PUBLIC_URL/);
  assert.throws(() => configDeHosts({ PULSO_ROOT_DOMAIN: "nao valido!" }), /PULSO_ROOT_DOMAIN/);
  // M8-T8 pendente: host proprio do superadmin recusado no boot (fail-closed).
  assert.throws(() => configDeHosts({ PULSO_ROOT_DOMAIN: "x.com", PULSO_PLATFORM_HOST: "admin.x.com" }), /M8-T8/);
  // Valor bruto que nao normaliza (porta, IP, lixo) tambem recusa: nada de cair em silencio para "sem host".
  for (const bruto of ["admin.x.com/", "10.0.0.1", "[::1]", "a_b.x.com", " admin "]) {
    assert.throws(() => configDeHosts({ PULSO_ROOT_DOMAIN: "x.com", PULSO_PLATFORM_HOST: bruto }), /M8-T8/, bruto);
  }
  assert.equal(configDeHosts({ PULSO_ROOT_DOMAIN: "x.com", PULSO_PLATFORM_HOST: "  " }).platformHost, null);
});

test("classifyHost sem PULSO_ROOT_DOMAIN: todo host e o app (modo de sempre)", async () => {
  for (const h of ["127.0.0.1:4320", "evil.com", "clinica-hosts.localhost", ""]) {
    assert.equal((await classifyHost(A.db, h, { env: {} })).kind, "app", h);
  }
});

test("classifyHost por tipo: app, raiz, www, slug, slug inexistente, reservado, dominio proprio ativo e pendente", async () => {
  const env = { PULSO_ROOT_DOMAIN: "localhost", PULSO_PUBLIC_URL: "http://app.localhost:4320" };
  const casos = [
    ["app.localhost:4320", "app"],
    ["APP.localhost", "app"],
    ["localhost:4320", "root"],
    ["www.localhost", "root"],
    ["clinica-hosts.localhost:4320", "clinic"],
    ["nao-existe.localhost", "unknown"],
    ["admin.localhost", "unknown"],
    ["a.b.localhost", "unknown"],
    ["clinicahosts.com.br", "custom"],
    ["pendente.com.br", "unknown"],
    ["evil.com", "unknown"],
    ["127.0.0.1:4320", "unknown"],
    ["", "unknown"],
  ];
  for (const [h, kind] of casos) {
    const r = await classifyHost(A.db, h, { env });
    assert.equal(r.kind, kind, h);
    if (kind === "clinic" || kind === "custom") assert.equal(r.clinic.id, "cli_hosts");
  }
});

test("middleware: host desconhecido e slug inexistente dao 404 (API e pagina); healthcheck passa por qualquer host", async () => {
  for (const host of ["nao-existe.localhost:4320", "evil.com", "pendente.com.br", "127.0.0.1"]) {
    const api = await A.http("GET", "/api/public/clinics", { host });
    assert.equal(api.status, 404, host);
    assert.equal(api.json.code, "NOT_FOUND");
    assert.equal((await A.http("GET", "/", { host })).status, 404, host);
  }
  assert.equal((await A.http("GET", "/api/health", { host: "10.0.1.7:4320" })).status, 200);
  assert.equal((await A.http("GET", "/api/health", { host: "evil.com" })).status, 200);
  // /api/ready (trilha A) e o healthcheck do balanceador: tambem livre do host.
  assert.equal((await A.http("GET", "/api/ready", { host: "10.0.1.7:4320" })).status, 200);
  for (const host of ["app.localhost:4320", "clinica-hosts.localhost:4320", "clinicahosts.com.br"]) {
    assert.equal((await A.http("GET", "/api/public/clinic/clinica-hosts", { host })).status, 200, host);
    // Com a raiz (SaaS), a lista de todas as clinicas nao e publica em host nenhum.
    assert.equal((await A.http("GET", "/api/public/clinics", { host })).status, 404, host);
  }
});
