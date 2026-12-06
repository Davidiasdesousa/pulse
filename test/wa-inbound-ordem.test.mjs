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
import { instanteDoProvedor, parseWebhookMessages } from "../server/whatsapp.mjs";
import { criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wa-ordem-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let banco = null;
let app;
let server;
let base;
let clinicId;
let token;

before(async () => {
  banco = await criarBancoDeTeste();
  app = await createApp({
    databaseUrl: banco.url,
    silent: true, whatsappDir: tmpDir, storageDir: path.join(tmpDir, "storage"),
    // Retentativa longe (30 s): o teste solta a retentativa na hora certa (start_after), sem
    // depender do tempo que o Postgres compartilhado leva para gravar as outras duas.
    jobsOptions: { pollingIntervalSeconds: 0.5, overrides: { [QUEUES.WA_INBOUND]: { retryDelay: 30, retryBackoff: false } } },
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
  await banco?.apagar().catch(() => {});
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

  // pg-boss: a 1ª tentativa do job da primeira mensagem falha; as seguintes passam.
  const original = app.wa.processInbound;
  let falhas = 0;
  app.wa.processInbound = async (cid, msgs, opts) => {
    if (falhas === 0 && msgs.some((m) => m.waId === "ORD-1")) {
      falhas += 1;
      throw new Error("falha simulada na 1ª tentativa");
    }
    return original(cid, msgs, opts);
  };
  const ganchos = [];
  app.wa.setHooks({ onInbound: (p) => void ganchos.push({ text: p.text, maisNova: p.maisNova }) });

  /** Espera a condição (consulta ao banco) ficar verdadeira. */
  const esperar = async (fn, rotulo) => {
    const limite = Date.now() + 30_000;
    while (!(await fn())) {
      if (Date.now() > limite) throw new Error(`tempo esgotado: ${rotulo}`);
      await new Promise((ok) => setTimeout(ok, 50));
    }
  };
  const gravadas = async () => (await app.db.all("SELECT wa_id FROM wa_messages WHERE clinic_id = ? AND wa_id IN ('ORD-1', 'ORD-2', 'ORD-3')", [clinicId])).map((m) => m.wa_id);
  try {
    // Determinístico (antes dependia de a retentativa de 1 s sair depois das outras duas, o que
    // falhava com o Postgres carregado): ORD-1 falha e fica em retentativa; ORD-2 e ORD-3 entram e
    // são gravadas (a retentativa não segura o grupo); só então a retentativa é liberada.
    assert.equal((await postar(evo("ORD-1", "primeira", t0))).status, 200);
    await esperar(async () => falhas === 1 && Boolean(await app.db.one("SELECT 1 AS x FROM pgboss.job WHERE name = ? AND state = 'retry'", [QUEUES.WA_INBOUND])), "ORD-1 em retentativa");
    for (const [id, texto, ts] of [["ORD-2", "segunda", t0 + 1], ["ORD-3", "terceira", t0 + 2]]) {
      assert.equal((await postar(evo(id, texto, ts))).status, 200);
    }
    await esperar(async () => (await gravadas()).length === 2, "ORD-2 e ORD-3 gravadas");
    await app.db.run("UPDATE pgboss.job SET start_after = now() WHERE name = ? AND state = 'retry'", [QUEUES.WA_INBOUND]);
    await app.jobs.drain({ queues: [QUEUES.WA_INBOUND], timeoutMs: 60_000 });
  } finally {
    app.wa.processInbound = original;
  }
  assert.equal(falhas, 1, "pg-boss: a primeira mensagem falhou uma vez e foi retentada");

  const contato = await app.db.one("SELECT id, ai_ticket, last_preview, last_message_at FROM wa_contacts WHERE clinic_id = ? AND phone = ?", [clinicId, fone]);
  // Gravação: a primeira entrou por último (a retentativa liberou o grupo).
  const porGravacao = await app.db.all(`SELECT wa_id FROM wa_messages WHERE contact_id = ? ORDER BY seq`, [contato.id]);
  assert.deepEqual(porGravacao.map((m) => m.wa_id), ["ORD-2", "ORD-3", "ORD-1"], "cenário da revisão reproduzido");
  // Conversa (mesma ordem da tela): hora do provedor.
  const conversa = await app.db.all(`SELECT wa_id, created_at FROM wa_messages WHERE contact_id = ? AND direction = 'in' ORDER BY created_at, seq`, [contato.id]);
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

test("revisão do M4, I1: webhook atrasado depois de uma saída da clínica deixa a conversa aguardando e no topo", async () => {
  await app.ai.salvarSettings(clinicId, { autoReply: false, keywords: [], welcome: { enabled: false }, away: { enabled: false } });
  const fone = "5511955550002";
  const outro = "5511955550003";
  const t0 = Math.floor(Date.now() / 1000) - 120;
  const evo = (f, id, texto, ts) => ({ data: { key: { remoteJid: `${f}@s.whatsapp.net`, id }, message: { conversation: texto }, messageTimestamp: ts }, pushName: "Rui" });
  assert.equal((await postar(evo(fone, "ATR-1", "bom dia", t0))).status, 200);
  await app.jobs.drain({ queues: [QUEUES.WA_INBOUND], timeoutMs: 30_000 });
  const contato = await app.db.one("SELECT id FROM wa_contacts WHERE clinic_id = ? AND phone = ?", [clinicId, fone]);
  // A clínica responde agora; outra conversa recebe logo depois.
  const saida = await app.wa.insertMessage(clinicId, contato.id, { direction: "out", author: "Recepção", body: "Bom dia! Como posso ajudar?", status: "sent" });
  assert.equal((await postar(evo(outro, "ATR-O", "oi", Math.floor(Date.parse(saida.created_at) / 1000)))).status, 200);
  await app.jobs.drain({ queues: [QUEUES.WA_INBOUND], timeoutMs: 30_000 });
  // O provedor entrega atrasada uma mensagem com hora de ANTES da resposta da clínica.
  assert.equal((await postar(evo(fone, "ATR-2", "quero marcar", t0 + 30))).status, 200);
  await app.jobs.drain({ queues: [QUEUES.WA_INBOUND], timeoutMs: 30_000 });

  const atrasada = await app.db.one("SELECT created_at FROM wa_messages WHERE wa_id = 'ATR-2'");
  assert.equal(atrasada.created_at, new Date(Date.parse(saida.created_at) + 1).toISOString(), "1 ms depois da saída");
  const ultima = await app.db.one("SELECT direction FROM wa_messages WHERE contact_id = ? ORDER BY created_at DESC, seq DESC LIMIT 1", [contato.id]);
  assert.equal(ultima.direction, "in", "a vez é da clínica (aguardando)");
  const c = await app.db.one("SELECT last_preview, last_message_at FROM wa_contacts WHERE id = ?", [contato.id]);
  assert.equal(c.last_preview, "quero marcar");
  const lista = await app.db.all("SELECT phone FROM wa_contacts WHERE clinic_id = ? AND phone IN (?, ?) ORDER BY COALESCE(last_message_at, created_at) DESC", [clinicId, fone, outro]);
  assert.deepEqual(lista.map((x) => x.phone), [fone, outro], "a conversa sobe para o topo");
});

test("horaDaEntrada: hora do provedor, nunca no futuro, no mínimo 1 ms depois da última saída", async () => {
  const { horaDaEntrada } = await import("../server/whatsapp.mjs");
  const agora = Date.parse("2026-12-06T12:00:00.000Z");
  assert.equal(horaDaEntrada("2026-12-06T11:59:00.000Z", null, agora), "2026-12-06T11:59:00.000Z");
  assert.equal(horaDaEntrada("2026-12-06T12:04:00.000Z", null, agora), "2026-12-06T12:00:00.000Z", "futuro vira agora");
  assert.equal(horaDaEntrada(null, null, agora), "2026-12-06T12:00:00.000Z");
  assert.equal(horaDaEntrada("2026-12-06T11:59:00.000Z", "2026-12-06T11:59:30.000Z", agora), "2026-12-06T11:59:30.001Z");
  assert.equal(horaDaEntrada("2026-12-06T11:59:50.000Z", "2026-12-06T11:59:30.000Z", agora), "2026-12-06T11:59:50.000Z");
});
