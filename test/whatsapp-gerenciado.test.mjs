// M5-T2..T4: WhatsApp gerenciado (provedor evolution_managed) contra a Evolution falsa
// (test/helpers/evolution-falso.mjs): conectar cria a instância pulso_<clínica> com o webhook e o
// token da clínica (o banco guarda só o hash), QR pelo polling, eventos do webhook pela fila,
// desconectar, provedores por ambiente; entrada normalizada; envio pela fila wa.send.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { webhookBase } from "../server/routes-whatsapp.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";
import { createWhatsAppService } from "../server/whatsapp.mjs";
import { createEvolutionClient } from "../server/wa/evolution-client.mjs";
import { createLocalStorage } from "../server/storage/index.mjs";
import { QR_FALSO, criarEvolutionFalsa } from "./helpers/evolution-falso.mjs";
import { criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wa-gerenciado-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";
// M5-T4: intervalo entre envios da mesma instância encurtado para o teste.
process.env.PULSO_WA_SEND_INTERVAL_MS = "250";

const CLI = "cli_ger";
const INSTANCIA = `pulso_${CLI}`;
let banco;
let evo;
let app;
let server;
let base;
let cookie;

before(async () => {
  evo = await criarEvolutionFalsa();
  banco = await criarBancoDeTeste();
  app = await createApp({
    databaseUrl: banco.url,
    autoSeed: false,
    silent: true,
    whatsappDir: tmpDir,
    storageDir: path.join(tmpDir, "storage"),
    evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey }),
    jobsOptions: { pollingIntervalSeconds: 0.5 },
  });
  server = app.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  // A Evolution chama o webhook neste endereço.
  process.env.PULSO_EVOLUTION_WEBHOOK_BASE = base;
  const res = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setupToken: "token-de-teste", name: "Dona", email: "dona@teste.com", password: "senha-bem-forte-123" }),
  });
  assert.equal(res.status, 201);
  cookie = res.headers.get("set-cookie").split(";")[0];
  const { user } = await res.json();
  const now = new Date().toISOString();
  await app.db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES (?, ?, 'Clinica Gerenciada', 'geral', ?, ?)", [CLI, CLI, now, now]);
  await app.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)", [user.id, CLI, now]);
});

