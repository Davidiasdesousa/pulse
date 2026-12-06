// M5-T3: normalização dos eventos do webhook da Evolution v2 (sem banco). Fixtures em
// test/fixtures/evolution/: connection-update-{connecting,close} e qrcode-updated são capturas
// reais da v2.3.8; as de mensagem saem da documentação (a M5-T7 troca por capturas reais).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { motivoDaQueda, nomeDoEvento, parseEvolutionEvent, tokenConfere, hashDoToken } from "../server/wa/evolution-managed.mjs";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "evolution");
const fx = (nome) => JSON.parse(fs.readFileSync(path.join(DIR, `${nome}.json`), "utf8"));

test("MESSAGES_UPSERT texto e texto estendido", () => {
  const r = parseEvolutionEvent(fx("messages-upsert-text"));
  assert.equal(r.tipo, "mensagens");
  assert.deepEqual(r.messages, [{ phone: "5511988887777", name: "Maria Souza", waId: "3EB0A1B2C3D4E5F60001", jid: "5511988887777@s.whatsapp.net", ts: 1796545800, text: "Oi, tem horário amanhã?" }]);
  assert.equal(parseEvolutionEvent(fx("messages-upsert-extended-text")).messages[0].text, "Pode ser às 14h? https://exemplo.com");
});

test("MESSAGES_UPSERT com mídia: imagem, áudio e documento trazem o base64, o tipo e a legenda", () => {
  const img = parseEvolutionEvent(fx("messages-upsert-image")).messages[0];
  assert.equal(img.text, "Minha receita");
  assert.equal(img.midia.kind, "image");
  assert.equal(img.midia.mimetype, "image/jpeg");
  assert.equal(img.midia.caption, "Minha receita");
  assert.deepEqual([...Buffer.from(img.midia.base64, "base64").subarray(0, 3)], [0xff, 0xd8, 0xff]);
  const audio = parseEvolutionEvent(fx("messages-upsert-audio")).messages[0];
  assert.equal(audio.midia.kind, "audio");
  assert.equal(audio.midia.mimetype, "audio/ogg", "sem o '; codecs=opus'");
  const doc = parseEvolutionEvent(fx("messages-upsert-document")).messages[0];
  assert.equal(doc.midia.kind, "document");
  assert.equal(doc.midia.fileName, "exame.pdf");
  assert.equal(doc.midia.caption, "Resultado do exame");
  assert.ok(Buffer.from(doc.midia.base64, "base64").toString().startsWith("%PDF"));
});

test("MESSAGES_UPSERT: enviada pelo celular vira saída; grupo fica de fora; @lid usa o senderPn", () => {
  assert.deepEqual(parseEvolutionEvent(fx("messages-upsert-from-me")).messages, [
    { phone: "5511988887777", name: "Clínica", waId: "3EB0A1B2C3D4E5F60006", jid: "5511988887777@s.whatsapp.net", ts: 1796545800, text: "Respondi pelo celular", doCelular: true },
  ]);
  assert.deepEqual(parseEvolutionEvent(fx("messages-upsert-group")).messages, []);
  const lid = parseEvolutionEvent(fx("messages-upsert-lid")).messages[0];
  assert.equal(lid.phone, "5511955554444");
  assert.equal(lid.jid, "123456789012345@lid");
});

test("revisão do M5a, menor 2: fromMe em conversa @lid usa o remoteJidAlt (o senderPn seria o número da clínica)", () => {
  const base = fx("messages-upsert-lid");
  const eco = (key) => parseEvolutionEvent({ ...base, data: { ...base.data, key: { remoteJid: "123456789012345@lid", fromMe: true, id: "3EB0LIDME", ...key }, message: { conversation: "do celular" } } }).messages[0];
  const comAlt = eco({ senderPn: "5511977776666@s.whatsapp.net", remoteJidAlt: "5511955554444@s.whatsapp.net" });
  assert.equal(comAlt.phone, "5511955554444");
  assert.equal(comAlt.doCelular, true);
  // Sem o remoteJidAlt: segue só com o jid (o contato é achado pelo jid ao gravar), nunca pelo senderPn.
  const semAlt = eco({ senderPn: "5511977776666@s.whatsapp.net" });
  assert.equal(semAlt.phone, "");
  assert.equal(semAlt.jid, "123456789012345@lid");
});

test("CONNECTION_UPDATE (capturas reais) e QRCODE_UPDATED", () => {
  assert.deepEqual(parseEvolutionEvent(fx("connection-update-connecting")), { tipo: "conexao", state: "connecting", statusReason: 200, user: null });
  assert.deepEqual(parseEvolutionEvent(fx("connection-update-close")), { tipo: "conexao", state: "close", statusReason: 401, user: null });
  assert.deepEqual(parseEvolutionEvent(fx("connection-update-open")), { tipo: "conexao", state: "open", statusReason: 200, user: { id: "5511977776666@s.whatsapp.net", name: "Clínica Gerenciada" } });
  const qr = parseEvolutionEvent(fx("qrcode-updated"));
  assert.equal(qr.tipo, "qr");
  assert.match(qr.base64, /^data:image\/png;base64,/);
  assert.match(motivoDaQueda(401), /desconectada no celular/);
});

test("eventos desconhecidos ou malformados viram null; nome do evento aceita as duas grafias", () => {
  for (const ruim of [null, {}, { event: 1 }, { event: "presence.update", data: {} }, { event: "connection.update", data: { state: "x" } }, { event: "qrcode.updated", data: { qrcode: { base64: "javascript:alert(1)" } } }]) {
    assert.equal(parseEvolutionEvent(ruim), null, JSON.stringify(ruim));
  }
  assert.equal(nomeDoEvento("MESSAGES_UPSERT"), "messages.upsert");
  assert.equal(parseEvolutionEvent({ ...fx("messages-upsert-text"), event: "MESSAGES_UPSERT" }).messages.length, 1);
});

test("token do webhook: confere pelo hash; vazio, errado ou hash ruim não", () => {
  const h = hashDoToken("pevo_abc");
  assert.equal(tokenConfere("pevo_abc", h), true);
  assert.equal(tokenConfere("pevo_abd", h), false);
  assert.equal(tokenConfere("", h), false);
  assert.equal(tokenConfere("pevo_abc", null), false);
  assert.equal(tokenConfere("pevo_abc", "curto"), false);
});
