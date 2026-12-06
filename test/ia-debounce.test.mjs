import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";
import { criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-ia-deb-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let banco = null;
let app;
let app2;
let llm;
const chamadas = [];
let clinicId;

before(async () => {
  // Modelo falso (compatível com OpenAI): conta as chamadas.
  llm = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      chamadas.push(JSON.parse(b || "{}"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Posso ajudar com o agendamento." } }] }));
    });
  });
  llm.listen(0, "127.0.0.1");
  await new Promise((r) => llm.once("listening", r));
  // Fila pg-boss de verdade (o startAfter mora no banco).
  banco = await criarBancoDeTeste();
  app = await createApp({
    databaseUrl: banco.url,
    silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m"),
    jobsOptions: { pollingIntervalSeconds: 0.5 },
  });
  // Segunda instância da API no mesmo banco (spec D8: o debounce vale entre instâncias).
  app2 = await createApp({
    databaseUrl: banco.url, autoSeed: false, silent: true,
    whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m"),
    jobsOptions: { pollingIntervalSeconds: 0.5 },
  });
  clinicId = (await app.db.one("SELECT id FROM clinics ORDER BY created_at LIMIT 1")).id;
  await app.wa.setActiveProvider(clinicId, "baileys");
  await app.ai.salvarProviderConfig(clinicId, { provider: "openai", apiKey: "sk-teste", model: "gpt-4o-mini", baseUrl: `http://127.0.0.1:${/** @type {any} */ (llm.address()).port}/v1` });
});