after(async () => {
  delete process.env.PULSO_EVOLUTION_WEBHOOK_BASE;
  if (server) await new Promise((r) => server.close(r));
  try { await app?.db.close(); } catch {}
  await evo?.fechar();
  await banco?.apagar().catch(() => {});
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const api = (rota, metodo = "GET", corpo) =>
  fetch(`${base}/api/admin/whatsapp${rota}`, {
    method: metodo,
    headers: { "Content-Type": "application/json", Cookie: cookie, "X-Clinic-Id": CLI },
    ...(corpo ? { body: JSON.stringify(corpo) } : {}),
  });
const conexao = () => app.db.one("SELECT * FROM wa_connections WHERE clinic_id = ?", [CLI]);
const tokenDoWebhook = () => new URL(evo.instancias.get(INSTANCIA).webhook).searchParams.get("token");
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const drenar = () => app.jobs.drain({ queues: [QUEUES.WA_INBOUND], timeoutMs: 30_000 });

test("M5-T2: conectar cria pulso_<clínica> com o webhook e o token da clínica; o banco guarda só o hash", async () => {
  const r = await api("/connect", "POST", { provider: "evolution_managed" });
  assert.equal(r.status, 200);
  const st = await r.json();
  assert.equal(st.provider, "evolution_managed");
  assert.equal(st.status, "qr");
  assert.equal(st.qrDataUrl, QR_FALSO);
  const i = evo.instancias.get(INSTANCIA);
  assert.ok(i, "instância criada na Evolution");
  const url = new URL(i.webhook);
  assert.equal(`${url.origin}${url.pathname}`, `${base}/api/public/whatsapp/${CLI}/webhook`);
  const token = url.searchParams.get("token");
  assert.match(token, /^pevo_[\w-]{32}$/);
  const c = await conexao();
  assert.equal(c.provider, "evolution_managed");
  assert.equal(c.managed_token_hash, sha(token));
  assert.ok(!JSON.stringify(c).includes(token), "o token em si não fica no banco");
  assert.deepEqual(evo.chamadas.find((x) => x.path === "/instance/create").body.webhook.events, ["MESSAGES_UPSERT", "CONNECTION_UPDATE", "QRCODE_UPDATED"]);
});

test("M5-T2/T3: QR pelo polling; QRCODE_UPDATED e CONNECTION_UPDATE pelo webhook mudam o status", async () => {
  const qr1 = await (await api("/qr")).json();
  assert.equal(qr1.status, "qr");
  // Evento real da v2 (test/fixtures/evolution/qrcode-updated.json) com o QR novo.
  const novo = "data:image/png;base64,QRNOVO";
  assert.equal((await evo.emitir(INSTANCIA, "qrcode.updated", { qrcode: { instance: INSTANCIA, pairingCode: null, code: "2@x", base64: novo } })).status, 200);
  await drenar();
  assert.equal((await (await api("/qr")).json()).qrDataUrl, novo);
  // A pessoa leu o QR: connection.update open.
  evo.abrir(INSTANCIA);
  await evo.emitir(INSTANCIA, "connection.update", { instance: INSTANCIA, wuid: "5511977776666@s.whatsapp.net", profileName: "Clínica", state: "open", statusReason: 200 });
  await drenar();
  const aberto = await (await api("/qr")).json();
  assert.equal(aberto.status, "connected");
  assert.equal(aberto.qrDataUrl, null);
  assert.deepEqual(aberto.connectedUser, { id: "5511977776666@s.whatsapp.net", name: "Clínica" });
  assert.equal((await (await api("/status")).json()).status, "connected");
  // QR atrasado depois de aberta não volta a tela para o QR.
  await evo.emitir(INSTANCIA, "qrcode.updated", { qrcode: { instance: INSTANCIA, base64: "data:image/png;base64,VELHO" } });
  await drenar();
  assert.equal((await (await api("/qr")).json()).status, "connected");
});

test("M5-T2: sem webhook (Evolution não alcança o Pulso), o /qr pergunta à Evolution", async () => {
  await app.db.run("UPDATE wa_connections SET managed_state = 'connecting', managed_qr = NULL, managed_qr_at = NULL WHERE clinic_id = ?", [CLI]);
  evo.instancias.get(INSTANCIA).state = "connecting";
  const r = await (await api("/qr")).json();
  assert.equal(r.status, "qr");
  assert.equal(r.qrDataUrl, QR_FALSO);
  evo.abrir(INSTANCIA);
  await app.db.run("UPDATE wa_connections SET managed_qr_at = ? WHERE clinic_id = ?", [new Date(Date.now() - 60_000).toISOString(), CLI]);
  assert.equal((await (await api("/qr")).json()).status, "connected");
});

test("M5-T2: webhook só com o token da clínica; token velho para de valer ao reconectar; outra instância é ignorada", async () => {
  const hook = `${base}/api/public/whatsapp/${CLI}/webhook`;
  const ev = { event: "connection.update", instance: INSTANCIA, data: { instance: INSTANCIA, state: "close", statusReason: 401 } };
  const postar = (q, corpo = ev) => fetch(`${hook}${q}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corpo) });
  assert.equal((await postar("")).status, 401);
  assert.equal((await postar("?token=pevo_errado")).status, 401);
  const velho = tokenDoWebhook();
  // Reconectar: a instância já existe, só troca o webhook (token novo).
  const r = await api("/connect", "POST", {});
  assert.equal(r.status, 200);
  assert.equal(evo.chamadas.filter((x) => x.path === `/webhook/set/${INSTANCIA}`).length, 1);
  const novo = tokenDoWebhook();
  assert.notEqual(novo, velho);
  // Revisão do M5a (I-4): o token anterior vale mais 5 min (eventos já na fila da Evolution).
  assert.equal((await postar(`?token=${velho}`, { ...ev, instance: "pulso_outra" })).status, 200, "token anterior ainda na janela");
  await app.db.run("UPDATE wa_connections SET managed_token_prev_until = ? WHERE clinic_id = ?", [Date.now() - 1, CLI]);
  assert.equal((await postar(`?token=${velho}`)).status, 401, "token velho não vale mais depois da janela");
  // Evento de outra instância com o token desta clínica: ignorado.
  const outra = await postar(`?token=${novo}`, { ...ev, instance: "pulso_outra" });
  assert.deepEqual(await outra.json(), { ok: true, queued: 0 });
  // Sem `instance` (revisão do M5a, menor 3): também ignorado.
  const { instance: _sem, ...semInstancia } = ev;
  assert.deepEqual(await (await postar(`?token=${novo}`, semInstancia)).json(), { ok: true, queued: 0 });
  assert.deepEqual(await (await postar(`?token=${novo}`)).json(), { ok: true, queued: 1 });
  await drenar();
  const st = await (await api("/qr")).json();
  assert.equal(st.status, "disconnected");
  assert.match(st.lastError, /desconectada no celular/);
});

test("M5-T2: desconectar faz logout na Evolution; com wipe apaga a instância e o token", async () => {
  await api("/connect", "POST", {});
  evo.abrir(INSTANCIA);
  const r = await api("/disconnect", "POST", { wipe: false });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).status, "disconnected");
  assert.equal(evo.instancias.get(INSTANCIA).state, "close");
  const w = await api("/disconnect", "POST", { wipe: true });
  assert.equal(w.status, 200);
  assert.equal(evo.instancias.has(INSTANCIA), false);
  assert.equal((await conexao()).managed_token_hash, null);
  // Conectar de novo cria outra instância.
  assert.equal((await api("/connect", "POST", {})).status, 200);
  assert.ok(evo.instancias.has(INSTANCIA));
});

test("M5-T2: provedores por ambiente (PULSO_SAAS=1: evolution_managed e meta; sem Evolution, o gerenciado some)", async () => {
  const storage = createLocalStorage({ dir: path.join(tmpDir, "s2") });
  const cliente = createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey });
  const saas = createWhatsAppService(app.db, { log: {}, storage, evolution: cliente, env: { PULSO_SAAS: "1" } });
  const cfg = await saas.getPublicConfig(CLI);
  assert.deepEqual(Object.keys(cfg.providers).sort(), ["evolution_managed", "meta"]);
  assert.deepEqual(cfg.providers.evolution_managed.fields, [], "a clínica não preenche nada");
  await assert.rejects(saas.setActiveProvider(CLI, "baileys"), (e) => e.status === 400 && e.code === "PROVIDER_UNAVAILABLE");
  const lista = createWhatsAppService(app.db, { log: {}, storage, evolution: cliente, env: { PULSO_WA_PROVIDERS: "evolution_managed" } });
  assert.deepEqual(Object.keys((await lista.getPublicConfig(CLI)).providers), ["evolution_managed"]);
  const semEvo = createWhatsAppService(app.db, { log: {}, storage, evolution: null, env: {} });
  const cfg2 = await semEvo.getPublicConfig(CLI);
  assert.ok(!("evolution_managed" in cfg2.providers));
  assert.ok("baileys" in cfg2.providers);
  await assert.rejects(semEvo.connectManaged(CLI, { webhookBase: base }), (e) => e.status === 503);
});

// ---------------------------------------------------------------- M5-T3: entrada normalizada
const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "fixtures", "evolution");
const fixture = (nome) => {
  const b = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${nome}.json`), "utf8"));
  delete b._origem;
  // A hora da fixture fica plausível (a gravação usa a hora do provedor).
  if (b.data?.messageTimestamp) b.data.messageTimestamp = Math.floor(Date.now() / 1000) - 30;
  return b;
};
const postarFixture = (corpo) =>
  fetch(`${base}/api/public/whatsapp/${CLI}/webhook?token=${tokenDoWebhook()}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corpo) });

test("M5-T3: MESSAGES_UPSERT de texto, imagem, áudio e documento vira wa_messages; a mídia vai para o storage", async () => {
  for (const nome of ["messages-upsert-text", "messages-upsert-extended-text", "messages-upsert-image", "messages-upsert-audio", "messages-upsert-document", "messages-upsert-group", "messages-upsert-lid"]) {
    const r = await postarFixture(fixture(nome));
    assert.equal(r.status, 200, nome);
  }
  await drenar();
  const contato = await app.db.one("SELECT * FROM wa_contacts WHERE clinic_id = ? AND phone = '5511988887777'", [CLI]);
  assert.equal(contato.name, "Maria Souza");
  const msgs = await app.db.all("SELECT wa_id, body, meta_json, direction FROM wa_messages WHERE contact_id = ? ORDER BY created_at, seq", [contato.id]);
  assert.deepEqual(msgs.map((m) => m.body), ["Oi, tem horário amanhã?", "Pode ser às 14h? https://exemplo.com", "Minha receita", "🎤 Áudio", "Resultado do exame"]);
  const midias = msgs.map((m) => JSON.parse(m.meta_json).media).filter(Boolean);
  assert.deepEqual(midias.map((x) => [x.kind, x.file, x.mimetype]), [
    ["image", "wa_3EB0A1B2C3D4E5F60003.jpg", "image/jpeg"],
    ["audio", "wa_3EB0A1B2C3D4E5F60004.ogg", "audio/ogg"],
    ["document", "wa_3EB0A1B2C3D4E5F60005.pdf", "application/pdf"],
  ]);
  const fx = fixture("messages-upsert-image");
  const salvo = await app.storage.getStream(`clinics/${CLI}/whatsapp/wa_3EB0A1B2C3D4E5F60003.jpg`);
  const partes = [];
  for await (const c of salvo.stream) partes.push(c);
  assert.ok(Buffer.concat(partes).equals(Buffer.from(fx.data.message.base64, "base64")), "os bytes do base64 chegaram ao storage");
  // A mídia abre pela rota da conversa (com a caixa de areia).
  const rota = await api("/media/wa_3EB0A1B2C3D4E5F60005.pdf");
  assert.equal(rota.status, 200);
  assert.equal(rota.headers.get("content-type"), "application/pdf");
  // O payload do job não leva o base64 (só a chave).
  const jobs = await app.db.all("SELECT data::text AS d FROM pgboss.job WHERE name = 'wa.inbound' AND data::text LIKE '%3EB0A1B2C3D4E5F60003%'");
  assert.ok(jobs.length && jobs.every((j) => !j.d.includes(fx.data.message.base64)));
  // Grupo ficou de fora; @lid entrou pelo número real.
  assert.equal(await app.db.one("SELECT 1 AS x FROM wa_messages WHERE wa_id = '3EB0A1B2C3D4E5F60007'"), undefined);
  assert.ok(await app.db.one("SELECT 1 AS x FROM wa_contacts WHERE clinic_id = ? AND phone = '5511955554444'", [CLI]));
  // Reentrega do mesmo evento não duplica.
  await postarFixture(fixture("messages-upsert-text"));
  await drenar();
  assert.equal(Number((await app.db.one("SELECT count(*) AS n FROM wa_messages WHERE wa_id = '3EB0A1B2C3D4E5F60001'")).n), 1);
});

test("M5-T3: resposta mandada pelo celular (fromMe) entra como saída da conversa", async () => {
  assert.equal((await postarFixture(fixture("messages-upsert-from-me"))).status, 200);
  await drenar();
  const m = await app.db.one("SELECT direction, author, body FROM wa_messages WHERE wa_id = '3EB0A1B2C3D4E5F60006'");
  assert.deepEqual({ ...m }, { direction: "out", author: "Celular", body: "Respondi pelo celular" });
});

test("M5-T3: CONNECTION_UPDATE e QRCODE_UPDATED (capturas reais) vão para wa_connections", async () => {
  await postarFixture(fixture("connection-update-connecting"));
  await postarFixture(fixture("qrcode-updated"));
  await drenar();
  let c = await conexao();
  assert.equal(c.managed_state, "connecting");
  assert.match(c.managed_qr, /^data:image\/png;base64,/);
  await postarFixture(fixture("connection-update-open"));
  await drenar();
  c = await conexao();
  assert.equal(c.managed_state, "open");
  assert.equal(c.managed_qr, null);
  assert.deepEqual(JSON.parse(c.managed_user), { id: "5511977776666@s.whatsapp.net", name: "Clínica Gerenciada" });
  await postarFixture(fixture("connection-update-close"));
  await drenar();
  c = await conexao();
  assert.equal(c.managed_state, "close");
  assert.match(c.managed_error, /desconectada no celular/);
});

test("M5-T3: mídia grande (base64 > 2 MB) só passa com o token da instância; sem ele, o limite de sempre", async () => {
  const grande = fixture("messages-upsert-image");
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(3 * 1024 * 1024), Buffer.from([0xff, 0xd9])]);
  grande.data.key.id = "3EB0GRANDE000001";
  grande.data.message.base64 = jpg.toString("base64");
  const semToken = await fetch(`${base}/api/public/whatsapp/${CLI}/webhook?token=pevo_errado`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(grande) });
  assert.equal(semToken.status, 413);
  assert.equal((await postarFixture(grande)).status, 200);
  await drenar();
  assert.equal((await app.storage.getStream(`clinics/${CLI}/whatsapp/wa_3EB0GRANDE000001.jpg`)).size, jpg.length);
});

// ---------------------------------------------------------------- M5-T4: envio pela fila wa.send
const drenarEnvio = () => app.jobs.drain({ queues: [QUEUES.WA_SEND], timeoutMs: 60_000 });
async function conversaAberta() {
  evo.abrir(INSTANCIA);
  evo.ctl.falhasDeEnvio = 0;
  await app.db.run("UPDATE wa_connections SET provider = 'evolution_managed', managed_state = 'open' WHERE clinic_id = ?", [CLI]);
  const c = await app.db.one("SELECT id FROM wa_contacts WHERE clinic_id = ? AND phone = '5511988887777'", [CLI]);
  return c.id;
}
const enviar = async (contato, texto) => {
  const r = await api(`/conversations/${contato}/messages`, "POST", { text: texto });
  assert.equal(r.status, 201, await r.clone().text());
  return (await r.json()).message;
};

test("M5-T4: 10 envios seguidos respeitam o intervalo (1 por vez por instância, na ordem)", async () => {
  const contato = await conversaAberta();
  const antes = evo.enviados.length;
  const ids = [];
  for (let i = 1; i <= 10; i++) {
    const m = await enviar(contato, `Mensagem ${i}`);
    assert.equal(m.status, "queued", "a mensagem entra na conversa como enviando");
    ids.push(m.id);
  }
  await drenarEnvio();
  const feitos = evo.enviados.slice(antes);
  assert.deepEqual(feitos.map((e) => e.text), ids.map((_, i) => `Mensagem ${i + 1}`));
  assert.ok(feitos.every((e) => e.instancia === INSTANCIA && e.number === "5511988887777"));
  const gaps = feitos.slice(1).map((e, i) => e.t - feitos[i].t);
  // Intervalo do teste: 250 ms (PULSO_WA_SEND_INTERVAL_MS); folga de 25 ms para o relógio/HTTP.
  assert.ok(gaps.every((g) => g >= 225), `intervalos: ${gaps.join(", ")}`);
  const linhas = await app.db.all(`SELECT status, wa_id FROM wa_messages WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
  assert.ok(linhas.every((l) => l.status === "sent" && /^3EB0FALSO/.test(l.wa_id)));
});

