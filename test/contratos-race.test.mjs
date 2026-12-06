import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { makeId } from "../server/db.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-contratos-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";

let server;
let db;
let base;
let headers;
let patientId;

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

before(async () => {
  // Latência entre a leitura e a escrita: sem db.tx as corridas abaixo aparecem.
  const lento = comLatencia(await dbDeTeste(path.join(tmpDir, "contratos.sqlite")));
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

  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setupToken: "token-de-teste", name: "Dono Teste", email: "dono@teste.com", password: "senha-bem-forte-123" }),
  });
  assert.equal(setup.status, 201);
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  const { user } = await setup.json();
  const now = new Date().toISOString();
  await db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES (?, ?, ?, 'geral', ?, ?)", ["cli_contratos", "contratos", "Clinica Contratos", now, now]);
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)", [user.id, "cli_contratos", now]);
  headers = { "Content-Type": "application/json", Cookie: cookie, "X-Clinic-Id": "cli_contratos" };
  patientId = makeId("pat");
  await db.run("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES (?, ?, 'Paciente Contrato', '11999990000', ?, ?)", [patientId, "cli_contratos", now, now]);
});

async function novoContrato() {
  const res = await fetch(`${base}/api/admin/contracts`, {
    method: "POST",
    headers,
    body: JSON.stringify({ kind: "paciente", title: "Pacote de testes", patientId, totalCents: 30000, installments: 3, method: "pix" }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).contract.id;
}
const post = (id, rota, body) => fetch(`${base}/api/admin/contracts/${id}/${rota}`, { method: "POST", headers, body: JSON.stringify(body) });
const statusDe = (id, status) => post(id, "status", { status });
const codigos = (rs) => rs.map((r) => r.status);

test("ativações simultâneas do mesmo contrato geram as parcelas uma única vez", async () => {
  const contractId = await novoContrato();
  const respostas = await Promise.all(Array.from({ length: 8 }, () => statusDe(contractId, "ativo")));
  const corpos = await Promise.all(respostas.map(async (r) => ({ status: r.status, body: await r.json() })));
  // Só a primeira ativação vale; as outras já encontram o contrato ativo (ativo -> ativo é inválido).
  assert.equal(corpos.filter((c) => c.status === 200).length, 1, JSON.stringify(corpos.map((c) => c.status)));
  assert.equal(corpos.reduce((n, c) => n + (c.body.installmentsCreated || 0), 0), 3);
  const row = await db.one("SELECT COUNT(*) AS n, SUM(amount_cents) AS total FROM transactions WHERE contract_id = ?", [contractId]);
  assert.equal(row.n, 3);
  assert.equal(row.total, 30000);
});

for (const ordem of [["cancelado", "ativo"], ["ativo", "cancelado"]]) {
  test(`cancelar e ativar ao mesmo tempo (${ordem.join(" + ")}): estado final consistente`, async () => {
    const contractId = await novoContrato();
    const rs = await Promise.all(ordem.map((st) => statusDe(contractId, st)));
    const c = Object.fromEntries(ordem.map((st, i) => [st, rs[i].status]));
    const final = (await db.one("SELECT status FROM contracts WHERE id = ?", [contractId])).status;
    const pend = (await db.one("SELECT COUNT(*) AS n FROM transactions WHERE contract_id = ? AND status = 'pending'", [contractId])).n;
    const total = (await db.one("SELECT COUNT(*) AS n FROM transactions WHERE contract_id = ?", [contractId])).n;
    // A ordem de disparo não garante a ordem de chegada na tx (I/O de rede): vale qualquer um
    // dos dois desfechos consistentes, conforme quem pegou a trava do contrato primeiro.
    assert.equal(c.cancelado, 200, JSON.stringify(c));
    assert.equal(final, "cancelado");
    if (c.ativo === 409) {
      // cancelado chegou antes; ativar um contrato cancelado é transição inválida.
      assert.equal(total, 0);
    } else {
      // rascunho -> ativo -> cancelado é uma cadeia válida: as duas passam e nada fica pendente.
      assert.equal(c.ativo, 200, JSON.stringify(c));
      assert.equal(total, 3);
    }
    assert.equal(pend, 0, "contrato cancelado não pode ter parcela pendente");
  });
}

test("PUT e ativação simultâneos: parcelas batem com o valor final do contrato", async () => {
  const contractId = await novoContrato();
  const [p, a] = await Promise.all([
    fetch(`${base}/api/admin/contracts/${contractId}`, { method: "PUT", headers, body: JSON.stringify({ totalCents: 60000, items: [] }) }),
    statusDe(contractId, "ativo"),
  ]);
  assert.equal(a.status, 200);
  assert.ok([200, 409].includes(p.status), String(p.status));
  const ct = await db.one("SELECT status, total_cents FROM contracts WHERE id = ?", [contractId]);
  const soma = (await db.one("SELECT SUM(amount_cents) AS t FROM transactions WHERE contract_id = ?", [contractId])).t;
  assert.equal(ct.status, "ativo");
  assert.equal(soma, ct.total_cents, `parcelas=${soma} contrato=${ct.total_cents} put=${p.status}`);
});

test("recebimentos simultâneos da mesma parcela: 1 aceito, 7 recusados", async () => {
  const contractId = await novoContrato();
  assert.equal((await statusDe(contractId, "ativo")).status, 200);
  const parcela = await db.one("SELECT id FROM transactions WHERE contract_id = ? ORDER BY due_date LIMIT 1", [contractId]);
  const rs = await Promise.all(Array.from({ length: 8 }, () => post(contractId, `parcelas/${parcela.id}/recebido`, { method: "dinheiro" })));
  const st = codigos(rs);
  assert.equal(st.filter((x) => x === 200).length, 1, String(st));
  assert.equal(st.filter((x) => x === 409).length, 7, String(st));
  const t = await db.one("SELECT status, paid_at FROM transactions WHERE id = ?", [parcela.id]);
  assert.equal(t.status, "paid");
  const pagas = (await db.one("SELECT COUNT(*) AS n FROM transactions WHERE contract_id = ? AND status = 'paid'", [contractId])).n;
  assert.equal(pagas, 1);
});

test("cobranças simultâneas do mesmo mês de convênio lançam uma só cobrança", async () => {
  const now = new Date().toISOString();
  await db.run("INSERT INTO professionals (id, clinic_id, name, role, created_at) VALUES ('pro_conv', 'cli_contratos', 'Profissional Convenio', 'Medico', ?)", [now]);
  const res = await fetch(`${base}/api/admin/contracts`, {
    method: "POST",
    headers,
    body: JSON.stringify({ kind: "convenio", title: "Convenio Teste", clientType: "convenio", clientName: "Convenio Teste", items: [{ name: "Consulta", unitCents: 10000 }], startsOn: "2029-12-01" }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const contractId = (await res.json()).contract.id;
  assert.equal((await statusDe(contractId, "ativo")).status, 200);
  for (let i = 0; i < 2; i++) {
    await db.run(
      "INSERT INTO appointments (id, clinic_id, patient_id, professional_id, contract_id, starts_at, ends_at, status, price_cents, created_at, updated_at) VALUES (?, 'cli_contratos', ?, 'pro_conv', ?, ?, ?, 'completed', 10000, ?, ?)",
      [makeId("apt"), patientId, contractId, `2030-01-1${i + 1}T10:00:00-03:00`, `2030-01-1${i + 1}T10:30:00-03:00`, now, now],
    );
  }
  const rs = await Promise.all(Array.from({ length: 6 }, () => post(contractId, "bill", { month: "2030-01" })));
  const st = codigos(rs);
  assert.equal(st.filter((x) => x === 201).length, 1, String(st));
  assert.equal(st.filter((x) => x === 409).length, 5, String(st));
  const n = (await db.one("SELECT COUNT(*) AS n, SUM(amount_cents) AS t FROM transactions WHERE contract_id = ? AND category = 'convenio'", [contractId]));
  assert.equal(n.n, 1);
  assert.equal(n.t, 20000);
});
