import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { hashSecret, openDatabase } from "../server/db.mjs";
import { wrapSqlite } from "../server/data/db.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-growth-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let server;
let db;
let base;
let clinicId;
const rawKey = "pls_live_growthcorridatestekey001";

before(async () => {
  // Latencia entre leitura e escrita: sem o db.tx, as requisicoes se intercalam.
  const lento = comLatencia(wrapSqlite(openDatabase(path.join(tmpDir, "growth.sqlite"))));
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
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("API v1: 10 POST /patients simultâneos com o mesmo telefone criam um só paciente", async () => {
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