test("M5-T4: falha da Evolution volta para a fila e a próxima tentativa envia", async () => {
  const contato = await conversaAberta();
  evo.ctl.falhasDeEnvio = 1;
  const m = await enviar(contato, "Tenta de novo");
  await drenarEnvio();
  const linha = await app.db.one("SELECT status, error FROM wa_messages WHERE id = ?", [m.id]);
  assert.equal(linha.status, "sent");
  const job = await app.db.one("SELECT retry_count FROM pgboss.job WHERE name = 'wa.send' AND singleton_key = ?", [`wa-send:${m.id}`]);
  assert.equal(Number(job.retry_count), 1);
  assert.equal(evo.enviados.filter((e) => e.text === "Tenta de novo").length, 1);
});

test("M5-T4: 3 tentativas; a última falha marca a mensagem como não enviada, com o motivo", async () => {
  const { QUEUE_OPTIONS } = await import("../server/jobs/boss.mjs");
  const { WA_SEND_TENTATIVAS, createWaSendHandler } = await import("../server/jobs/handlers/wa-send.mjs");
  assert.equal(QUEUE_OPTIONS[QUEUES.WA_SEND].retryLimit + 1, WA_SEND_TENTATIVAS);
  assert.equal(WA_SEND_TENTATIVAS, 3);
  const contato = await conversaAberta();
  // A mensagem fica na fila sem worker: processa à mão as 3 tentativas do job.
  const msg = await app.db.one(
    "INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, created_at) VALUES (?, ?, ?, 'out', '', 'Três vezes', '{}', 'queued', ?) RETURNING id",
    [`wam_t4_${Date.now()}`, CLI, contato, new Date().toISOString()],
  );
  const handler = createWaSendHandler({ wa: app.wa });
  evo.ctl.falhasDeEnvio = 3;
  await assert.rejects(handler({ clinicId: CLI, messageId: msg.id }, { retryCount: 0 }));
  await assert.rejects(handler({ clinicId: CLI, messageId: msg.id }, { retryCount: 1 }));
  assert.equal((await app.db.one("SELECT status FROM wa_messages WHERE id = ?", [msg.id])).status, "queued");
  const r = await handler({ clinicId: CLI, messageId: msg.id }, { retryCount: 2 });
  assert.equal(r.falhou, true);
  const linha = await app.db.one("SELECT status, error FROM wa_messages WHERE id = ?", [msg.id]);
  assert.equal(linha.status, "failed");
  assert.match(linha.error, /Não foi possível enviar/);
  // Job repetido (reentrega) não reenvia mensagem que já saiu da fila.
  assert.deepEqual(await handler({ clinicId: CLI, messageId: msg.id }, { retryCount: 0 }), { ignorada: true });
  assert.equal(evo.ctl.falhasDeEnvio, 0);
});

