import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { openDatabase } from "../server/db.mjs";
import { wrapSqlite } from "../server/data/db.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-auth-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";

const abertos = [];

after(async () => {
  for (const { server, db } of abertos) {
    if (server) await new Promise((r) => server.close(r));
    try { await db.close(); } catch {}
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Adiciona latencia depois de cada leitura (inclusive nos handles de tx), para forcar a
// intercalacao de requisicoes que o node:sqlite sincrono esconderia.
function comLatencia(h) {
  return {
    ...h,
    one: async (s, p) => { const r = await h.one(s, p); await new Promise((ok) => setTimeout(ok, 20)); return r; },
    all: async (s, p) => { const r = await h.all(s, p); await new Promise((ok) => setTimeout(ok, 20)); return r; },
    tx: (fn) => h.tx((t) => fn(comLatencia(t))),
  };
}

async function subir(name, { lento = false } = {}) {
  const file = path.join(tmpDir, `${name}.sqlite`);
  const { app, db } = await createApp({
    ...(lento ? { db: comLatencia(wrapSqlite(openDatabase(file))) } : { dbPath: file }),
    autoSeed: false,
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  abertos.push({ server, db });
  return { db, base: `http://127.0.0.1:${server.address().port}` };
}

function setup(base, email = "dono@teste.com") {
  return fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      setupToken: "token-de-teste",
      name: "Dono Teste",
      email,
      password: "senha-bem-forte-123",
    }),
  });
}

test("membro de A não acessa B", async () => {
  const { db, base } = await subir("acesso");
  const res = await setup(base);
  assert.equal(res.status, 201);
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const { user } = await res.json();

  const now = new Date().toISOString();
  for (const id of ["cli_a", "cli_b"]) {
    await db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES (?, ?, ?, 'geral', ?, ?)", [id, id, id, now, now]);
  }
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, 'cli_a', 'owner', ?)", [user.id, now]);

  const ok = await fetch(`${base}/api/admin/context`, { headers: { Cookie: cookie, "X-Clinic-Id": "cli_a" } });
  assert.equal(ok.status, 200);
  const negado = await fetch(`${base}/api/admin/context`, { headers: { Cookie: cookie, "X-Clinic-Id": "cli_b" } });
  assert.equal(negado.status, 403);
});

async function corridaDeSetup(name, opcoes) {
  const { db, base } = await subir(name, opcoes);
  const respostas = await Promise.all(
    Array.from({ length: 10 }, (_, i) => setup(base, `dono${i}@teste.com`)),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(status.filter((s) => s === 201).length, 1, `status: ${status}`);
  assert.equal(status.filter((s) => s === 409).length, 9, `status: ${status}`);
  const row = await db.one("SELECT COUNT(*) AS n FROM users");
  assert.equal(row.n, 1);
}

test("setup simultâneo cria um só dono (HTTP simples, fumaça)", () => corridaDeSetup("setup"));

// Com latencia entre leitura e escrita, sem db.tx + recontagem haveria 10 donos.
test("setup simultâneo cria um só dono (com latência)", () => corridaDeSetup("setup-lento", { lento: true }));

test("dono apaga a própria clínica", async () => {
  const { db, base } = await subir("apagar");
  const res = await setup(base);
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const { user } = await res.json();
  const now = new Date().toISOString();
  for (const id of ["cli_a", "cli_b"]) {
    await db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES (?, ?, ?, 'geral', ?, ?)", [id, id, id, now, now]);
    await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)", [user.id, id, now]);
  }
  const del = await fetch(`${base}/api/admin/agency/clinics/cli_b`, { method: "DELETE", headers: { Cookie: cookie } });
  assert.equal(del.status, 200);
  assert.equal(await db.one("SELECT id FROM clinics WHERE id = 'cli_b'"), undefined);
});
