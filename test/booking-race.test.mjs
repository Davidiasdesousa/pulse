import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { hashSecret } from "../server/db.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-booking-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
// Rajadas do mesmo loopback: o limite publico por IP e o teto por clinica (M10-T5) tem teste
// proprio (test/limite-publico.test.mjs); aqui ficam altos para nao mascarar o que se testa.
process.env.PULSO_PUBLICO_LEITURAS_POR_MIN = "100000";
process.env.PULSO_PUBLICO_ESCRITAS_POR_MIN = "100000";
process.env.PULSO_PUBLICO_AGENDAMENTOS_POR_HORA = "100000";

let server;
let db;
let base;
let ctx; // { slug, service, prof, slots (nao sobrepostos do profissional) }

before(async () => {
  // Latencia entre leitura e escrita: sem a checagem dentro de db.tx, todas as reservas passariam.
  const lento = comLatencia(await dbDeTeste());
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

  const info = await (await fetch(`${base}/api/public/clinic/default`)).json();
  const service = info.services[0];
  const prof = info.professionals[0];
  const slotsRes = await (
    await fetch(`${base}/api/public/clinic/default/slots?days=7&serviceId=${service.id}&professionalId=${prof.id}`)
  ).json();
  // Slots sem sobreposicao entre si (o passo do profissional pode ser menor que a duracao).
  const slots = [];
  let fim = "";
  for (const s of slotsRes.slots) {
    if (s.startsAt >= fim) {
      slots.push(s);
      fim = s.endsAt;
    }
  }
  assert.ok(slots.length >= 7, "o seed precisa ter ao menos 7 horarios livres nao sobrepostos");
  ctx = { service, prof, slots };
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function reservar(startsAt, i) {
  return fetch(`${base}/api/public/clinic/default/book`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      serviceId: ctx.service.id,
      professionalId: ctx.prof.id,
      startsAt,
      patient: { name: `Paciente ${i}`, phone: `1198${String(1000000 + i).slice(-7)}` },
      pagarNaClinica: true,
    }),
  });
}

const contar = (lista, s) => lista.filter((x) => x === s).length;

test("20 reservas simultâneas no mesmo horário: 1 aceita, 19 recusadas", async () => {
  const alvo = ctx.slots[0];
  const respostas = await Promise.all(Array.from({ length: 20 }, (_, i) => reservar(alvo.startsAt, i)));
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 201), 1, `status: ${status}`);
  assert.equal(contar(status, 409), 19, `status: ${status}`);
  const row = await db.one(
    "SELECT COUNT(*) AS n FROM appointments WHERE professional_id = ? AND starts_at = ? AND status NOT IN ('cancelled','no_show')",
    [ctx.prof.id, alvo.startsAt],
  );
  assert.equal(row.n, 1);
  // So o paciente da reserva aceita foi criado.
  const pac = await db.one("SELECT COUNT(*) AS n FROM patients WHERE name LIKE 'Paciente %'");
  assert.equal(pac.n, 1);
});

