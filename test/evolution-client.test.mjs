// M5-T1: cliente da Evolution API v2 contra um servidor HTTP falso local (rotas e respostas da
// v2.3.8 real, conferidas no container do profile `whatsapp`). Sem banco.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EvolutionError, createEvolutionClient, evolutionDoAmbiente, isEvolutionError, nomeDaInstancia } from "../server/wa/evolution-client.mjs";
import { QR_FALSO, criarEvolutionFalsa } from "./helpers/evolution-falso.mjs";

let evo;
let cli;
before(async () => {
  evo = await criarEvolutionFalsa();
  cli = createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey });
});
after(() => evo?.fechar());

test("createInstance manda o webhook do Pulso (3 eventos, base64) e devolve o primeiro QR", async () => {
  const r = await cli.createInstance("pulso_cli_a", "https://app.exemplo/api/public/whatsapp/cli_a/webhook?token=t1");
  assert.equal(r.instanceName, "pulso_cli_a");
  assert.equal(r.status, "connecting");
  assert.equal(r.qrBase64, QR_FALSO);
  assert.equal(r.pairingCode, null);
  const c = evo.chamadas.at(-1);
  assert.equal(c.path, "/instance/create");
  assert.deepEqual(c.body, {
    instanceName: "pulso_cli_a",
    integration: "WHATSAPP-BAILEYS",
    qrcode: true,
    groupsIgnore: true,
    webhook: { enabled: true, url: "https://app.exemplo/api/public/whatsapp/cli_a/webhook?token=t1", byEvents: false, base64: true, events: ["MESSAGES_UPSERT", "CONNECTION_UPDATE", "QRCODE_UPDATED"] },
  });
  await assert.rejects(cli.createInstance("pulso_cli_a", "https://x"), (err) => isEvolutionError(err, "EVOLUTION_CONFLICT") && err.status === 403);
});

test("connect devolve QR enquanto conecta e nada quando aberta; state; setWebhook troca a URL", async () => {
  const q = await cli.connect("pulso_cli_a");
  assert.equal(q.qrBase64, QR_FALSO);
  assert.equal(q.state, "connecting");
  assert.equal(await cli.state("pulso_cli_a"), "connecting");
  await cli.setWebhook("pulso_cli_a", "https://app.exemplo/novo?token=t2");
  assert.equal(evo.instancias.get("pulso_cli_a").webhook, "https://app.exemplo/novo?token=t2");
  evo.abrir("pulso_cli_a");
  assert.equal(await cli.state("pulso_cli_a"), "open");
  assert.deepEqual(await cli.connect("pulso_cli_a"), { qrBase64: null, pairingCode: null, code: null, state: "open" });
});

test("sendText e sendMedia: número só com dígitos, waId da resposta; instância fechada é erro", async () => {
  const r = await cli.sendText("pulso_cli_a", "+55 (11) 98888-7777", "Olá!", { delay: 1200 });
  assert.match(r.waId, /^3EB0FALSO/);
  assert.equal(r.status, "PENDING");
  assert.deepEqual(evo.chamadas.at(-1).body, { number: "5511988887777", text: "Olá!", delay: 1200 });
  const m = await cli.sendMedia("pulso_cli_a", "5511988887777", { mediatype: "document", mimetype: "application/pdf", base64: "JVBERi0=", fileName: "receita.pdf", caption: "Sua receita" });
  assert.ok(m.waId);
  assert.deepEqual(evo.chamadas.at(-1).body, { number: "5511988887777", mediatype: "document", mimetype: "application/pdf", media: "JVBERi0=", fileName: "receita.pdf", caption: "Sua receita" });
  await cli.logout("pulso_cli_a");
  assert.equal(await cli.state("pulso_cli_a"), "close");
  await assert.rejects(cli.sendText("pulso_cli_a", "5511988887777", "x"), (err) => isEvolutionError(err, "EVOLUTION_HTTP") && err.status === 500);
});

