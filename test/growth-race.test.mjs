import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { hashSecret } from "../server/db.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";
import { CORRIDA_PG, apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";
import { definirDonoDaConta, inserirClinica } from "./helpers/contas.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-growth-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let server;
let db;
let base;
let clinicId;
const rawKey = "pls_live_growthcorridatestekey001";

before(async () => {
  // Latencia entre leitura e escrita: sem o db.tx, as requisicoes se intercalam.
  const lento = comLatencia(await dbDeTeste(path.join(tmpDir, "growth.sqlite")));
  const created = await createApp({
    db: lento,
    autoSeed: true,
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  db = created.db;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const clinic = await db.one("SELECT id FROM clinics ORDER BY is_demo DESC, created_at ASC LIMIT 1");
  clinicId = clinic.id;
  await db.run(
    "INSERT INTO api_keys (id, clinic_id, name, key_prefix, key_hash, scopes_json, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
    ["key_growth", clinicId, "growth", rawKey.slice(0, 15), hashSecret(rawKey), JSON.stringify(["read", "write"]), new Date().toISOString()],
  );
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("API v1: 10 POST /patients simultâneos com o mesmo telefone criam um só paciente", CORRIDA_PG, async () => {
  const respostas = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      fetch(`${base}/api/v1/patients`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${rawKey}` },
        body: JSON.stringify({ name: `Paciente Growth ${i}`, phone: "11955554444" }),
      }),
    ),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(status.filter((s) => s === 201).length, 1, `status: ${status}`);
  assert.equal(status.filter((s) => s === 200).length, 9, `status: ${status}`);
  const row = await db.one("SELECT COUNT(*) AS n FROM patients WHERE clinic_id = ? AND phone = ?", [clinicId, "5511955554444"]);
  assert.equal(row.n, 1);
});

test("criação e clonagem simultâneas de clínica com o mesmo nome: todas 201, slugs distintos, todas com membro", CORRIDA_PG, async () => {
  // Sessao do dono via /api/auth/setup e uma clinica de origem com profissionais e servicos.
  process.env.PULSO_SETUP_TOKEN = "token-de-teste";
  await db.script("DELETE FROM api_keys; DELETE FROM clinic_members; DELETE FROM users;");
  const res = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setupToken: "token-de-teste", name: "Dono", email: "d@t.com", password: "senha-bem-forte-123" }),
  });
  assert.equal(res.status, 201);
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const { user } = await res.json();
  const now = new Date().toISOString();
  await inserirClinica(db, { id: "cli_a", slug: "cli-a", name: "A", now });
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, 'cli_a', 'owner', ?)", [user.id, now]);
  await definirDonoDaConta(db, "cli_a", user.id);
  for (let i = 0; i < 3; i++) {
    await db.run("INSERT INTO professionals (id, clinic_id, name, role, active, created_at) VALUES (?, 'cli_a', ?, 'med', 1, ?)", [`p${i}`, `P${i}`, now]);
    await db.run("INSERT INTO services (id, clinic_id, name, active, sort_order, created_at, price_cents) VALUES (?, 'cli_a', ?, 1, ?, ?, 10000)", [`s${i}`, `S${i}`, i, now]);
  }
  const corrida = async (url, n, extra = {}) => {
    const rs = await Promise.all(Array.from({ length: n }, () => fetch(`${base}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, "X-Clinic-Id": "cli_a" },
      body: JSON.stringify({ name: "Clinica Igual", ...extra }),
    })));
    return rs.map((r) => r.status);
  };
  const a = await corrida("/api/admin/agency/clinics", 8);
  const b = await corrida("/api/admin/agency/clinics/clone", 5, { sourceClinicId: "cli_a" });
  assert.ok(a.every((s) => s === 201), `criacao: ${a}`);
  assert.ok(b.every((s) => s === 201), `clonagem: ${b}`);
  const rows = await db.all("SELECT slug FROM clinics WHERE name = 'Clinica Igual'");
  assert.equal(rows.length, 13);
  assert.equal(new Set(rows.map((r) => r.slug)).size, 13);
  const orfas = await db.one("SELECT COUNT(*) AS n FROM clinics c WHERE NOT EXISTS (SELECT 1 FROM clinic_members m WHERE m.clinic_id = c.id)");
  assert.equal(orfas.n, 0);
});
