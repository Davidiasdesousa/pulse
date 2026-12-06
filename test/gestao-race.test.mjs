import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";
import { CORRIDA_PG, apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-gestao-race-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let server;
let db;
let bruto;
let base;
let headers;
let clinicId;
const gatilhos = [];

before(async () => {
  bruto = await dbDeTeste(path.join(tmpDir, "gestao.sqlite"));
  const lentoBase = comLatencia(bruto);
  // Gatilho: logo depois da leitura da parcela (fora da tx), roda uma escrita concorrente.
  const lento = {
    ...lentoBase,
    one: async (s, p) => {
      const r = await lentoBase.one(s, p);
      const i = gatilhos.findIndex((g) => g.re.test(s) && p && p[0] === g.id);
      if (i >= 0) await gatilhos.splice(i, 1)[0].fn();
      return r;
    },
  };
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
  clinicId = ctx.clinic.id;
  await bruto.run("UPDATE clinics SET pix_key = 'pix@teste.com', pix_key_type = 'email' WHERE id = ?", [clinicId]);
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("gestão: Pix de parcela não regrava a parcela recebida em paralelo (409 NOT_PENDING)", async () => {
  const now = new Date().toISOString();
  await bruto.run(
    `INSERT INTO contracts (id, clinic_id, number, kind, title, client_name, total_cents, installments, starts_on, status, created_at, updated_at)
     VALUES ('ctr_race', ?, 'CT-RACE', 'paciente', 'Contrato corrida', 'Fulano', 10000, 1, '2031-01-01', 'ativo', ?, ?)`,
    [clinicId, now, now],
  );
  await bruto.run(
    `INSERT INTO transactions (id, clinic_id, contract_id, type, category, description, amount_cents, method, status, due_date, created_at)
     VALUES ('tx_race', ?, 'ctr_race', 'income', 'contrato', 'Parcela 1/1 · Contrato corrida', 10000, 'dinheiro', 'pending', '2031-02-01', ?)`,
    [clinicId, now],
  );
  gatilhos.push({
    re: /FROM transactions WHERE id = \? AND contract_id/,
    id: "tx_race",
    fn: () => bruto.run("UPDATE transactions SET status = 'paid', method = 'dinheiro', paid_at = ? WHERE id = 'tx_race'", [now]),
  });
  const r = await fetch(`${base}/api/admin/contracts/ctr_race/parcelas/tx_race/pix`, { method: "POST", headers, body: "{}" });
  const corpo = await r.json();
  assert.equal(r.status, 409, JSON.stringify(corpo));
  assert.equal(corpo.code, "NOT_PENDING");
  const row = await bruto.one("SELECT status, method, pix_payload FROM transactions WHERE id = 'tx_race'");
  assert.equal(row.status, "paid");
  assert.equal(row.method, "dinheiro", "o método da baixa não é trocado para pix");
  assert.equal(row.pix_payload ?? "", "");
});

test("gestão: dois Pix paralelos da mesma parcela devolvem o QR do txid gravado", CORRIDA_PG, async () => {
  const now = new Date().toISOString();
  await bruto.run(
    `INSERT INTO transactions (id, clinic_id, contract_id, type, category, description, amount_cents, method, status, due_date, created_at)
     VALUES ('tx_race2', ?, 'ctr_race', 'income', 'contrato', 'Parcela 1/1 · Contrato corrida', 10000, 'dinheiro', 'pending', '2031-02-01', ?)`,
    [clinicId, now],
  );
  const url = `${base}/api/admin/contracts/ctr_race/parcelas/tx_race2/pix`;
  const [a, b] = await Promise.all([
    fetch(url, { method: "POST", headers, body: "{}" }),
    fetch(url, { method: "POST", headers, body: "{}" }),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const [ja, jb] = [await a.json(), await b.json()];
  const row = await bruto.one("SELECT pix_txid, pix_payload FROM transactions WHERE id = 'tx_race2'");
  assert.ok(row.pix_txid);
  assert.equal(ja.payload, row.pix_payload);
  assert.equal(jb.payload, row.pix_payload);
});