// ---------------------------------------------------------------- revisão do M5a
const ecoDe = (texto, id) => {
  const f = fixture("messages-upsert-from-me");
  f.data.key.id = id;
  f.data.message.conversation = texto;
  return f;
};

test("revisão do M5a, I-2: eco fromMe de envio do Pulso chegando antes do wa_id não duplica nem tira a IA da conversa", async () => {
  const contato = await conversaAberta();
  const humano = [];
  app.wa.setHooks({ onHumanReply: (p) => humano.push(p) });
  // Envio do Pulso ainda sem wa_id (a resposta da Evolution não voltou; ou a última tentativa falhou).
  for (const [status, texto] of [["queued", "Eco enquanto envia"], ["failed", "Eco depois da falha"], ["uncertain", "Eco depois do timeout"]]) {
    const m = await app.db.one(
      "INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, created_at) VALUES (?, ?, ?, 'out', 'IA', ?, '{}', ?, ?) RETURNING id",
      [`wam_eco_${status}_${Date.now()}`, CLI, contato, texto, status, new Date().toISOString()],
    );
    const waId = `3EB0ECO${status.toUpperCase()}`;
    assert.equal((await postarFixture(ecoDe(texto, waId))).status, 200);
    await drenar();
    const linhas = await app.db.all("SELECT id, status, wa_id, author FROM wa_messages WHERE contact_id = ? AND body = ?", [contato, texto]);
    assert.equal(linhas.length, 1, `${status}: sem duplicar`);
    assert.deepEqual({ ...linhas[0] }, { id: m.id, status: "sent", wa_id: waId, author: "IA" });
  }
  assert.equal(humano.length, 0, "o eco não é resposta humana");
  // O mesmo texto mandado de verdade pelo celular (sem saída pendente igual) entra e é humano.
  assert.equal((await postarFixture(ecoDe("Eco enquanto envia", "3EB0CELULAR01"))).status, 200);
  await drenar();
  const celular = await app.db.one("SELECT author FROM wa_messages WHERE wa_id = '3EB0CELULAR01'");
  assert.equal(celular.author, "Celular");
  assert.equal(humano.length, 1);
});

