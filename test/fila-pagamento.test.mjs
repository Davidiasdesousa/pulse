import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";
import { CORRIDA_PG, apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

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
  const lento = comLatencia(await dbDeTeste(path.join(tmpDir, "fila.sqlite")));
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
  await apagarDbsDeTeste();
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

async function novoPix(apt, valor = 8000) {
  const now = new Date().toISOString();
  const id = `tx_pix_${apt}`;
  await db.run(
    "INSERT INTO transactions (id, clinic_id, appointment_id, professional_id, type, category, description, amount_cents, method, status, due_date, created_at) VALUES (?, 'cli_a', ?, 'prof_a', 'income', 'consulta', 'Consulta', ?, 'pix', 'pending', ?, ?)",
    [id, apt, valor, now.slice(0, 10), now],
  );
  return id;
}

test("dois pagamentos simultâneos geram uma transação", CORRIDA_PG, async () => {
  const apt = await novoAtendimento();
  const transactionId = await novoPix(apt);
  const respostas = await Promise.all(
    Array.from({ length: 5 }, () => api(`/fila/${apt}/pagamento`, "POST", { method: "pix", transactionId, amountCents: 8000 })),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 201), 1, `status: ${status}`);
  assert.equal(contar(status, 409), 4, `status: ${status}`);
  const erro = await respostas.find((r) => r.status === 409).json();
  assert.equal(erro.code, "ALREADY_PAID");
  const row = await db.one("SELECT COUNT(*) AS n FROM transactions WHERE appointment_id = ? AND type = 'income'", [apt]);
  assert.equal(row.n, 1);
  const pago = await db.one("SELECT COUNT(*) AS n FROM transactions WHERE appointment_id = ? AND status = 'paid'", [apt]);
  assert.equal(pago.n, 1);
});

test("pagamentos manuais separados (dois cartões de R$ 50) continuam permitidos", async () => {
  const apt = await novoAtendimento();
  for (const method of ["cartao_credito", "cartao_credito"]) {
    const r = await api(`/fila/${apt}/pagamento`, "POST", { method, amountCents: 5000 });
    assert.equal(r.status, 201);
  }
  const row = await db.one("SELECT COUNT(*) AS n FROM transactions WHERE appointment_id = ? AND status = 'paid'", [apt]);
  assert.equal(row.n, 2);
});

test("iniciar e finalizar simultâneos nunca reabrem uma consulta encerrada", CORRIDA_PG, async () => {
  for (let i = 0; i < 3; i++) {
    const apt = await novoAtendimento();
    const [a, b] = await Promise.all([
      api(`/fila/${apt}/iniciar`, "POST", {}),
      api(`/fila/${apt}/finalizar`, "POST", { tipo: "liberar", cobrar: false }),
    ]);
    assert.equal(b.status, 200);
    assert.ok([200, 409].includes(a.status), `iniciar: ${a.status}`);
    const row = await db.one("SELECT status FROM appointments WHERE id = ?", [apt]);
    assert.equal(row.status, "completed");
  }
});

test("remover duas fotos da galeria em paralelo tira as duas", CORRIDA_PG, async () => {
  const urls = ["/midia/cli_a/img_a.png", "/midia/cli_a/img_b.png"];
  await db.run("UPDATE clinics SET gallery_json = ? WHERE id = 'cli_a'", [JSON.stringify(urls.map((url) => ({ url, alt: "x" })))]);
  const respostas = await Promise.all(
    urls.map((url) =>
      fetch(`${base}/api/admin/midia`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json", Cookie: cookie, "X-Clinic-Id": "cli_a" },
        body: JSON.stringify({ alvo: "galeria", url }),
      }),
    ),
  );
  assert.deepEqual(respostas.map((r) => r.status), [200, 200]);
  const row = await db.one("SELECT gallery_json FROM clinics WHERE id = 'cli_a'");
  assert.deepEqual(JSON.parse(row.gallery_json), []);
});

test("cadastro simultâneo do mesmo e-mail cria um só usuário e um só membro", CORRIDA_PG, async () => {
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
