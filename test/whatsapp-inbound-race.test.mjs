import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { createWhatsAppService } from "../server/whatsapp.mjs";
import { createAiService } from "../server/ai.mjs";
import { createAtendimentoService } from "../server/atendimento.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wa-race-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let db;
let wa;
let ai;
let clinicId;

before(async () => {
  // Latencia depois de cada leitura: sem db.tx, as etapas le-decide-grava se intercalam.
  const lento = comLatencia(await dbDeTeste());
  const criado = await createApp({ db: lento, autoSeed: true, silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m") });
  db = criado.db;
  clinicId = (await db.one("SELECT id FROM clinics ORDER BY created_at LIMIT 1")).id;
  // Servicos proprios (so deste teste) sobre o mesmo banco.
  wa = createWhatsAppService(db, { dataDir: tmpDir, log: {} });
  // A fila (pg-boss) e a do app: a IA so enfileira o ai.reply (o handler e o do app).
  ai = createAiService(db, wa, { log: {}, jobs: criado.jobs, fetchImpl: async () => { throw new Error("sem rede no teste"); } });
  createAtendimentoService(db, wa, { ai });
});

after(async () => {
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("10 mensagens simultâneas com o mesmo waId: 1 mensagem, sem rejeição", async () => {
  const r = await Promise.allSettled(Array.from({ length: 10 }, () => wa.handleInbound(clinicId, { phone: "5511900000001", name: "A", text: "oi", waId: "dup-1" })));
  assert.equal(r.filter((x) => x.status === "rejected").length, 0, JSON.stringify(r.filter((x) => x.status === "rejected")));
  const n = await db.one("SELECT COUNT(*) AS n FROM wa_messages WHERE clinic_id = ? AND wa_id = 'dup-1'", [clinicId]);
  assert.equal(n.n, 1);
});

test("10 mensagens simultâneas do mesmo telefone com waId diferentes: 1 contato, 10 mensagens", async () => {
  const r = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => wa.handleInbound(clinicId, { phone: "5511900000002", name: "B", text: `m${i}`, waId: `multi-${i}` })));
  assert.equal(r.filter((x) => x.status === "rejected").length, 0);
  const c = await db.one("SELECT COUNT(*) AS n FROM wa_contacts WHERE clinic_id = ? AND phone = '5511900000002'", [clinicId]);
  assert.equal(c.n, 1);
  const m = await db.one("SELECT COUNT(*) AS n FROM wa_messages WHERE clinic_id = ? AND wa_id LIKE 'multi-%'", [clinicId]);
  assert.equal(m.n, 10);
});

test("mensagens seguidas de um contato novo com agente de triagem: 1 evento 'Atendida pelo agente'", async () => {
  await ai.salvarSettings(clinicId, { autoReply: true, debounceSec: 0, maxRepliesPerDay: 0 });
  await ai.saveAgent(clinicId, { name: "Triagem", instructions: "x" });
  for (let i = 0; i < 4; i++) {
    await wa.handleInbound(clinicId, { phone: "5511900000003", name: "C", text: `oi ${i}`, waId: `tri-${i}` });
  }
  // Os ouvintes de onInbound nao sao aguardados: espera a contagem estabilizar (teto de 3 s).
  // So os eventos deste contato: ganchos dos testes anteriores (10 mensagens cada, um por vez
  // na trava da conversa no Postgres) ainda podem estar rodando e, com o agente ja criado
  // aqui, atribuir as conversas deles.
  const contarEventos = () => db.one(
    `SELECT COUNT(*) AS n FROM wa_messages m JOIN wa_contacts c ON c.id = m.contact_id
     WHERE m.clinic_id = ? AND c.phone = '5511900000003' AND m.direction = 'event' AND m.body LIKE 'Atendida pelo agente%'`,
    [clinicId],
  );
  let ev = await contarEventos();
  let estavel = 0;
  const limite = Date.now() + 3000;
  while (Date.now() < limite && estavel < 4) {
    await new Promise((ok) => setTimeout(ok, 100));
    const atual = await contarEventos();
    estavel = atual.n === ev.n && atual.n >= 1 ? estavel + 1 : 0;
    ev = atual;
  }
  assert.equal(ev.n, 1);
});

test("salvamentos simultâneos de configuração da IA não perdem edições", async () => {
  await Promise.all([
    ai.salvarSettings(clinicId, { humanPauseHours: 99 }),
    ai.salvarSettings(clinicId, { debounceSec: 33 }),
    ai.rememberPublicBaseUrl(clinicId, "https://novo.exemplo.com"),
  ]);
  const s = await ai.lerSettings(clinicId);
  assert.equal(s.humanPauseHours, 99);
  assert.equal(s.debounceSec, 33);
  assert.equal(s.publicBaseUrl, "https://novo.exemplo.com");
});