after(async () => {
  for (const a of new Set([app, app2])) {
    try { await a?.jobs.stop(); } catch {}
    try { await a?.db.close(); } catch {}
  }
  llm?.close();
  await banco?.apagar().catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

// Como no worker da fila wa.inbound: espera os ganchos (a IA enfileira o ai.reply) antes de seguir.
const ESPERA = { esperarGanchos: true };

/**
 * Fim do debounce sem relógio de parede: o debounce dos testes é longo (30 s, nunca vence sozinho
 * com o Postgres carregado) e aqui os ai.reply agendados ficam prontos agora. O handler decide pelo
 * ticket, como quando o tempo passa de verdade.
 */
async function fimDoDebounce() {
  await app.db.run("UPDATE pgboss.job SET start_after = now() WHERE name = ? AND state IN ('created', 'retry') AND start_after > now()", [QUEUES.AI_REPLY]);
}

const respostasIa = async (contactId) =>
  (await app.db.one("SELECT COUNT(*) AS n FROM wa_messages WHERE contact_id = ? AND author = 'IA'", [contactId])).n;

test("duas mensagens dentro do debounce geram uma resposta (cada uma numa instância)", async () => {
  await app.ai.salvarSettings(clinicId, { autoReply: true, debounceSec: 30, keywords: [], welcome: { enabled: false }, away: { enabled: false } });
  const antes = chamadas.length;
  const r1 = await app.wa.handleInbound(clinicId, { phone: "5511955550001", name: "Ana", text: "Oi", waId: "deb-1" }, ESPERA);
  const r2 = await app2.wa.handleInbound(clinicId, { phone: "5511955550001", name: "Ana", text: "quero marcar", waId: "deb-2" }, ESPERA);
  assert.equal(r1.contactId, r2.contactId);
  assert.equal(Number((await app.db.one("SELECT ai_ticket FROM wa_contacts WHERE id = ?", [r1.contactId])).ai_ticket), 2);
  assert.equal(await respostasIa(r1.contactId), 0, "ninguém responde antes do debounce");
  assert.equal(Number((await app.db.one("SELECT COUNT(*) AS n FROM pgboss.job WHERE name = ? AND state = 'created' AND start_after > now()", [QUEUES.AI_REPLY])).n), 2, "os dois ai.reply esperam o debounce");
  await fimDoDebounce();
  await app.jobs.drain({ queues: [QUEUES.AI_REPLY], timeoutMs: 15_000 });
  if (app2 !== app) await app2.jobs.drain({ queues: [QUEUES.AI_REPLY], timeoutMs: 15_000 });
  assert.equal(chamadas.length - antes, 1, "uma chamada ao modelo");
  assert.equal(await respostasIa(r1.contactId), 1, "uma resposta só");
  // A resposta considerou as duas mensagens.
  const ultima = String(chamadas.at(-1).messages.map((m) => m.content).join("\n"));
  assert.ok(ultima.includes("quero marcar"));
});

test("atendente responde dentro do debounce: a IA agendada não responde", async () => {
  await app.ai.salvarSettings(clinicId, { autoReply: true, debounceSec: 30 });
  const antes = chamadas.length;
  const r = await app.wa.handleInbound(clinicId, { phone: "5511955550002", name: "Bia", text: "Oi", waId: "deb-3" }, ESPERA);
  await app.wa.sendText(clinicId, r.contactId, "Oi Bia, aqui é a recepção.", { author: "Recepção" });
  await fimDoDebounce();
  await app.jobs.drain({ queues: [QUEUES.AI_REPLY], timeoutMs: 15_000 });
  assert.equal(chamadas.length, antes);
  assert.equal(await respostasIa(r.contactId), 0);
});

test("fora do horário: um aviso por hora, guardado no banco", async () => {
  await app.ai.salvarSettings(clinicId, { autoReply: true, debounceSec: 0, away: { enabled: true, days: [], text: "Estamos fechados." } });
  const r = await app.wa.handleInbound(clinicId, { phone: "5511955550003", name: "Caio", text: "Oi", waId: "away-1" }, ESPERA);
  // O aviso sai por um job ai.reply do tipo regra (o wa.inbound não envia nada ao provedor).
  await app.jobs.drain({ queues: [QUEUES.AI_REPLY], timeoutMs: 15_000 });
  const avisos = async () =>
    (await app.db.one("SELECT COUNT(*) AS n FROM wa_messages WHERE contact_id = ? AND body = 'Estamos fechados.'", [r.contactId])).n;
  assert.equal(await avisos(), 1);
  assert.ok((await app.db.one("SELECT last_away_at FROM wa_contacts WHERE id = ?", [r.contactId])).last_away_at);
  await app.wa.handleInbound(clinicId, { phone: "5511955550003", name: "Caio", text: "alguém?", waId: "away-2" }, ESPERA);
  await app.jobs.drain({ queues: [QUEUES.AI_REPLY], timeoutMs: 15_000 });
  assert.equal(await avisos(), 1, "o segundo aviso só depois de uma hora");
});

test("retentativa do wa.inbound refaz os ganchos da mensagem já gravada só se não terminaram (hooks_at); reentrega comum não", async () => {
  await app.ai.salvarSettings(clinicId, { autoReply: true, debounceSec: 30, keywords: [], welcome: { enabled: false }, away: { enabled: false } });
  const msg = { phone: "5511955550009", name: "Lia", text: "Oi", waId: "retry-1" };
  const r = await app.wa.processInbound(clinicId, [msg], ESPERA);
  assert.equal(r, 1);
  const contato = await app.db.one("SELECT id, ai_ticket FROM wa_contacts WHERE phone LIKE ?", ["%55550009"]);
  const ticket = Number(contato.ai_ticket);
  assert.ok((await app.db.one("SELECT hooks_at FROM wa_messages WHERE wa_id = 'retry-1'")).hooks_at, "ganchos marcados no fim");
  assert.equal(await app.wa.processInbound(clinicId, [msg], ESPERA), 0, "reentrega do provedor: ignorada");
  assert.equal(Number((await app.db.one("SELECT ai_ticket FROM wa_contacts WHERE id = ?", [contato.id])).ai_ticket), ticket);
  assert.equal(await app.wa.processInbound(clinicId, [msg], { ...ESPERA, refazerGanchos: true }), 0, "ganchos já feitos: a retentativa não repete");
  assert.equal(Number((await app.db.one("SELECT ai_ticket FROM wa_contacts WHERE id = ?", [contato.id])).ai_ticket), ticket);
  // O worker caiu antes de terminar os ganchos: sem a marca, a retentativa refaz.
  await app.db.run("UPDATE wa_messages SET hooks_at = NULL WHERE wa_id = 'retry-1'");
  assert.equal(await app.wa.processInbound(clinicId, [msg], { ...ESPERA, refazerGanchos: true }), 0, "não grava de novo");
  assert.equal(Number((await app.db.one("SELECT ai_ticket FROM wa_contacts WHERE id = ?", [contato.id])).ai_ticket), ticket + 1, "a IA foi chamada de novo");
  assert.equal(Number((await app.db.one("SELECT COUNT(*) AS n FROM wa_messages WHERE contact_id = ? AND direction = 'in'", [contato.id])).n), 1);
  await app.ai.salvarSettings(clinicId, { autoReply: false });
});

test("retentativa do wa.inbound não reenvia a resposta de palavra-chave", async () => {
  await app.ai.salvarSettings(clinicId, { autoReply: false, keywords: [{ words: "preço", reply: "Consulta: R$ 200." }], welcome: { enabled: false }, away: { enabled: false } });
  // Conta as respostas de regra que vão para a fila (o envio ao provedor é do job ai.reply).
  const regras = [];
  const enqueue = app.jobs.enqueue;
  app.jobs.enqueue = async (name, data, opts) => {
    if (name === QUEUES.AI_REPLY && data?.kind === "rule") regras.push(data.text);
    return enqueue.call(app.jobs, name, data, opts);
  };
  try {
    const msg = { phone: "5511955550010", name: "Rui", text: "qual o preço?", waId: "kw-retry-1" };
    assert.equal(await app.wa.processInbound(clinicId, [msg], ESPERA), 1);
    assert.deepEqual(regras, ["Consulta: R$ 200."]);
    assert.equal(await app.wa.processInbound(clinicId, [msg], { ...ESPERA, refazerGanchos: true }), 0);
    assert.deepEqual(regras, ["Consulta: R$ 200."], "a palavra-chave não saiu de novo");
  } finally {
    app.jobs.enqueue = enqueue;
    await app.ai.salvarSettings(clinicId, { keywords: [] });
  }
});
