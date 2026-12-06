// Revisao M11 (filas, menor 8): a foto da pessoa (`users.avatar_url`, global) ficava sob o prefixo
// da clinica ativa. Agora vai para `users/<userId>/` (URL `/midia/usuarios/<userId>/img_*`), a
// troca apaga a anterior em qualquer prefixo (se nada mais aponta para ela), o purge de uma clinica
// nao toca `users/` de quem continua em outra conta e apaga `users/<id>/` de quem sai junto.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { purgarConta } from "../server/lgpd/purge.mjs";
import { createLocalStorage } from "../server/storage/index.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

// Hosts por clinica (M8/M10-T1): o host de uma clinica so serve a foto de quem e da equipe dela.
process.env.PULSO_ROOT_DOMAIN = "localhost";
process.env.PULSO_PUBLIC_URL = "http://app.localhost:4320";
const APP = "app.localhost:4320";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const file = { name: "eu.png", mime: "image/png", dataBase64: PNG };
const DIA = 86_400_000;
const AGORA = new Date("2026-12-06T11:00:00.000Z");
const CANCELADA = new Date(AGORA.getTime() - 91 * DIA).toISOString();

let A;
let storage;
let ana; // membro de cli_fa (conta que sera apagada) e de cli_fb (outra conta)
let beto; // so de cli_fa
let cAna;
let cBeto;

before(async () => {
  A = await subirApp("minha-foto", { hostPadrao: APP });
  storage = createLocalStorage({ dir: path.join(A.tmpDir, "storage") });
  ana = await A.criarUsuario("ana@foto.test");
  beto = await A.criarUsuario("beto@foto.test");
  await A.criarClinicaComDono("cli_fa", ana, { accountId: "acc_fa" });
  await A.criarClinicaComDono("cli_fb", ana, { accountId: "acc_fb" });
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, 'cli_fa', 'atendente', ?)", [beto, new Date().toISOString()]);
  await A.db.run("UPDATE clinics SET slug = 'foto-a' WHERE id = 'cli_fa'");
  await A.db.run("UPDATE clinics SET slug = 'foto-b' WHERE id = 'cli_fb'");
  cAna = await A.login("ana@foto.test");
  cBeto = await A.login("beto@foto.test");
});
after(async () => {
  await A?.fechar();
});

