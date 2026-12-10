// Deploy no InstaCloud: e-mail pela API HTTP do SMTP2GO (a conta da Bio Leitura ja usa) e a
// escolha do driver pelo ambiente.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSmtp2goDriver, driverFromEnv, emailRealConfigurado } from "../server/email/index.mjs";

const MSG = { to: "ana@exemplo.com", subject: "Confirme seu e-mail", text: "Oi Ana", html: "<p>Oi Ana</p>" };

test("smtp2go: POST na API com a chave no cabecalho e o corpo do e-mail", async () => {
  const chamadas = [];
  const fetchImpl = async (url, init) => {
    chamadas.push({ url, init });
    return new Response(JSON.stringify({ data: { succeeded: 1, failed: 0 } }), { status: 200 });
  };
  const d = createSmtp2goDriver({ apiKey: "api-teste", from: "Bio Leitura <nao-responda@bioleitura.com.br>", fetchImpl });
  assert.equal(d.name, "smtp2go");
  assert.equal(d.inline, false);
  assert.equal(d.redact, true);
  await d.send(MSG);
  assert.equal(chamadas.length, 1);
  assert.equal(chamadas[0].url, "https://api.smtp2go.com/v3/email/send");
  assert.equal(chamadas[0].init.method, "POST");
  assert.equal(chamadas[0].init.headers["X-Smtp2go-Api-Key"], "api-teste");
  const corpo = JSON.parse(chamadas[0].init.body);
  assert.equal(corpo.sender, "Bio Leitura <nao-responda@bioleitura.com.br>");
  assert.deepEqual(corpo.to, ["ana@exemplo.com"]);
  assert.equal(corpo.subject, "Confirme seu e-mail");
  assert.equal(corpo.text_body, "Oi Ana");
  assert.equal(corpo.html_body, "<p>Oi Ana</p>");
  // A chave so vai no cabecalho, nunca no corpo.
  assert.ok(!chamadas[0].init.body.includes("api-teste"));
});

test("smtp2go: HTTP de erro ou e-mail recusado lancam (a fila tenta de novo)", async () => {
  const erroHttp = createSmtp2goDriver({ apiKey: "k", fetchImpl: async () => new Response('{"data":{"error":"bad"}}', { status: 401 }) });
  await assert.rejects(erroHttp.send(MSG), /smtp2go.*401/i);
  const recusado = createSmtp2goDriver({
    apiKey: "k",
    fetchImpl: async () => new Response(JSON.stringify({ data: { succeeded: 0, failed: 1, failures: ["invalid recipient"] } }), { status: 200 }),
  });
  await assert.rejects(recusado.send(MSG), /recusou/i);
});

test("driver pelo ambiente: smtp, smtp2go e outbox", () => {
  assert.equal(driverFromEnv({}).name, "outbox");
  assert.equal(driverFromEnv({ SMTP2GO_API_KEY: "k" }).name, "smtp2go");
  assert.equal(driverFromEnv({ PULSO_SMTP2GO_API_KEY: "k" }).name, "smtp2go");
  // SMTP explicito ganha quando os dois existem.
  assert.equal(driverFromEnv({ PULSO_SMTP_HOST: "smtp.exemplo.com", SMTP2GO_API_KEY: "k" }).name, "smtp");
  assert.equal(driverFromEnv({ PULSO_EMAIL_DRIVER: "outbox", SMTP2GO_API_KEY: "k" }).name, "outbox");
  assert.throws(() => driverFromEnv({ PULSO_EMAIL_DRIVER: "smtp2go" }), /SMTP2GO_API_KEY/);
  assert.equal(emailRealConfigurado({}), false);
  assert.equal(emailRealConfigurado({ SMTP2GO_API_KEY: "k" }), true);
  assert.equal(emailRealConfigurado({ PULSO_SMTP_HOST: "smtp.exemplo.com" }), true);
  assert.equal(emailRealConfigurado({ PULSO_EMAIL_DRIVER: "outbox", SMTP2GO_API_KEY: "k" }), false);
});
