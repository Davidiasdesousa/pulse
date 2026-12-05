import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { openDatabase, makeId } from "../server/db.mjs";
import { wrapSqlite } from "../server/data/db.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-contratos-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";

let server;
let db;

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("ativações simultâneas do mesmo contrato geram as parcelas uma única vez", async () => {
  // Latência entre a leitura "já tem parcelas?" e a escrita: sem db.tx todas as ativações criariam parcelas.
  const lento = comLatencia(wrapSqlite(openDatabase(path.join(tmpDir, "contratos.sqlite"))));
  const created = await createApp({
    db: lento,
    autoSeed: false,
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  db = created.db;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setupToken: "token-de-teste", name: "Dono Teste", email: "dono@teste.com", password: "senha-bem-forte-123" }),
  });
  assert.equal(setup.status, 201);
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  const headers = { "Content-Type": "application/json", Cookie: cookie, "X-Clinic-Id": "cli_contratos" };

  const { user } = await setup.json();
  const now = new Date().toISOString();
  const clinic = { id: "cli_contratos" };
  await db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES (?, ?, ?, 'geral', ?, ?)", [clinic.id, "contratos", "Clinica Contratos", now, now]);
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)", [user.id, clinic.id, now]);
  const patientId = makeId("pat");
  await db.run("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES (?, ?, 'Paciente Contrato', '11999990000', ?, ?)", [patientId, clinic.id, now, now]);

  const criar = await fetch(`${base}/api/admin/contracts`, {
    method: "POST",
    headers,
    body: JSON.stringify({ kind: "paciente", title: "Pacote de testes", patientId, totalCents: 30000, installments: 3, method: "pix" }),
  });
  assert.equal(criar.status, 201, await criar.clone().text());
  const contractId = (await criar.json()).contract.id;

  const respostas = await Promise.all(
    Array.from({ length: 8 }, () =>
      fetch(`${base}/api/admin/contracts/${contractId}/status`, { method: "POST", headers, body: JSON.stringify({ status: "ativo" }) }),
    ),
  );
  const corpos = await Promise.all(respostas.map(async (r) => ({ status: r.status, body: await r.json() })));
  assert.ok(corpos.every((c) => c.status === 200), JSON.stringify(corpos.map((c) => c.status)));
  const criadas = corpos.reduce((n, c) => n + c.body.installmentsCreated, 0);
  assert.equal(criadas, 3);
  const row = await db.one("SELECT COUNT(*) AS n, SUM(amount_cents) AS total FROM transactions WHERE contract_id = ?", [contractId]);
  assert.equal(row.n, 3);
  assert.equal(row.total, 30000);
});