const minhaFoto = (cookie, clinica) => A.http("POST", "/api/admin/midia/minha-foto", { cookie, body: { file }, headers: { "X-Clinic-Id": clinica } });
const chaveDe = (url) => String(url).replace(/^\/midia\/usuarios\//, "users/");

test("a foto da pessoa vai para users/<id>/, sai publica em /midia/usuarios e a troca em outra clinica apaga a anterior", async () => {
  const a = await minhaFoto(cAna, "cli_fa");
  assert.equal(a.status, 201, JSON.stringify(a.json));
  assert.match(a.json.avatarUrl, new RegExp(`^/midia/usuarios/${ana}/img_[\\w-]+\\.png$`));
  assert.equal(await storage.exists(chaveDe(a.json.avatarUrl)), true);
  assert.equal((await storage.list("clinics/cli_fa/")).length, 0, "nada no prefixo da clinica");
  const pub = await A.http("GET", a.json.avatarUrl);
  assert.equal(pub.status, 200);
  assert.equal(pub.headers.get("content-type"), "image/png");

  // Trocando com a outra clinica ativa, a anterior sai.
  const b = await minhaFoto(cAna, "cli_fb");
  assert.equal(b.status, 201);
  assert.equal(await storage.exists(chaveDe(a.json.avatarUrl)), false);
  assert.equal(await storage.exists(chaveDe(b.json.avatarUrl)), true);
  assert.equal((await A.db.one("SELECT avatar_url FROM users WHERE id = ?", [ana])).avatar_url, b.json.avatarUrl);
  // Caminho que nao e de foto: 404.
  assert.equal((await A.http("GET", `/midia/usuarios/${ana}/../x.png`)).status, 404);
});

test("foto antiga no prefixo de uma clinica (antes da revisao): sai na troca feita em outra clinica, a menos que alguem ainda aponte para ela", async () => {
  const legada = "/midia/cli_fa/img_legada.png";
  await storage.put("clinics/cli_fa/site/img_legada.png", Buffer.from(PNG, "base64"), { contentType: "image/png" });
  await A.db.run("UPDATE users SET avatar_url = ? WHERE id = ?", [legada, ana]);
  await minhaFoto(cAna, "cli_fb");
  assert.equal(await storage.exists("clinics/cli_fa/site/img_legada.png"), false);

  // Ainda e a foto do site de um profissional: fica.
  const usada = "/midia/cli_fa/img_usada.png";
  await storage.put("clinics/cli_fa/site/img_usada.png", Buffer.from(PNG, "base64"), { contentType: "image/png" });
  await A.db.run("UPDATE users SET avatar_url = ? WHERE id = ?", [usada, ana]);
  const agora = new Date().toISOString();
  await A.db.run("INSERT INTO professionals (id, clinic_id, name, role, avatar_url, created_at) VALUES ('prof_fa', 'cli_fa', 'Dra. Ana', 'Médica', ?, ?)", [usada, agora]);
  await minhaFoto(cAna, "cli_fb");
  assert.equal(await storage.exists("clinics/cli_fa/site/img_usada.png"), true);
});

test("no host de uma clinica a foto da pessoa so abre se ela e da equipe; no app abre sempre", async () => {
  const fotoBeto = (await minhaFoto(cBeto, "cli_fa")).json.avatarUrl;
  const fotoAna = (await A.db.one("SELECT avatar_url FROM users WHERE id = ?", [ana])).avatar_url;
  assert.equal((await A.http("GET", fotoBeto, { host: "foto-a.localhost:4320" })).status, 200);
  assert.equal((await A.http("GET", fotoBeto, { host: "foto-b.localhost:4320" })).status, 404, "beto nao e da equipe de B");
  assert.equal((await A.http("GET", fotoAna, { host: "foto-b.localhost:4320" })).status, 200);
  assert.equal((await A.http("GET", fotoBeto)).status, 200, "no app");
});

test("purge da conta: users/ de quem continua em outra conta fica; users/<id>/ de quem sai junto e apagado", async () => {
  const fotoBeto = (await minhaFoto(cBeto, "cli_fa")).json.avatarUrl;
  const fotoAna = (await A.db.one("SELECT avatar_url FROM users WHERE id = ?", [ana])).avatar_url;
  assert.ok(await storage.exists(chaveDe(fotoBeto)));
  // Conta de cli_fa cancelada, prazo vencido e exportacao pronta.
  await A.db.run(
    "INSERT INTO tenant_exports (id, account_id, clinic_id, status, origin, created_at) VALUES ('exp_cli_fa', 'acc_fa', 'cli_fa', 'ready', 'offboarding', ?)",
    [new Date(AGORA.getTime() - DIA).toISOString()],
  );
  await A.db.run("UPDATE accounts SET status = 'cancelled', cancelled_at = ? WHERE id = 'acc_fa'", [CANCELADA]);
  const r = await purgarConta(A.db, { storage, agora: AGORA, env: {}, log: {} }, { accountId: "acc_fa", dryRun: false, cancelledAt: CANCELADA });
  assert.equal(r.purgada, true, JSON.stringify(r));
  assert.equal(await A.db.one("SELECT id FROM users WHERE id = ?", [beto]), undefined, "beto so existia na conta apagada");
  assert.ok(await A.db.one("SELECT id FROM users WHERE id = ?", [ana]), "ana continua (cli_fb)");
  assert.deepEqual(await storage.list(`users/${beto}/`), []);
  assert.equal(await storage.exists(chaveDe(fotoAna)), true, "a foto de quem continua fica");
  assert.equal(r.apagado.objetosDeUsuarios, 1);
});
