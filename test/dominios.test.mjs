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

/** Dominios cujo "DNS" ja aponta para a plataforma: o desafio HTTP chega no proprio app. */
const roteados = new Set();
let desafios = 0;
async function verificarHttp(dominio, token) {
  desafios += 1;
  if (!roteados.has(dominio)) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const r = await A.http("GET", `/.well-known/pulso/${encodeURIComponent(token)}`, { host: dominio });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  return r.json._texto;
}

let A, donaA, donaB, recepcao;

/** Hora do banco (para achar o job do disparo criado depois dela). */
async function horaDoBanco() {
  return String((await A.db.one("SELECT clock_timestamp()::text AS t")).t);
}

/**
 * [integração] Com a fila do app, cadastrar um dominio enfileira o domains.sync e o worker roda o
 * housekeeping (expira pendentes). Espera o job do disparo aparecer (ou um ja na fila, que o
 * stately deixa no lugar dele) e a fila esvaziar antes de o teste mexer em pending_since.
 */
async function esperarSyncDoDisparo(desde) {
  for (let i = 0; i < 80; i++) {
    const r = await A.db.one("SELECT COUNT(*) AS n FROM pgboss.job WHERE name = 'domains.sync' AND (created_on >= ?::timestamptz OR state IN ('created', 'retry', 'active'))", [desde]);
    if (Number(r.n)) break;
    await new Promise((res) => setTimeout(res, 25));
  }
  await A.jobs.drain({ queues: ["domains.sync"] });
}
before(async () => {
  A = await subirApp("dominios", { hostPadrao: APP, resolverTxt, verificarHttp });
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
  // Mesmo dominio de novo na mesma clinica: 409.
  assert.equal((await A.http("POST", "/api/admin/domains", { cookie: donaA, body: { domain: "www.clinicaa.com.br" } })).json.code, "DOMAIN_EXISTS");
  // A outra clinica nao ve o pendente de A.
  assert.deepEqual((await A.http("GET", "/api/admin/domains", { cookie: donaB })).json.domains, []);
});

test("pendente nao bloqueia o dono (revisao M8, I-1): outra clinica cadastra o mesmo nome; o primeiro a verificar vence", async () => {
  // B cadastra antes um dominio que e do dono A (squatting): A cadastra e verifica normalmente.
  const host = "squat.com.br";
  assert.equal((await A.http("POST", "/api/admin/domains", { cookie: donaB, body: { domain: host } })).status, 201);
  const ra = await A.http("POST", "/api/admin/domains", { cookie: donaA, body: { domain: host } });
  assert.equal(ra.status, 201, JSON.stringify(ra.json));
  const tokenA = ra.json.domain.dns.txt.value;
  const tokenB = (await A.http("GET", "/api/admin/domains", { cookie: donaB })).json.domains.find((d) => d.domain === host).dns.txt.value;
  assert.notEqual(tokenA, tokenB);
  // Os dois tokens publicados (o pior caso): verificacoes ao mesmo tempo ativam uma so.
  dnsFalso.set(`_pulso.${host}`, [[tokenA], [tokenB]]);
  roteados.add(host);
  const vs = await Promise.all([donaA, donaB, donaA, donaB].map((cookie) => A.http("POST", `/api/admin/domains/${host}/verify`, { cookie })));
  assert.ok(vs.every((v) => v.status === 200), vs.map((v) => v.status).join(","));
  const ativos = await A.db.all("SELECT clinic_id FROM clinic_domains WHERE domain = ? AND status = 'active'", [host]);
  assert.equal(ativos.length, 1);
  const perdedor = ativos[0].clinic_id === "cli_dom_a" ? donaB : donaA;
  const v = await A.http("POST", `/api/admin/domains/${host}/verify`, { cookie: perdedor });
  assert.deepEqual([v.json.verified, v.json.reason], [false, "DOMAIN_TAKEN"]);
  // Ativo em outra clinica: cadastro novo de terceiros da 409 DOMAIN_TAKEN.
  await A.db.run("DELETE FROM clinic_domains WHERE domain = ? AND status = 'pending'", [host]);
  const dona = ativos[0].clinic_id === "cli_dom_a" ? donaB : donaA;
  assert.equal((await A.http("POST", "/api/admin/domains", { cookie: dona, body: { domain: host } })).json.code, "DOMAIN_TAKEN");
  // A unicidade do ativo tambem vale no banco (indice unico parcial).
  await assert.rejects(
    A.db.run("INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, created_at, updated_at) VALUES (?, ?, 'active', 'x', '2026-01-01', '2026-01-01')", [host, ativos[0].clinic_id === "cli_dom_a" ? "cli_dom_b" : "cli_dom_a"]),
  );
  await A.db.run("DELETE FROM clinic_domains WHERE domain = ?", [host]);
  dnsFalso.delete(`_pulso.${host}`);
});

