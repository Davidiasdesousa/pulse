// M4-T3: fotos do site pelo storage (`clinics/<clínica>/site/`), leitura pública em /midia só
// desse prefixo, com Cache-Control público de 1 dia; troca e remoção apagam o objeto antigo.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { createLocalStorage } from "../server/storage/index.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";
import { inserirClinica } from "./helpers/contas.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-midia-st-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";

const midiaDir = path.join(tmpDir, "midia-antiga");
const real = createLocalStorage({ dir: path.join(tmpDir, "storage") });
let falhar = false;
const storage = {
  driver: "local",
  put: async (k, b, o) => {
    if (falhar) throw new Error("storage fora do ar (teste)");
    return real.put(k, b, o);
  },
  getStream: (k) => real.getStream(k),
  del: (k) => real.del(k),
  exists: (k) => real.exists(k),
};

let server;
let db;
let base;
let cookie;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const file = { name: "logo.png", mime: "image/png", dataBase64: PNG };
const chave = (url) => `clinics/cli_a/site/${url.split("/").pop()}`;

before(async () => {
  const created = await createApp({
    db: await dbDeTeste(path.join(tmpDir, "midia.sqlite")),
    autoSeed: false, silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "exames"), midiaDir, storage,
  });
  db = created.db;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setupToken: "token-de-teste", name: "Dono", email: "dono@teste.com", password: "senha-bem-forte-123" }),
  });
  assert.equal(res.status, 201);
  cookie = res.headers.get("set-cookie").split(";")[0];
  const { user } = await res.json();
  const now = new Date().toISOString();
  await inserirClinica(db, { id: "cli_a", name: "Clinica A", now });
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, 'cli_a', 'owner', ?)", [user.id, now]);
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const api = (metodo, corpo, rota = "") =>
  fetch(`${base}/api/admin/midia${rota}`, {
    method: metodo,
    headers: { "Content-Type": "application/json", Cookie: cookie, "X-Clinic-Id": "cli_a" },
    ...(corpo ? { body: JSON.stringify(corpo) } : {}),
  });

test("logo vai para clinics/<clínica>/site/ e /midia entrega com cache público de 1 dia", async () => {
  const r = await api("POST", { alvo: "logo", file });
  assert.equal(r.status, 201);
  const { url } = await r.json();
  assert.match(url, /^\/midia\/cli_a\/img_[\w-]+\.png$/);
  assert.equal(await storage.exists(chave(url)), true);
  assert.ok(!fs.existsSync(midiaDir), "nada gravado na pasta antiga");
  const foto = await fetch(`${base}${url}`);
  assert.equal(foto.status, 200);
  assert.equal(foto.headers.get("cache-control"), "public, max-age=86400");
  assert.equal(foto.headers.get("content-type"), "image/png");
  assert.equal(foto.headers.get("x-content-type-options"), "nosniff");
  assert.match(foto.headers.get("content-security-policy") || "", /sandbox/);
  assert.ok(Buffer.from(await foto.arrayBuffer()).equals(Buffer.from(PNG, "base64")));
  const head = await fetch(`${base}${url}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(Buffer.from(PNG, "base64").length));

  // Trocar o logo apaga o objeto antigo.
  const r2 = await api("POST", { alvo: "logo", file });
  const { url: nova } = await r2.json();
  assert.equal(await storage.exists(chave(url)), false);
  assert.equal((await fetch(`${base}${url}`)).status, 404);
  assert.equal((await fetch(`${base}${nova}`)).status, 200);
});

test("/midia só lê o prefixo site/: arquivo de paciente da mesma clínica não sai por ali", async () => {
  await real.put("clinics/cli_a/exames/img_segredo.png", Buffer.from(PNG, "base64"), { contentType: "image/png" });
  await real.put("clinics/cli_a/anexos/img_segredo.png", Buffer.from(PNG, "base64"), { contentType: "image/png" });
  assert.equal((await fetch(`${base}/midia/cli_a/img_segredo.png`)).status, 404);
  for (const ruim of ["/midia/cli_a/../exames/img_segredo.png", "/midia/cli_a%2Fexames/img_segredo.png", "/midia/cli_a/exames/img_segredo.png", "/midia/cli_a/img_x.html"]) {
    assert.equal((await fetch(`${base}${ruim}`)).status, 404, ruim);
  }
  assert.equal((await fetch(`${base}/midia/cli_a/img_x.png`, { method: "POST" })).status, 405);
});

test("galeria: tirar a foto apaga do storage; storage fora do ar não grava nada", async () => {
  const r = await api("POST", { alvo: "galeria", file });
  assert.equal(r.status, 201);
  const { url } = await r.json();
  assert.equal(await storage.exists(chave(url)), true);
  const del = await api("DELETE", { alvo: "galeria", url });
  assert.equal(del.status, 200);
  assert.equal(await storage.exists(chave(url)), false);

  falhar = true;
  try {
    const antes = (await db.one("SELECT gallery_json FROM clinics WHERE id = 'cli_a'")).gallery_json;
    const r2 = await api("POST", { alvo: "galeria", file });
    assert.equal(r2.status, 503);
    assert.equal((await db.one("SELECT gallery_json FROM clinics WHERE id = 'cli_a'")).gallery_json, antes);
    assert.equal((await api("POST", { file }, "/minha-foto")).status, 503);
  } finally {
    falhar = false;
  }
});

test("profissional inexistente: 404 sem subir nada; minha foto troca e apaga a anterior", async () => {
  const fotosAntes = fs.existsSync(path.join(tmpDir, "storage", "clinics", "cli_a", "site")) ? fs.readdirSync(path.join(tmpDir, "storage", "clinics", "cli_a", "site")).length : 0;
  assert.equal((await api("POST", { alvo: "profissional", professionalId: "nao-existe", file })).status, 404);
  assert.equal(fs.readdirSync(path.join(tmpDir, "storage", "clinics", "cli_a", "site")).length, fotosAntes);
  const a = await (await api("POST", { file }, "/minha-foto")).json();
  const b = await (await api("POST", { file }, "/minha-foto")).json();
  // Revisao M11 (filas, menor 8): a foto da pessoa fica em users/<id>/, fora do prefixo da clinica.
  const daPessoa = (url) => String(url).replace(/^\/midia\/usuarios\//, "users/");
  assert.match(a.avatarUrl, /^\/midia\/usuarios\/[\w-]+\/img_/);
  assert.equal(await storage.exists(daPessoa(a.avatarUrl)), false);
  assert.equal(await storage.exists(daPessoa(b.avatarUrl)), true);
});

test("foto gravada em disco antes do M4 continua sendo servida", async () => {
  fs.mkdirSync(path.join(midiaDir, "cli_a"), { recursive: true });
  fs.writeFileSync(path.join(midiaDir, "cli_a", "img_antiga.png"), Buffer.from(PNG, "base64"));
  const r = await fetch(`${base}/midia/cli_a/img_antiga.png`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
});
