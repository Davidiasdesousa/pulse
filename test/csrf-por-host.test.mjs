// M8-T7: cookies, CORS e CSRF por host. Com PULSO_ROOT_DOMAIN, a API com cookie aceita so a origem
// exata do app (mais PULSO_CORS_ORIGIN): os subdominios das clinicas sao same-site com o app, e o
// cookie SameSite=Strict iria junto num POST vindo de um deles. O cookie de sessao e host-only.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { SENHA, subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_ROOT_DOMAIN = "localhost";
process.env.PULSO_PUBLIC_URL = "http://app.localhost:4320";
process.env.PULSO_CORS_ORIGIN = "http://parceiro.exemplo.com";
const APP = "app.localhost:4320";
const ORIGEM_APP = "http://app.localhost:4320";
const CLI_A = "clinica-a.localhost:4320";

let A, cookie;
before(async () => {
  A = await subirApp("csrf-host", { hostPadrao: APP });
  const ua = await A.criarUsuario("dona-a@csrf.com");
  await A.criarClinicaComDono("cli_csrf_a", ua);
  await A.db.run("UPDATE clinics SET slug = 'clinica-a' WHERE id = 'cli_csrf_a'");
  cookie = await A.login("dona-a@csrf.com");
});
after(async () => {
  await A?.fechar();
  delete process.env.PULSO_CORS_ORIGIN;
});

const criarServico = (headers) =>
  A.http("POST", "/api/admin/studio/services", { cookie, headers, body: { name: `Servico ${Math.random()}`, priceCents: 1000, durationMin: 30 } });

test("cookie de sessao: host-only (sem Domain), HttpOnly e SameSite=Strict; login so no app", async () => {
  const r = await A.http("POST", "/api/auth/login", { headers: { Origin: ORIGEM_APP }, body: { email: "dona-a@csrf.com", password: SENHA } });
  assert.equal(r.status, 200);
  const sc = r.setCookies.join(" | ");
  assert.match(sc, /pulso_session=/);
  assert.doesNotMatch(sc, /domain=/i, "sem Domain: o cookie do app nao vai para os subdominios das clinicas");
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Strict/);
  const noSite = await A.http("POST", "/api/auth/login", { host: CLI_A, headers: { Origin: `http://${CLI_A}` }, body: { email: "dona-a@csrf.com", password: SENHA } });
  assert.equal(noSite.status, 404);
  assert.deepEqual(noSite.setCookies, []);
});

test("CSRF: so a origem exata do app passa; site da clinica, raiz, esquema ou porta trocados dao 403", async () => {
  const ok = await criarServico({ Origin: ORIGEM_APP });
  assert.ok(ok.status < 300, `${ok.status} ${JSON.stringify(ok.json)}`);
  for (const origem of [
    `http://${CLI_A}`,
    "http://localhost:4320",
    "https://app.localhost:4320",
    "http://app.localhost:5173",
    "http://app.localhost",
    "null",
  ]) {
    const r = await criarServico({ Origin: origem });
    assert.deepEqual([r.status, r.json.code], [403, "CSRF_BLOCKED"], origem);
  }
  // Sem Origin: so same-origin (ou navegacao direta) passa; same-site (outro subdominio) nao.
  assert.deepEqual([(await criarServico({ "Sec-Fetch-Site": "same-site" })).status], [403]);
  assert.ok((await criarServico({ "Sec-Fetch-Site": "same-origin" })).status < 300);
});

test("CSRF: Host forjado nao abre a porta (a origem esperada vem da configuracao, nao do Host)", async () => {
  // Atacante na pagina de uma clinica forja o Host do pedido para o da clinica: o portao nao serve
  // /api/admin ali, e com o Host do app a origem da clinica continua barrada.
  const r = await A.http("POST", "/api/admin/studio/services", {
    host: CLI_A,
    cookie,
    headers: { Origin: `http://${CLI_A}` },
    body: { name: "x", priceCents: 1000, durationMin: 30 },
  });
  assert.equal(r.status, 404);
  const xf = await criarServico({ Origin: `http://${CLI_A}`, "X-Forwarded-Host": CLI_A });
  assert.equal(xf.status, 403);
});

test("PULSO_CORS_ORIGIN segue valendo como origem extra (CORS com credencial e CSRF)", async () => {
  const r = await criarServico({ Origin: "http://parceiro.exemplo.com" });
  assert.ok(r.status < 300, `${r.status}`);
  const pre = await A.http("OPTIONS", "/api/admin/context", { headers: { Origin: "http://parceiro.exemplo.com", "Access-Control-Request-Method": "POST" } });
  assert.equal(pre.headers.get("access-control-allow-origin"), "http://parceiro.exemplo.com");
  const outro = await A.http("OPTIONS", "/api/admin/context", { headers: { Origin: `http://${CLI_A}`, "Access-Control-Request-Method": "POST" } });
  assert.equal(outro.headers.get("access-control-allow-origin"), null, "subdominio de clinica nao ganha CORS com credencial");
});

test("/api/public na mesma origem de cada host: o site da clinica chama a API dela sem CORS", async () => {
  const r = await A.http("GET", "/api/public/site", { host: CLI_A, headers: { Origin: `http://${CLI_A}` } });
  assert.equal(r.status, 200);
  assert.equal(r.json.clinic.slug, "clinica-a");
  // Resposta sem Access-Control-Allow-Origin: so a propria origem le (o navegador nao precisa de CORS).
  assert.equal(r.headers.get("access-control-allow-origin"), null);
});