const msgNaFila = (contato, texto) =>
  app.db.one(
    "INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, created_at) VALUES (?, ?, ?, 'out', 'Equipe', ?, '{}', 'queued', ?) RETURNING id",
    [`wam_i3_${crypto.randomBytes(4).toString("hex")}`, CLI, contato, texto, new Date().toISOString()],
  );

test("revisão do M5a, I-3: prazo estourado não retenta; a mensagem fica incerta e o eco a confirma", async () => {
  const contato = await conversaAberta();
  const lento = createWhatsAppService(app.db, {
    log: { error: () => {} },
    storage: app.storage,
    evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey, sendTimeoutMs: 150 }),
    env: {},
    intervaloEnvioMs: 0,
  });
  const m = await msgNaFila(contato, "Talvez tenha ido");
  evo.ctl.atrasoEnvioMs = 600;
  try {
    // Primeira tentativa (não é a última): mesmo assim não lança (lançar = a fila reenviaria).
    const r = await lento.processarEnvio(CLI, m.id, { ultima: false });
    assert.equal(r.incerta, true);
  } finally {
    evo.ctl.atrasoEnvioMs = 0;
  }
  let linha = await app.db.one("SELECT status, error FROM wa_messages WHERE id = ?", [m.id]);
  assert.equal(linha.status, "uncertain");
  assert.match(linha.error, /Confira no celular/);
  // A Evolution enviou depois do prazo: o eco fromMe grava o wa_id e confirma.
  await new Promise((ok) => setTimeout(ok, 700));
  const saiu = evo.enviados.filter((e) => e.text === "Talvez tenha ido");
  assert.equal(saiu.length, 1, "enviada uma vez só");
  await postarFixture(ecoDe("Talvez tenha ido", "3EB0TALVEZ0001"));
  await drenar();
  linha = await app.db.one("SELECT status, wa_id, error FROM wa_messages WHERE id = ?", [m.id]);
  assert.deepEqual({ ...linha }, { status: "sent", wa_id: "3EB0TALVEZ0001", error: null });
});

