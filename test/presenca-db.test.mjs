// M3-T6: "quem está vendo" a conversa mora na tabela conversation_viewers (spec D8), então
// aparece entre instâncias da API. Com PULSO_TEST_DATABASE_URL: dois apps no mesmo Postgres.
// Sem: dois apps no mesmo arquivo SQLite (M2-T7: remover ramo sqlite).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { addClinicMember } from "../server/auth.mjs";
import { hashPassword } from "../server/db.mjs";
import { VIEWER_TTL_MS } from "../server/atendimento.mjs";
import { PG_TEST_URL, criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-presenca-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let banco = null;
const apps = [];
const servers = [];
const bases = [];
let clinicId;
let contactId;
const cookies = {};
const ids = {};

async function subir(seed) {
  const a = await createApp({
    ...(banco ? { databaseUrl: banco.url, role: "api" } : { dbPath: path.join(tmpDir, "p.sqlite") }),
    autoSeed: seed, silent: true, whatsappDir: tmpDir, examesDir: path.join(tmpDir, "e"), midiaDir: path.join(tmpDir, "m"),
  });
  apps.push(a);
  const server = a.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  servers.push(server);
  bases.push(`http://127.0.0.1:${/** @type {any} */ (server.address()).port}`);
}

async function criarUsuario(db, nome, email) {
  const id = `usr_${nome.toLowerCase()}_${Math.random().toString(36).slice(2, 8)}`;
  await db.run("INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES (?, ?, ?, ?, 'owner', ?, 1, ?)", [
    id, nome, email, hashPassword("senha-presenca-123"), clinicId, new Date().toISOString(),
  ]);
  await addClinicMember(db, id, clinicId, "owner");
  return id;
}

async function entrar(base, email) {
  const r = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "senha-presenca-123" }) });
  assert.equal(r.status, 200);
  return /** @type {string} */ (r.headers.get("set-cookie")).split(";")[0];
}

before(async () => {
  banco = PG_TEST_URL ? await criarBancoDeTeste() : null;
  await subir(true);
  await subir(false);
  const db = apps[0].db;
  clinicId = (await db.one("SELECT id FROM clinics ORDER BY created_at LIMIT 1")).id;
  ids.bruno = await criarUsuario(db, "Bruno", "bruno@presenca.com");
  ids.dona = await criarUsuario(db, "Dona", "dona@presenca.com");
  const r = await apps[0].wa.handleInbound(clinicId, { phone: "5511944440001", name: "Paciente", text: "Oi", waId: "pres-1" }, { esperarGanchos: true });
  contactId = r.contactId;
  cookies.bruno = await entrar(bases[0], "bruno@presenca.com");
  cookies.dona = await entrar(bases[1], "dona@presenca.com");
});

after(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  for (const a of apps) {
    try { await a.db.close(); } catch {}
  }
  if (banco) await banco.apagar().catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const abrir = async (base, cookie) => {
  const r = await fetch(`${base}/api/admin/whatsapp/conversations/${contactId}/messages`, { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  return (await r.json()).viewers.map((v) => v.name);
};

test("quem está vendo: dois apps no mesmo banco", async () => {
  assert.deepEqual(await abrir(bases[0], cookies.bruno), [], "ninguém mais abriu");
  assert.deepEqual(await abrir(bases[1], cookies.dona), ["Bruno"], "a Dona (instância B) vê o Bruno (instância A)");
  assert.deepEqual(await abrir(bases[0], cookies.bruno), ["Dona"], "e o Bruno vê a Dona");
});

test("presença vence: some da tela depois de 15 s e a linha sai depois de 60 s", async () => {
  const db = apps[0].db;
  await abrir(bases[0], cookies.bruno);
  await db.run("UPDATE conversation_viewers SET seen_at = ? WHERE user_id = ?", [Date.now() - 20_000, ids.bruno]);
  assert.deepEqual(await abrir(bases[1], cookies.dona), [], "20 s sem abrir: não aparece");
  await db.run("UPDATE conversation_viewers SET seen_at = ? WHERE user_id = ?", [Date.now() - VIEWER_TTL_MS - 1000, ids.bruno]);
  await abrir(bases[1], cookies.dona);
  const linhas = await db.all("SELECT user_id FROM conversation_viewers WHERE contact_id = ?", [contactId]);
  assert.deepEqual(linhas.map((l) => l.user_id), [ids.dona], "a linha vencida do Bruno saiu no toque");
});
