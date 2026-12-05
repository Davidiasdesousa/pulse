import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { openDatabase } from "../server/db.mjs";
import { wrapSqlite } from "../server/data/db.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-admin-race-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let server;
let db;
let base;
let headers;
let prof;

before(async () => {
  // Latencia entre leitura e escrita: sem a rechecagem dentro de db.tx, todas as escritas passariam.
  const lento = comLatencia(wrapSqlite(openDatabase(path.join(tmpDir, "admin.sqlite"))));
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
  const login = await fetch(`${base}/api/auth/demo-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(login.status, 200);
  headers = { "Content-Type": "application/json", Cookie: login.headers.get("set-cookie").split(";")[0] };
  const ctx = await (await fetch(`${base}/api/admin/context`, { headers })).json();
  prof = ctx.professionals[0];
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const contar = (lista, s) => lista.filter((x) => x === s).length;

test("admin: cadastros simultâneos do mesmo telefone criam um só paciente (1 x 201, resto 409)", async () => {
  const respostas = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      fetch(`${base}/api/admin/patients`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: `Corrida ${i}`, phone: "11966665555" }),
      }),
    ),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 201), 1, `status: ${status}`);
  assert.equal(contar(status, 409), 7, `status: ${status}`);
  const row = await db.one("SELECT COUNT(*) AS n FROM patients WHERE name LIKE 'Corrida %'");
  assert.equal(row.n, 1);
});

test("admin: agendamentos simultâneos no mesmo horário (1 x 201, resto 409 SLOT_CONFLICT)", async () => {
  const startsAt = "2031-03-10T10:00:00-03:00";
  const respostas = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      fetch(`${base}/api/admin/appointments`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          professionalId: prof.id,
          startsAt,
          durationMin: 30,
          patientName: `Agenda ${i}`,
          patientPhone: `1195${String(1000000 + i).slice(-7)}`,
        }),
      }),
    ),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 201), 1, `status: ${status}`);
  assert.equal(contar(status, 409), 7, `status: ${status}`);
  const row = await db.one(
    "SELECT COUNT(*) AS n FROM appointments WHERE professional_id = ? AND starts_at = ? AND status NOT IN ('cancelled','no_show')",
    [prof.id, "2031-03-10T10:00:00-03:00"],
  );
  assert.equal(row.n, 1);
});