test("revisão do M5a, I-3: instância fora do ar falha na hora, sem chamar a Evolution", async () => {
  const contato = await conversaAberta();
  await app.db.run("UPDATE wa_connections SET managed_state = 'close' WHERE clinic_id = ?", [CLI]);
  const antes = evo.chamadas.length;
  const m = await msgNaFila(contato, "Sem conexão");
  const r = await app.wa.processarEnvio(CLI, m.id, { ultima: false });
  assert.equal(r.falhou, true);
  const linha = await app.db.one("SELECT status, error FROM wa_messages WHERE id = ?", [m.id]);
  assert.equal(linha.status, "failed");
  assert.match(linha.error, /WhatsApp desconectado/);
  assert.equal(evo.chamadas.slice(antes).filter((c) => c.path.startsWith("/message/")).length, 0);
});

test("revisão do M5a, I-4: dois connects juntos: um passa, o outro recebe 409; o hash gravado é o do webhook na Evolution", async () => {
  await app.db.run("UPDATE wa_connections SET managed_connect_until = NULL WHERE clinic_id = ?", [CLI]);
  evo.ctl.atrasoConnectMs = 300;
  let r;
  try {
    r = await Promise.all([api("/connect", "POST", {}), api("/connect", "POST", {})]);
  } finally {
    evo.ctl.atrasoConnectMs = 0;
  }
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 409]);
  const perdeu = await r.find((x) => x.status === 409).json();
  assert.equal(perdeu.code, "WA_CONNECT_IN_PROGRESS");
  const c = await conexao();
  assert.equal(c.managed_token_hash, sha(tokenDoWebhook()), "hash e webhook do mesmo connect");
  assert.equal(c.managed_connect_until, null, "a concessão sai no fim");
  // Concessão vencida (processo caiu no meio) não trava a clínica.
  await app.db.run("UPDATE wa_connections SET managed_connect_until = ? WHERE clinic_id = ?", [Date.now() - 1000, CLI]);
  assert.equal((await api("/connect", "POST", {})).status, 200);
});

test("revisão do M5a, menor 4: endereço do webhook só da env em produção (nunca o Host do pedido)", () => {
  const req = { protocol: "https", get: (h) => (h === "host" ? "atacante.example" : undefined) };
  assert.throws(() => webhookBase(req, { NODE_ENV: "production" }), (e) => e.status === 503 && e.code === "WA_WEBHOOK_BASE_MISSING");
  assert.equal(webhookBase(req, { NODE_ENV: "production", PULSO_PUBLIC_URL: "https://app.pulso.example" }), "https://app.pulso.example");
  assert.equal(webhookBase(req, { NODE_ENV: "production", PULSO_PUBLIC_URL: "https://app.pulso.example", PULSO_EVOLUTION_WEBHOOK_BASE: "http://pulso-api:4320" }), "http://pulso-api:4320");
});

