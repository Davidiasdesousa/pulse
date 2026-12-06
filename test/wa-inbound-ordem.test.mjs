// Revisão do M3b, I1: o grupo do pg-boss só bloqueia enquanto o job está ativo; um job em
// retentativa libera o grupo e as mensagens seguintes do contato são gravadas antes. A conversa
// segue a hora do provedor (created_at = timestamp do provedor, quando plausível), e a IA só
// responde à entrada mais nova.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";
import { ordemMensagem } from "../server/db.mjs";
import { instanteDoProvedor, parseWebhookMessages } from "../server/whatsapp.mjs";
import { PG_TEST_URL, criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wa-ordem-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let banco = null;
let app;
let server;
let base;
let clinicId;
let token;

before(async () => {
  banco = PG_TEST_URL ? await criarBancoDeTeste() : null;
  app = await createApp({
    ...(banco ? { databaseUrl: banco.url } : { dbPath: path.join(tmpDir, "ordem.sqlite") }),
    silent: true, whatsappDir: tmpDir, storageDir: path.join(tmpDir, "storage"),
    // Retentativa em 1 s (a política real começa em 2 s com backoff).
    jobsOptions: { pollingIntervalSeconds: 0.5, overrides: { [QUEUES.WA_INBOUND]: { retryDelay: 1, retryBackoff: false } } },
  });
  clinicId = (await app.db.one("SELECT id FROM clinics ORDER BY created_at LIMIT 1")).id;
  token = (await app.wa.getConnection(clinicId)).webhook_token;
  server = app.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  try { await app?.db.close(); } catch {}
  if (banco) await banco.apagar().catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const postar = (body) =>
  fetch(`${base}/api/public/whatsapp/${clinicId}/webhook?token=${token}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("retentativa do wa.inbound: a conversa sai na ordem do provedor e a IA só responde à mais nova", async () => {
  // Debounce longo: o ticket da IA conta dentro do wa.inbound, e nenhum ai.reply roda no teste.
  await app.ai.salvarSettings(clinicId, { autoReply: true, debounceSec: 60, keywords: [], welcome: { enabled: false }, away: { enabled: false } });
  const fone = "5511955550001";
  const t0 = Math.floor(Date.now() / 1000) - 60;
  const evo = (id, texto, ts) => ({ data: { key: { remoteJid: `${fone}@s.whatsapp.net`, id }, message: { conversation: texto }, messageTimestamp: ts }, pushName: "Olga" });

  // pg-boss: a 1ª tentativa do job da primeira mensagem falha; as seguintes passam. A fila em
  // memória segura o grupo durante a retentativa, então lá o mesmo efeito vem do provedor
  // entregando a primeira por último.
  const pgboss = app.jobs.driver === "pgboss";
  const original = app.wa.processInbound;
  let falhas = 0;
  app.wa.processInbound = async (cid, msgs, opts) => {
    if (pgboss && falhas === 0 && msgs.some((m) => m.waId === "ORD-1")) {
      falhas += 1;
      throw new Error("falha simulada na 1ª tentativa");
    }
    return original(cid, msgs, opts);
  };
  const ganchos = [];
  app.wa.setHooks({ onInbound: (p) => void ganchos.push({ text: p.text, maisNova: p.maisNova }) });

  try {
    const entregas = [["ORD-1", "primeira", t0], ["ORD-2", "segunda", t0 + 1], ["ORD-3", "terceira", t0 + 2]];
    if (!pgboss) entregas.push(entregas.shift());
    for (const [id, texto, ts] of entregas) {
      assert.equal((await postar(evo(id, texto, ts))).status, 200);
    }
    await app.jobs.drain({ queues: [QUEUES.WA_INBOUND], timeoutMs: 60_000 });
  } finally {
    app.wa.processInbound = original;
  }
  assert.equal(falhas, pgboss ? 1 : 0, "pg-boss: a primeira mensagem falhou uma vez e foi retentada");

  const contato = await app.db.one("SELECT id, ai_ticket, last_preview, last_message_at FROM wa_contacts WHERE clinic_id = ? AND phone = ?", [clinicId, fone]);
  // Gravação: a primeira entrou por último (a retentativa liberou o grupo, ou chegou por último).
  const porGravacao = await app.db.all(`SELECT wa_id FROM wa_messages WHERE contact_id = ? ORDER BY ${ordemMensagem(app.db)}`, [contato.id]);
  assert.deepEqual(porGravacao.map((m) => m.wa_id), ["ORD-2", "ORD-3", "ORD-1"], "cenário da revisão reproduzido");
  // Conversa (mesma ordem da tela): hora do provedor.
  const conversa = await app.db.all(`SELECT wa_id, created_at FROM wa_messages WHERE contact_id = ? AND direction = 'in' ORDER BY created_at, ${ordemMensagem(app.db)}`, [contato.id]);
  assert.deepEqual(conversa.map((m) => m.wa_id), ["ORD-1", "ORD-2", "ORD-3"]);
  assert.equal(conversa[0].created_at, new Date(t0 * 1000).toISOString());
  // O resumo do contato não volta para a mensagem antiga.
  assert.equal(contato.last_preview, "terceira");
  assert.equal(contato.last_message_at, new Date((t0 + 2) * 1000).toISOString());

  // IA: segunda e terceira tiraram ticket; a primeira, gravada depois, não (não é a mais nova).
  assert.deepEqual(ganchos, [
    { text: "segunda", maisNova: true },
    { text: "terceira", maisNova: true },
    { text: "primeira", maisNova: false },
  ]);
  assert.equal(Number(contato.ai_ticket), 2, "a IA respondeu só à entrada mais nova");
});

test("instanteDoProvedor: segundos, milissegundos e ISO; fora da janela (24 h atrás, 5 min à frente) vira null", () => {
  const agora = Date.parse("2026-12-06T12:00:00.000Z");
  assert.equal(instanteDoProvedor(agora / 1000 - 30, agora), "2026-12-06T11:59:30.000Z");
  assert.equal(instanteDoProvedor(String(agora / 1000 - 30), agora), "2026-12-06T11:59:30.000Z");
  assert.equal(instanteDoProvedor(agora - 1500, agora), "2026-12-06T11:59:58.500Z");
  assert.equal(instanteDoProvedor("2026-12-06T11:00:00Z", agora), "2026-12-06T11:00:00.000Z");
  assert.equal(instanteDoProvedor(agora / 1000 - 25 * 3600, agora), null, "mais de 24 h atrás");
  assert.equal(instanteDoProvedor(agora / 1000 + 6 * 60, agora), null, "mais de 5 min à frente");
  for (const ruim of [null, undefined, "", "abc", NaN, {}]) assert.equal(instanteDoProvedor(ruim, agora), null);
  // O parser só põe sentAt quando há hora plausível.
  const meta = { entry: [{ changes: [{ value: { messages: [{ from: "5511900000001", id: "w1", timestamp: String(agora / 1000 - 5), text: { body: "oi" } }] } }] }] };
  assert.equal(parseWebhookMessages(meta, agora)[0].sentAt, "2026-12-06T11:59:55.000Z");
  assert.equal("sentAt" in parseWebhookMessages(meta, agora + 2 * 86_400_000)[0], false);
});
