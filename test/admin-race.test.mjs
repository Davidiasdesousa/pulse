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

test("admin: a corrida de horário não deixa pacientes órfãos (só o agendamento aceito cria paciente)", async () => {
  const row = await db.one("SELECT COUNT(*) AS n FROM patients WHERE name LIKE 'Agenda %'");
  assert.equal(row.n, 1);
});

test("admin: agendamentos simultâneos com o mesmo telefone novo criam um só paciente", async () => {
  const respostas = await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      fetch(`${base}/api/admin/appointments`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          professionalId: prof.id,
          startsAt: `2031-03-11T1${i}:00:00-03:00`,
          durationMin: 30,
          patientName: "Telefone Repetido",
          patientPhone: "11944443333",
        }),
      }),
    ),
  );
  assert.deepEqual(respostas.map((r) => r.status), [201, 201, 201, 201]);
  const row = await db.one("SELECT COUNT(*) AS n FROM patients WHERE name = 'Telefone Repetido'");
  assert.equal(row.n, 1);
});

test("admin: PATCH simultâneo de dois pacientes para o mesmo telefone: 1 aceito, 1 recusado (409)", async () => {
  const ids = [];
  for (const [i, phone] of ["11933330001", "11933330002"].entries()) {
    const r = await fetch(`${base}/api/admin/patients`, { method: "POST", headers, body: JSON.stringify({ name: `Troca ${i}`, phone }) });
    assert.equal(r.status, 201);
    ids.push((await r.json()).patient.id);
  }
  const respostas = await Promise.all(
    ids.map((id) => fetch(`${base}/api/admin/patients/${id}`, { method: "PATCH", headers, body: JSON.stringify({ phone: "11933339999" }) })),
  );
  const status = respostas.map((r) => r.status).sort();
  assert.deepEqual(status, [200, 409]);
  const row = await db.one("SELECT COUNT(*) AS n FROM patients WHERE phone LIKE '%11933339999'");
  assert.equal(row.n, 1);
});

test("admin: confirm-deposit simultâneo gera uma só transação de sinal", async () => {
  const r = await fetch(`${base}/api/admin/appointments`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      professionalId: prof.id,
      startsAt: "2031-03-12T09:00:00-03:00",
      durationMin: 30,
      patientName: "Sinal Corrida",
      patientPhone: "11922221111",
    }),
  });
  assert.equal(r.status, 201);
  const id = (await r.json()).appointment.id;
  const respostas = await Promise.all(
    Array.from({ length: 5 }, () =>
      fetch(`${base}/api/admin/appointments/${id}/confirm-deposit`, { method: "POST", headers, body: JSON.stringify({ amountCents: 5000 }) }),
    ),
  );
  assert.deepEqual(respostas.map((x) => x.status), [200, 200, 200, 200, 200]);
  const row = await db.one("SELECT COUNT(*) AS n FROM transactions WHERE appointment_id = ? AND category = 'sinal_pix'", [id]);
  assert.equal(row.n, 1);
});

test("admin: PATCH da ficha sem etapa não desfaz a etapa mudada em paralelo (POST /stage)", async () => {
  const r = await fetch(`${base}/api/admin/patients`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Etapa Corrida", phone: "11977123401" }),
  });
  assert.equal(r.status, 201, JSON.stringify(await r.clone().json()));
  const id = (await r.json()).patient.id;
  // O PATCH troca o telefone (leitura extra do choque) e le a ficha antes do POST gravar (janela estreita: 2 ms).
  const patch = fetch(`${base}/api/admin/patients/${id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ phone: "11977123402", notes: "so a ficha" }),
  });
  await new Promise((ok) => setTimeout(ok, 2));
  const stage = fetch(`${base}/api/admin/patients/${id}/stage`, {
    method: "POST",
    headers,
    body: JSON.stringify({ stage: "confirmado", note: "em paralelo" }),
  });
  const [rp, rs] = await Promise.all([patch, stage]);
  assert.equal(rp.status, 200);
  assert.equal(rs.status, 200);
  const row = await db.one("SELECT stage, stage_history_json, notes FROM patients WHERE id = ?", [id]);
  assert.equal(row.notes, "so a ficha");
  assert.equal(row.stage, "confirmado", "a etapa nova sobrevive ao PATCH");
  assert.match(row.stage_history_json, /em paralelo/);
});