test("revisão do M5a, menor 7: Radar pelo gerenciado só conta o contato quando a fila confirma o envio", async () => {
  await conversaAberta();
  const now = new Date().toISOString();
  await app.db.run("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES ('pat_radar_m7', ?, 'Paciente Radar', '11977771234', ?, ?)", [CLI, now, now]);
  const r = await api("/recovery-send", "POST", { patientId: "pat_radar_m7", queueType: "overdue_return", text: "Oi, vamos remarcar?", potentialCents: 15000 });
  assert.equal(r.status, 202, await r.clone().text());
  const corpo = await r.json();
  assert.equal(corpo.queued, true);
  assert.equal(corpo.action, null);
  const contar = async () => Number((await app.db.one("SELECT COUNT(*) AS n FROM recovery_actions WHERE patient_id = 'pat_radar_m7'")).n);
  assert.equal(await contar(), 0, "queued não é contato");
  await drenarEnvio();
  assert.equal(await contar(), 1, "a fila confirmou: contato registrado");
  const acao = await app.db.one("SELECT status, queue_type, potential_cents FROM recovery_actions WHERE patient_id = 'pat_radar_m7'");
  assert.deepEqual({ ...acao, potential_cents: Number(acao.potential_cents) }, { status: "contacted", queue_type: "overdue_return", potential_cents: 15000 });
});

test("revisão do M5a, menor 8: reentrega de mídia já gravada não sobe de novo para o storage", async () => {
  const puts = [];
  const espiao = { ...app.storage, put: async (k, b, o) => { puts.push(k); return app.storage.put(k, b, o); } };
  const svc = createWhatsAppService(app.db, { log: { error: () => {} }, storage: espiao, evolution: null, env: {} });
  const m = { phone: "5511988887777", name: "Maria", waId: "3EB0A1B2C3D4E5F60003", jid: "5511988887777@s.whatsapp.net", ts: null, text: "", midia: { kind: "image", mimetype: "image/jpeg", base64: Buffer.from("jpg").toString("base64") } };
  assert.ok(await app.db.one("SELECT 1 AS x FROM wa_messages WHERE clinic_id = ? AND wa_id = ?", [CLI, m.waId]), "a imagem da M5-T3 já está gravada");
  await svc.prepararMidiaEvolution(CLI, m);
  assert.deepEqual(puts, []);
  await svc.prepararMidiaEvolution(CLI, { ...m, waId: "3EB0NOVAIMG0001" });
  assert.deepEqual(puts, [`clinics/${CLI}/whatsapp/wa_3EB0NOVAIMG0001.jpg`]);
});

test("revisão da M5b, M-3: a janela do eco conta da tentativa de envio, não da criação", async () => {
  const contato = await conversaAberta();
  const velha = new Date(Date.now() - 30 * 60_000).toISOString();
  // Ficou 30 min na fila e saiu agora (o envio estourou o prazo).
  await app.db.run(
    "INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, created_at, send_attempt_at) VALUES ('wam_m3_fila', ?, ?, 'out', 'Equipe', 'Saiu tarde', '{}', 'uncertain', ?, ?)",
    [CLI, contato, velha, new Date().toISOString()],
  );
  // Sem tentativa registrada e criada há 30 min: fora da janela.
  await app.db.run(
    "INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, created_at) VALUES ('wam_m3_velha', ?, ?, 'out', 'Equipe', 'Muito antiga', '{}', 'failed', ?)",
    [CLI, contato, velha],
  );
  await postarFixture(ecoDe("Saiu tarde", "3EB0M3TARDE01"));
  await postarFixture(ecoDe("Muito antiga", "3EB0M3VELHA01"));
  await drenar();
  assert.equal((await app.db.one("SELECT wa_id FROM wa_messages WHERE id = 'wam_m3_fila'")).wa_id, "3EB0M3TARDE01");
  assert.equal((await app.db.one("SELECT wa_id FROM wa_messages WHERE id = 'wam_m3_velha'")).wa_id, null);
  assert.equal((await app.db.one("SELECT author FROM wa_messages WHERE wa_id = '3EB0M3VELHA01'")).author, "Celular");
  // O worker grava a tentativa antes de chamar a Evolution.
  const m = await msgNaFila(contato, "Com tentativa");
  await app.wa.processarEnvio(CLI, m.id);
  assert.ok((await app.db.one("SELECT send_attempt_at FROM wa_messages WHERE id = ?", [m.id])).send_attempt_at);
});