test("pendente expira em 7 dias: o housekeeping do domains.sync apaga; verificar um vencido responde 404 DOMAIN_EXPIRED", async () => {
  const { expirarPendentes, PENDENTE_DIAS } = await import("../server/dominios.mjs");
  assert.equal(PENDENTE_DIAS, 7);
  let desde = await horaDoBanco();
  await A.http("POST", "/api/admin/domains", { cookie: donaB, body: { domain: "velho.com.br" } });
  await A.http("POST", "/api/admin/domains", { cookie: donaB, body: { domain: "novo.com.br" } });
  await esperarSyncDoDisparo(desde);
  const oitoDias = new Date(Date.now() - 8 * 86_400_000).toISOString();
  await A.db.run("UPDATE clinic_domains SET pending_since = ? WHERE domain = 'velho.com.br'", [oitoDias]);
  const v = await A.http("POST", "/api/admin/domains/velho.com.br/verify", { cookie: donaB });
  assert.deepEqual([v.status, v.json.code], [404, "DOMAIN_EXPIRED"]);
  desde = await horaDoBanco();
  await A.http("POST", "/api/admin/domains", { cookie: donaB, body: { domain: "velho2.com.br" } });
  await esperarSyncDoDisparo(desde);
  await A.db.run("UPDATE clinic_domains SET pending_since = ? WHERE domain = 'velho2.com.br'", [oitoDias]);
  assert.equal(await expirarPendentes(A.db), 1);
  // O cron domains.sync faz o housekeeping mesmo sem o diretorio do Traefik (na API).
  desde = await horaDoBanco();
  await A.http("POST", "/api/admin/domains", { cookie: donaB, body: { domain: "velho3.com.br" } });
  await esperarSyncDoDisparo(desde);
  await A.db.run("UPDATE clinic_domains SET pending_since = ? WHERE domain = 'velho3.com.br'", [oitoDias]);
  const { sincronizarDominios } = await import("../server/dominios-traefik.mjs");
  await sincronizarDominios(A.db, { env: {}, log: null });
  const restam = (await A.db.all("SELECT domain FROM clinic_domains WHERE clinic_id = 'cli_dom_b' ORDER BY domain")).map((r) => r.domain);
  assert.deepEqual(restam, ["novo.com.br"]);
  await A.db.run("DELETE FROM clinic_domains WHERE domain = 'novo.com.br'");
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
  // TXT certo, mas o dominio ainda nao aponta para a plataforma: nao ativa (revisao M8, I-2).
  v = await A.http("POST", `/api/admin/domains/${host}/verify`, { cookie: donaA });
  assert.deepEqual([v.json.verified, v.json.reason], [false, "HTTP_NOT_ROUTED"]);
  roteados.add(host);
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
  const audit = await A.db.all("SELECT action FROM audit_log WHERE action LIKE 'domain.%' AND meta_json LIKE '%www.clinicaa.com.br%' ORDER BY created_at");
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

test("limite por clinica e corrida: o mesmo dominio cadastrado ao mesmo tempo fica uma vez por clinica", async () => {
  const rs = await Promise.all(
    Array.from({ length: 8 }, (_, i) => A.http("POST", "/api/admin/domains", { cookie: i % 2 ? donaA : donaB, body: { domain: "disputado.com.br" } })),
  );
  assert.deepEqual(rs.map((r) => r.status).filter((s) => s === 201).length, 2, rs.map((r) => r.status).join(","));
  assert.ok(rs.filter((r) => r.status !== 201).every((r) => r.json.code === "DOMAIN_EXISTS"));
  const row = await A.db.all("SELECT clinic_id FROM clinic_domains WHERE domain = 'disputado.com.br' ORDER BY clinic_id");
  assert.deepEqual(row.map((r) => r.clinic_id), ["cli_dom_a", "cli_dom_b"]);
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

test("desafio HTTP (revisao M8, I-2): so o Host do dominio com o token recebe a prova; a prova nunca sai na API", async () => {
  const host = "desafio.com.br";
  const r = await A.http("POST", "/api/admin/domains", { cookie: donaB, body: { domain: host } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const token = r.json.domain.dns.txt.value;
  assert.doesNotMatch(JSON.stringify(r.json), /http_?proof/i);
  const prova = (await A.db.one("SELECT http_proof FROM clinic_domains WHERE domain = ?", [host])).http_proof;
  assert.ok(prova && prova.length >= 20);
  const ok = await A.http("GET", `/.well-known/pulso/${token}`, { host });
  assert.deepEqual([ok.status, ok.json._texto], [200, prova]);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  // Outro host, token errado, ou o subdominio da clinica: 404 sem a prova.
  for (const [h, t] of [[APP, token], ["dom-a.localhost:4320", token], [host, "pulso-outro"], ["outro.com.br", token]]) {
    const x = await A.http("GET", `/.well-known/pulso/${t}`, { host: h });
    assert.equal(x.status, 404, `${h} ${t}`);
    assert.doesNotMatch(JSON.stringify(x.json), new RegExp(prova));
  }
  const lista = await A.http("GET", "/api/admin/domains", { cookie: donaB });
  assert.doesNotMatch(JSON.stringify(lista.json), new RegExp(prova));
  // Prova errada (um servidor do proprio dono ecoando o token) nao ativa.
  dnsFalso.set(`_pulso.${host}`, [[token]]);
  const { checarDominio } = await import("../server/dominios.mjs");
  const row = await A.db.one("SELECT * FROM clinic_domains WHERE domain = ?", [host]);
  assert.deepEqual(await checarDominio(row, { resolverTxt, verificarHttp: async (_d, t) => t }), { ok: false, falha: "HTTP_NOT_ROUTED" });
  await A.db.run("DELETE FROM clinic_domains WHERE domain = ?", [host]);
  dnsFalso.delete(`_pulso.${host}`);
});

test("ativo so entra nos links depois do domains.sync gravar o router; 3 falhas seguidas no cron voltam a pendente (revisao M8, I-2)", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { publicOriginFor } = await import("../server/origens.mjs");
  const { sincronizarDominios } = await import("../server/dominios-traefik.mjs");
  const host = "links.com.br";
  const r = await A.http("POST", "/api/admin/domains", { cookie: donaB, body: { domain: host } });
  dnsFalso.set(`_pulso.${host}`, [[r.json.domain.dns.txt.value]]);
  roteados.add(host);
  const v = await A.http("POST", `/api/admin/domains/${host}/verify`, { cookie: donaB });
  assert.deepEqual([v.json.verified, v.json.domain.routed], [true, false]);
  // Ativo, mas a API nao grava o YAML (sem PULSO_TRAEFIK_DYNAMIC_DIR): links seguem no subdominio.
  assert.equal(await publicOriginFor(A.db, "cli_dom_b"), "http://dom-b.localhost:4320");
  await sincronizarDominios(A.db, { env: {}, log: null });
  assert.equal(await publicOriginFor(A.db, "cli_dom_b"), "http://dom-b.localhost:4320");
  // O worker (com o diretorio) grava e marca routed_at: agora o dominio vai para os links.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-dom-"));
  const env = { PULSO_TRAEFIK_DYNAMIC_DIR: dir, PULSO_TRAEFIK_SERVICE_URL: "http://app:4320" };
  try {
    await sincronizarDominios(A.db, { env, log: null });
    assert.match(fs.readFileSync(path.join(dir, "bioleitura-dominios.yaml"), "utf8"), /Host\(`links\.com\.br`\)"/);
    assert.equal(await publicOriginFor(A.db, "cli_dom_b"), "http://links.com.br:4320");
    // Cron: o dominio deixou de apontar para a plataforma. Duas falhas seguem ativo; a terceira suspende.
    roteados.delete(host);
    const deps = { env, log: null, reverificar: true, resolverTxt, verificarHttp };
    assert.equal((await sincronizarDominios(A.db, deps)).reverificacao.falhas >= 1, true);
    await sincronizarDominios(A.db, deps);
    let row = await A.db.one("SELECT status, check_failures, last_error FROM clinic_domains WHERE domain = ?", [host]);
    assert.deepEqual([row.status, row.check_failures, row.last_error], ["active", 2, "HTTP_NOT_ROUTED"]);
    // Volta a funcionar: zera as falhas.
    roteados.add(host);
    await sincronizarDominios(A.db, deps);
    assert.equal((await A.db.one("SELECT check_failures FROM clinic_domains WHERE domain = ?", [host])).check_failures, 0);
    roteados.delete(host);
    for (let i = 0; i < 3; i++) await sincronizarDominios(A.db, deps);
    row = await A.db.one("SELECT status, routed_at, pending_since FROM clinic_domains WHERE domain = ?", [host]);
    assert.equal(row.status, "pending");
    assert.equal(row.routed_at, null);
    assert.ok(row.pending_since);
    assert.equal(await publicOriginFor(A.db, "cli_dom_b"), "http://dom-b.localhost:4320");
    assert.equal((await A.http("GET", "/api/public/site", { host })).status, 404, "o host deixa de servir o site");
    const yaml = fs.readFileSync(path.join(dir, "bioleitura-dominios.yaml"), "utf8");
    assert.doesNotMatch(yaml, /rule: "Host\(`links\.com\.br`\)"/, "sai do router HTTPS");
    assert.match(yaml, /Host\(`links\.com\.br`\) && PathPrefix/, "fica so o desafio");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await A.db.run("DELETE FROM clinic_domains WHERE domain = ?", [host]);
  }
});