test("reagendamentos simultâneos para o mesmo horário: 1 aceito, o resto recusado", async () => {
  const [, a, b, c, d, alvo] = ctx.slots;
  const tokens = [];
  for (const [i, s] of [a, b, c, d].entries()) {
    const res = await reservar(s.startsAt, 100 + i);
    assert.equal(res.status, 201);
    tokens.push((await res.json()).appointment.confirmToken);
  }
  const respostas = await Promise.all(
    tokens.map((t) =>
      fetch(`${base}/api/public/confirm/${t}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reschedule", startsAt: alvo.startsAt, professionalId: ctx.prof.id }),
      }),
    ),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 200), 1, `status: ${status}`);
  assert.equal(contar(status, 409), 3, `status: ${status}`);
  const row = await db.one(
    "SELECT COUNT(*) AS n FROM appointments WHERE professional_id = ? AND starts_at = ? AND status NOT IN ('cancelled','no_show')",
    [ctx.prof.id, alvo.startsAt],
  );
  assert.equal(row.n, 1);
});

test("criações simultâneas pela API v1 no mesmo horário: 1 aceita, o resto recusado", async () => {
  const clinic = await db.one("SELECT id FROM clinics WHERE slug = ? OR id = ? LIMIT 1", ["default", "default"]) ||
    await db.one("SELECT id FROM clinics ORDER BY is_demo DESC, created_at ASC LIMIT 1");
  const rawKey = "pls_live_corridadeagendatestekey0001";
  await db.run(
    "INSERT INTO api_keys (id, clinic_id, name, key_prefix, key_hash, scopes_json, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
    ["key_race", clinic.id, "corrida", rawKey.slice(0, 15), hashSecret(rawKey), JSON.stringify(["read", "write"]), new Date().toISOString()],
  );
  const alvo = ctx.slots[6];
  const respostas = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      fetch(`${base}/api/v1/appointments`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${rawKey}` },
        body: JSON.stringify({
          startsAt: alvo.startsAt,
          professionalId: ctx.prof.id,
          serviceId: ctx.service.id,
          patientName: `Api ${i}`,
          patientPhone: `1197${String(2000000 + i).slice(-7)}`,
        }),
      }),
    ),
  );
  const status = respostas.map((r) => r.status);
  assert.equal(contar(status, 201), 1, `status: ${status}`);
  assert.equal(contar(status, 409), 9, `status: ${status}`);
  const row = await db.one(
    "SELECT COUNT(*) AS n FROM appointments WHERE professional_id = ? AND starts_at = ? AND status NOT IN ('cancelled','no_show')",
    [ctx.prof.id, alvo.startsAt],
  );
  assert.equal(row.n, 1);
  const pac = await db.one("SELECT COUNT(*) AS n FROM patients WHERE name LIKE 'Api %'");
  assert.equal(pac.n, 1);
});

test("API v1 com Pix: mesmo telefone novo em requisições simultâneas cria um só paciente", async () => {
  const clinic = await db.one("SELECT id FROM clinics ORDER BY is_demo DESC, created_at ASC LIMIT 1");
  await db.run("UPDATE clinics SET deposit_required = 1, pix_key = ?, pix_key_type = 'aleatoria' WHERE id = ?", ["chave-pix-de-teste-0001", clinic.id]);
  await db.run("UPDATE services SET deposit_cents = 5000 WHERE id = ?", [ctx.service.id]);
  const rawKey = "pls_live_dedupepacientetestekey01";
  await db.run(
    "INSERT INTO api_keys (id, clinic_id, name, key_prefix, key_hash, scopes_json, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
    ["key_dedup", clinic.id, "dedup", rawKey.slice(0, 15), hashSecret(rawKey), JSON.stringify(["read", "write"]), new Date().toISOString()],
  );
  const respostas = await Promise.all(
    Array.from({ length: 3 }, () =>
      fetch(`${base}/api/v1/appointments`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${rawKey}` },
        body: JSON.stringify({
          startsAt: ctx.slots[7 % ctx.slots.length].startsAt,
          allowOverlap: true,
          professionalId: ctx.prof.id,
          serviceId: ctx.service.id,
          patientName: "Paciente Dedup",
          patientPhone: "11977776666",
        }),
      }),
    ),
  );
  const status = respostas.map((r) => r.status);
  assert.deepEqual(status, [201, 201, 201]);
  const pac = await db.one("SELECT COUNT(*) AS n FROM patients WHERE name = 'Paciente Dedup'");
  assert.equal(pac.n, 1);
  const tx = await db.one("SELECT COUNT(*) AS n FROM transactions WHERE category = 'sinal_pix' AND patient_id IN (SELECT id FROM patients WHERE name = 'Paciente Dedup')");
  assert.equal(tx.n, 3);
});