test("remove é idempotente; instância que não existe é EVOLUTION_NOT_FOUND", async () => {
  await cli.remove("pulso_cli_a");
  await cli.remove("pulso_cli_a");
  await assert.rejects(cli.state("pulso_cli_a"), (err) => isEvolutionError(err, "EVOLUTION_NOT_FOUND") && /does not exist/.test(err.message));
  await assert.rejects(cli.logout("pulso_cli_a"), (err) => isEvolutionError(err, "EVOLUTION_NOT_FOUND"));
});

test("apikey errada é EVOLUTION_UNAUTHORIZED; nome de instância ruim nem sai", async () => {
  const ruim = createEvolutionClient({ baseUrl: evo.url, apiKey: "errada" });
  await assert.rejects(ruim.state("pulso_x"), (err) => isEvolutionError(err, "EVOLUTION_UNAUTHORIZED") && err.status === 401);
  const antes = evo.chamadas.length;
  await assert.rejects(cli.state("../instance/delete/outra"), TypeError);
  await assert.rejects(cli.connect("a b"), TypeError);
  assert.equal(evo.chamadas.length, antes);
});

test("timeout e rede fora viram erros tipados; fetchImpl injetável", async () => {
  // Servidor que nunca responde (a Evolution real segura o sendText de instância desconectada).
  const mudo = http.createServer(() => {});
  await new Promise((r) => mudo.listen(0, "127.0.0.1", () => r(undefined)));
  try {
    const lento = createEvolutionClient({ baseUrl: `http://127.0.0.1:${/** @type {any} */ (mudo.address()).port}`, apiKey: "k", timeoutMs: 150, sendTimeoutMs: 150 });
    const t0 = Date.now();
    await assert.rejects(lento.state("pulso_x"), (err) => isEvolutionError(err, "EVOLUTION_TIMEOUT"));
    assert.ok(Date.now() - t0 < 2000);
    await assert.rejects(lento.sendText("pulso_x", "5511", "oi"), (err) => err.code === "EVOLUTION_TIMEOUT");
  } finally {
    mudo.closeAllConnections?.();
    await new Promise((r) => mudo.close(() => r(undefined)));
  }
  const fora = createEvolutionClient({ baseUrl: "http://127.0.0.1:1", apiKey: "k" });
  await assert.rejects(fora.state("pulso_x"), (err) => err instanceof EvolutionError && err.code === "EVOLUTION_NETWORK");

  const vistos = [];
  const injetado = createEvolutionClient({
    baseUrl: "https://evo.exemplo/base/",
    apiKey: "segredo",
    fetchImpl: async (url, init) => {
      vistos.push({ url, apikey: /** @type {any} */ (init.headers).apikey });
      return new Response(JSON.stringify({ instance: { instanceName: "pulso_y", state: "open" } }), { status: 200 });
    },
  });
  assert.equal(await injetado.state("pulso_y"), "open");
  assert.deepEqual(vistos, [{ url: "https://evo.exemplo/base/instance/connectionState/pulso_y", apikey: "segredo" }]);
});

test("nomeDaInstancia e configuração pelo ambiente", () => {
  assert.equal(nomeDaInstancia("cli_abc-1"), "pulso_cli_abc-1");
  assert.equal(nomeDaInstancia("cli/../x"), "pulso_clix");
  assert.equal(evolutionDoAmbiente({}), null);
  assert.ok(evolutionDoAmbiente({ PULSO_EVOLUTION_URL: "http://127.0.0.1:8095", PULSO_EVOLUTION_API_KEY: "k" }));
  assert.throws(() => createEvolutionClient({ baseUrl: "ftp://x", apiKey: "k" }), /http/);
  assert.throws(() => createEvolutionClient({ baseUrl: "http://x", apiKey: "" }), /PULSO_EVOLUTION_API_KEY/);
});
