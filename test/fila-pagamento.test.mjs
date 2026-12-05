import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { openDatabase } from "../server/db.mjs";
import { wrapSqlite } from "../server/data/db.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-fila-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";

let server;
let db;
let base;
let cookie;
let n = 0;

before(async () => {
  // Latencia entre leitura e escrita: sem db.tx e recheck, todas as requisicoes passariam.
  const lento = comLatencia(wrapSqlite(openDatabase(path.join(tmpDir, "fila.sqlite"))));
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
  await db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES ('cli_a', 'cli_a', 'Clinica A', 'geral', ?, ?)", [now, now]);
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, 'cli_a', 'owner', ?)", [user.id, now]);
  await db.run("INSERT INTO professionals (id, clinic_id, name, role, created_at) VALUES ('prof_a', 'cli_a', 'Dra. A', 'Medica', ?)", [now]);
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const api = (rota, metodo, corpo) =>
  fetch(`${base}/api/admin${rota}`, {
    method: metodo,
    headers: { "Content-Type": "application/json", Cookie: cookie, "X-Clinic-Id": "cli_a" },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });

const contar = (lista, s) => lista.filter((x) => x === s).length;

async function novoAtendimento() {
  const id = `apt_${++n}`;
  const now = new Date().toISOString();
  await db.run(
    "INSERT INTO appointments (id, clinic_id, professional_id, kind, title, starts_at, ends_at, status, price_cents, created_at, updated_at) VALUES (?, 'cli_a', 'prof_a', 'consultation', 'Consulta', ?, ?, 'waiting', 10000, ?, ?)",
    [id, now, now, now, now],
  );
  return id;
}

test("dois pagamentos simultâneos geram uma transação", async () => {
  const apt = await novoAtendimento();
  const respostas = await Promise.all(
    Array.from({ length: 5 }, () => api(`/fila/${apt}/pagamento`, "POST", { method: "dinheiro", amountCents: 10000 })),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 201), 1, `status: ${status}`);
  assert.equal(contar(status, 409), 4, `status: ${status}`);
  const erro = await respostas.find((r) => r.status === 409).json();
  assert.equal(erro.code, "ALREADY_PAID");
  const row = await db.one("SELECT COUNT(*) AS n FROM transactions WHERE appointment_id = ? AND type = 'income'", [apt]);
  assert.equal(row.n, 1);
});

test("confirmar o mesmo Pix em paralelo baixa uma vez só", async () => {
  const apt = await novoAtendimento();
  const now = new Date().toISOString();
  await db.run(
    "INSERT INTO transactions (id, clinic_id, appointment_id, professional_id, type, category, description, amount_cents, method, status, due_date, created_at) VALUES (?, 'cli_a', ?, 'prof_a', 'income', 'consulta', 'Consulta', 8000, 'pix', 'pending', ?, ?)",
    [`tx_pix_${apt}`, apt, now.slice(0, 10), now],
  );
  const respostas = await Promise.all(
    Array.from({ length: 5 }, () => api(`/fila/${apt}/pagamento`, "POST", { method: "pix", transactionId: `tx_pix_${apt}` })),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 201), 1, `status: ${status}`);
  assert.equal(contar(status, 409), 4, `status: ${status}`);
  const rows = await db.all("SELECT status FROM transactions WHERE appointment_id = ?", [apt]);
  assert.deepEqual(rows.map((r) => r.status), ["paid"]);
});

test("cadastro simultâneo do mesmo e-mail cria um só usuário e um só membro", async () => {
  const email = "novo@teste.com";
  const respostas = await Promise.all(
    Array.from({ length: 6 }, () => api("/acessos", "POST", { name: "Novo", email, password: "senha-inicial-123", accesses: ["recepcao"] })),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 201), 1, `status: ${status}`);
  assert.equal(contar(status, 409), 5, `status: ${status}`);
  const u = await db.one("SELECT COUNT(*) AS n FROM users WHERE email = ?", [email]);
  assert.equal(u.n, 1);
  const m = await db.one("SELECT COUNT(*) AS n FROM clinic_members m JOIN users u ON u.id = m.user_id WHERE u.email = ? AND m.clinic_id = 'cli_a'", [email]);
  assert.equal(m.n, 1);
});

test("cadastro simultâneo de profissional novo não deixa cadastro órfão na agenda", async () => {
  const email = "prof-novo@teste.com";
  const antes = (await db.one("SELECT COUNT(*) AS n FROM professionals WHERE clinic_id = 'cli_a'")).n;
  const respostas = await Promise.all(
    Array.from({ length: 4 }, () => api("/acessos", "POST", { name: "Prof Novo", email, password: "senha-inicial-123", accesses: ["profissional"], professionalId: "new" })),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 201), 1, `status: ${status}`);
  const depois = (await db.one("SELECT COUNT(*) AS n FROM professionals WHERE clinic_id = 'cli_a'")).n;
  assert.equal(depois - antes, 1, "so o cadastro que deu certo cria o profissional");
});