test("revisão da M5b, M-1: o eco casa a saída mais provável (incerta antes de não enviada) e nunca a que falhou desconectada", async () => {
  const contato = await conversaAberta();
  const t = (min) => new Date(Date.now() - min * 60_000).toISOString();
  const ins = (id, status, error, quando) =>
    app.db.run("INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, error, created_at) VALUES (?, ?, ?, 'out', 'Equipe', 'Mesmo texto M1', '{}', ?, ?, ?)", [
      id, CLI, contato, status, error, quando,
    ]);
  await ins("wam_m1_desc", "failed", "Não enviada: WhatsApp desconectado. Leia o QR em Conexões.", t(3));
  await ins("wam_m1_falha", "failed", "Não foi possível enviar.", t(2));
  await ins("wam_m1_incerta", "uncertain", "Pode ter sido enviada.", t(1));
  await postarFixture(ecoDe("Mesmo texto M1", "3EB0M1ECO0001"));
  await drenar();
  const st = Object.fromEntries((await app.db.all("SELECT id, wa_id FROM wa_messages WHERE id LIKE 'wam_m1_%'")).map((x) => [x.id, x.wa_id]));
  assert.deepEqual(st, { wam_m1_desc: null, wam_m1_falha: null, wam_m1_incerta: "3EB0M1ECO0001" });
  // Segundo eco do mesmo texto: sobra a que falhou (chegou à Evolution); a desconectada nunca.
  await postarFixture(ecoDe("Mesmo texto M1", "3EB0M1ECO0002"));
  await postarFixture(ecoDe("Mesmo texto M1", "3EB0M1ECO0003"));
  await drenar();
  assert.equal((await app.db.one("SELECT wa_id FROM wa_messages WHERE id = 'wam_m1_falha'")).wa_id, "3EB0M1ECO0002");
  assert.equal((await app.db.one("SELECT wa_id FROM wa_messages WHERE id = 'wam_m1_desc'")).wa_id, null);
  assert.equal((await app.db.one("SELECT author FROM wa_messages WHERE wa_id = '3EB0M1ECO0003'")).author, "Celular");
});

test("revisão da M5b, M-2: eco que confirma antes da resposta do sendText dispara o onEnviada uma vez só", async () => {
  const contato = await conversaAberta();
  const enviadas = [];
  app.wa.setHooks({ onEnviada: (p) => enviadas.push(p.messageId) });
  const m = await msgNaFila(contato, "Eco antes da resposta");
  evo.ctl.atrasoEnvioMs = 800;
  let envio;
  try {
    envio = app.wa.processarEnvio(CLI, m.id);
    // A Evolution já mandou (o eco chega) mas ainda não respondeu ao sendText.
    for (let i = 0; i < 50 && !(await app.db.one("SELECT send_attempt_at FROM wa_messages WHERE id = ?", [m.id])).send_attempt_at; i++) await new Promise((ok) => setTimeout(ok, 20));
    await postarFixture(ecoDe("Eco antes da resposta", "3EB0M2ECO0001"));
    await drenar();
    assert.deepEqual(enviadas.filter((id) => id === m.id), [m.id], "o eco confirmou e disparou");
    await envio;
  } finally {
    evo.ctl.atrasoEnvioMs = 0;
  }
  assert.deepEqual(enviadas.filter((id) => id === m.id), [m.id], "a resposta do sendText não dispara de novo");
  const linha = await app.db.one("SELECT status, wa_id FROM wa_messages WHERE id = ?", [m.id]);
  assert.deepEqual({ ...linha }, { status: "sent", wa_id: "3EB0M2ECO0001" });
  // Incerta confirmada pelo eco também dispara.
  const inc = await app.db.one(
    "INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, created_at) VALUES ('wam_m2_inc', ?, ?, 'out', 'Equipe', 'Incerta M2', '{}', 'uncertain', ?) RETURNING id",
    [CLI, contato, new Date().toISOString()],
  );
  await postarFixture(ecoDe("Incerta M2", "3EB0M2ECO0002"));
  await drenar();
  assert.ok(enviadas.includes(inc.id));
});

test("revisão da M5b, M-4: instância reconectando volta para a fila; só fechada falha na hora", async () => {
  const contato = await conversaAberta();
  await app.db.run("UPDATE wa_connections SET managed_state = 'connecting' WHERE clinic_id = ?", [CLI]);
  const antes = evo.chamadas.length;
  const m = await msgNaFila(contato, "Durante a reconexão");
  await assert.rejects(app.wa.processarEnvio(CLI, m.id, { ultima: false }), (e) => e.code === "WA_MANAGED_CONNECTING");
  assert.equal((await app.db.one("SELECT status FROM wa_messages WHERE id = ?", [m.id])).status, "queued");
  // A instância voltou: a próxima tentativa envia.
  await app.db.run("UPDATE wa_connections SET managed_state = 'open' WHERE clinic_id = ?", [CLI]);
  assert.equal((await app.wa.processarEnvio(CLI, m.id, { ultima: false })).enviada, true);
  // Reconectando até a última tentativa: aí sim "não enviada".
  await app.db.run("UPDATE wa_connections SET managed_state = 'connecting' WHERE clinic_id = ?", [CLI]);
  const m2 = await msgNaFila(contato, "Não voltou");
  assert.equal((await app.wa.processarEnvio(CLI, m2.id, { ultima: true })).falhou, true);
  assert.equal(evo.chamadas.slice(antes).filter((c) => c.path.startsWith("/message/") && c.body?.text === "Não voltou").length, 0);
  await app.db.run("UPDATE wa_connections SET managed_state = 'open' WHERE clinic_id = ?", [CLI]);
});
