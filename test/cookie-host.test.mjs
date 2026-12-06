// Revisao de seguranca da M8 (menor 9): cookie de sessao com o prefixo __Host- em HTTPS (o
// navegador so aceita sem Domain, com Secure e Path=/: um subdominio de clinica nao consegue
// "jogar" um cookie de sessao no app). Le o nome antigo por uma versao. parseCookies fica com o
// primeiro valor de um nome repetido.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { parseCookies } from "../server/auth.mjs";
import { SENHA, subirApp } from "./helpers/plataforma.mjs";

let A;
before(async () => {
  A = await subirApp("cookie-host");
  const u = await A.criarUsuario("dona@cookie.com");
  await A.criarClinicaComDono("cli_cookie", u);
});
after(async () => {
  await A?.fechar();
});

const HTTPS = { "X-Forwarded-Proto": "https" };
const entrar = (headers = {}) => A.http("POST", "/api/auth/login", { headers, body: { email: "dona@cookie.com", password: SENHA } });
const valor = (setCookies, nome) => {
  const c = setCookies.find((x) => x.startsWith(`${nome}=`));
  return c ? decodeURIComponent(c.split(";")[0].slice(nome.length + 1)) : null;
};
const me = (cookie, headers = HTTPS) => A.http("GET", "/api/auth/me", { cookie, headers });

test("HTTPS: __Host-pulso_session (Secure, Path=/, sem Domain) e o nome antigo e apagado", async () => {
  const r = await entrar(HTTPS);
  assert.equal(r.status, 200);
  const novo = r.setCookies.find((c) => c.startsWith("__Host-pulso_session="));
  assert.ok(novo, r.setCookies.join(" | "));
  assert.match(novo, /; Path=\/(;|$)/);
  assert.match(novo, /; Secure/);
  assert.match(novo, /HttpOnly/);
  assert.match(novo, /SameSite=Strict/);
  assert.doesNotMatch(novo, /domain=/i);
  const antigo = r.setCookies.find((c) => c.startsWith("pulso_session="));
  assert.ok(antigo && /Max-Age=0/.test(antigo), "o nome antigo sai");
  const tok = valor(r.setCookies, "__Host-pulso_session");
  assert.equal((await me(`__Host-pulso_session=${encodeURIComponent(tok)}`)).json.authenticated, true);
  // Revisao M11 (publico I-2): em HTTPS o nome antigo nao vale (um subdominio irmao conseguiria
  // grava-lo com Domain=<raiz> e logar a vitima na conta do atacante).
  assert.equal((await me(`pulso_session=${encodeURIComponent(tok)}`)).json.authenticated, false);
  // O __Host- vem primeiro: um pulso_session jogado por outro host nao troca a sessao.
  const dupla = await me(`pulso_session=lixo; __Host-pulso_session=${encodeURIComponent(tok)}`);
  assert.equal(dupla.json.authenticated, true);
  // Sair apaga os dois nomes.
  const sair = await A.http("POST", "/api/auth/logout", { cookie: `__Host-pulso_session=${encodeURIComponent(tok)}`, headers: HTTPS });
  const limpos = sair.setCookies.filter((c) => /Max-Age=0/.test(c)).map((c) => c.split("=")[0]).sort();
  assert.deepEqual(limpos.filter((n) => /pulso_session/.test(n)), ["__Host-pulso_session", "pulso_session"]);
});

test("HTTP (dev): segue pulso_session sem Secure (o __Host- exige HTTPS)", async () => {
  const r = await entrar();
  assert.equal(r.status, 200);
  assert.ok(r.setCookies.some((c) => c.startsWith("pulso_session=") && !/Max-Age=0/.test(c)));
  assert.ok(!r.setCookies.some((c) => c.startsWith("__Host-")));
  // Em HTTP o nome antigo e o unico que existe.
  const tok = valor(r.setCookies, "pulso_session");
  assert.equal((await me(`pulso_session=${encodeURIComponent(tok)}`, {})).json.authenticated, true);
});

test("cookie de suporte: em HTTPS so o __Host- vale (revisao M11, publico I-2)", async () => {
  const { lerCookieSuporte } = await import("../server/platform/impersonacao.mjs");
  const { lerCookieSessao } = await import("../server/auth.mjs");
  const seguro = { secure: true };
  const http = { secure: false };
  assert.equal(lerCookieSuporte({ pulso_suporte: "x" }, seguro), "");
  assert.equal(lerCookieSuporte({ "__Host-pulso_suporte": "y", pulso_suporte: "x" }, seguro), "y");
  assert.equal(lerCookieSuporte({ pulso_suporte: "x" }, http), "x");
  assert.equal(lerCookieSessao({ pulso_session: "x" }, seguro), "");
  assert.equal(lerCookieSessao({ pulso_session: "x" }, http), "x");
  // Com a raiz configurada e a URL publica em https (producao), nem em HTTP o nome antigo vale.
  const antes = { r: process.env.PULSO_ROOT_DOMAIN, u: process.env.PULSO_PUBLIC_URL };
  process.env.PULSO_ROOT_DOMAIN = "pulso.test";
  process.env.PULSO_PUBLIC_URL = "https://app.pulso.test";
  try {
    assert.equal(lerCookieSessao({ pulso_session: "x" }, http), "");
    assert.equal(lerCookieSuporte({ pulso_suporte: "x" }, http), "");
  } finally {
    for (const [k, v] of [["PULSO_ROOT_DOMAIN", antes.r], ["PULSO_PUBLIC_URL", antes.u]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("parseCookies: nome repetido fica com o primeiro valor", () => {
  assert.deepEqual(parseCookies({ headers: { cookie: "a=1; b=2; a=3" } }), { a: "1", b: "2" });
  assert.equal(parseCookies({ headers: { cookie: "__Host-pulso_session=bom; __Host-pulso_session=jogado" } })["__Host-pulso_session"], "bom");
});
