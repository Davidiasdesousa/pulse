import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-admin-race-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let server;
let db;
let base;
let headers;
let prof;
let bruto;
let profs = [];
const gatilhos = [];
// Gatilho dentro da tx: roda antes (ou, com `depois: true`, logo depois) de uma leitura que case
// com `re` e com o 1o parametro `id`. Uma vez cada.
const antesNaTx = [];
const comAntes = (h) => ({
  ...h,
  one: async (s, p) => {
    const acha = (depois) => antesNaTx.findIndex((g) => Boolean(g.depois) === depois && g.re.test(s) && p && p[0] === g.id);
    let i = acha(false);
    if (i >= 0) await antesNaTx.splice(i, 1)[0].fn();
    const r = await h.one(s, p);
    i = acha(true);
    if (i >= 0) await antesNaTx.splice(i, 1)[0].fn();
    return r;
  },
  tx: (fn) => h.tx((t) => fn(comAntes(t))),
});

before(async () => {
  // Latencia entre leitura e escrita: sem a rechecagem dentro de db.tx, todas as escritas passariam.
  bruto = await dbDeTeste();
  const lentoBase = comLatencia(bruto);
  // Gatilho: logo depois da leitura `current` de uma rota (fora da tx), roda uma escrita concorrente.
  const lento = {
    ...lentoBase,
    one: async (s, p) => {
      const r = await lentoBase.one(s, p);
      const i = gatilhos.findIndex((g) => g.re.test(s) && p && p[0] === g.id);
      if (i >= 0) await gatilhos.splice(i, 1)[0].fn();
      return r;
    },
    tx: (fn) => lentoBase.tx((t) => fn(comAntes(t))),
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
  prof = ctx.professionals[0];
  profs = ctx.professionals;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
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

const aposLeitura = (re, id, fn) => gatilhos.push({ re, id, fn });

test("admin: PATCH só do título da proposta não desfaz o aceite público em paralelo", async () => {
  const rp = await fetch(`${base}/api/admin/patients`, { method: "POST", headers, body: JSON.stringify({ name: "Proposta Corrida", phone: "11977123411" }) });
  const pid = (await rp.json()).patient.id;
  const rc = await fetch(`${base}/api/admin/patients/${pid}/proposals`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Plano corrida", totalCents: 100000, depositCents: 0, items: [{ name: "Item", qty: 1, unitCents: 100000 }] }),
  });
  assert.equal(rc.status, 201, JSON.stringify(await rc.clone().json()));
  const prop = (await rc.json()).proposal;
  aposLeitura(/FROM proposals WHERE id = \? AND clinic_id/, prop.id, () => bruto.run("UPDATE proposals SET status = 'accepted', accepted_at = ? WHERE id = ?", [new Date().toISOString(), prop.id]));
  const patch = fetch(`${base}/api/admin/proposals/${prop.id}`, { method: "PATCH", headers, body: JSON.stringify({ title: "Plano corrida 2" }) });
  assert.equal((await patch).status, 200);
  const row = await db.one("SELECT title, status, accepted_at FROM proposals WHERE id = ?", [prop.id]);
  assert.equal(row.title, "Plano corrida 2");
  assert.equal(row.status, "accepted", "o aceite sobrevive ao PATCH do título");
  assert.ok(row.accepted_at);
});

test("admin: PATCH só das notas do agendamento não desfaz o cancelamento em paralelo", async () => {
  const r = await fetch(`${base}/api/admin/appointments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ professionalId: prof.id, startsAt: "2031-03-13T09:00:00-03:00", durationMin: 30, patientName: "Cancel Corrida", patientPhone: "11922223333" }),
  });
  assert.equal(r.status, 201);
  const id = (await r.json()).appointment.id;
  aposLeitura(/FROM appointments WHERE id = \? AND clinic_id/, id, () => bruto.run("UPDATE appointments SET status = 'cancelled' WHERE id = ?", [id]));
  const patch = fetch(`${base}/api/admin/appointments/${id}`, { method: "PATCH", headers, body: JSON.stringify({ notes: "so notas" }) });
  assert.equal((await patch).status, 200);
  const row = await db.one("SELECT status, notes FROM appointments WHERE id = ?", [id]);
  assert.equal(row.notes, "so notas");
  assert.equal(row.status, "cancelled", "o cancelamento sobrevive ao PATCH das notas");
});

test("admin: PATCH só das notas da ficha não perde as alergias gravadas em paralelo", async () => {
  const r = await fetch(`${base}/api/admin/patients`, { method: "POST", headers, body: JSON.stringify({ name: "Alergia Corrida", phone: "11977123421" }) });
  const id = (await r.json()).patient.id;
  aposLeitura(/FROM patients WHERE id = \? AND clinic_id/, id, () => bruto.run("UPDATE patients SET allergies = 'dipirona' WHERE id = ?", [id]));
  const patch = fetch(`${base}/api/admin/patients/${id}`, { method: "PATCH", headers, body: JSON.stringify({ notes: "so notas" }) });
  assert.equal((await patch).status, 200);
  const row = await db.one("SELECT allergies, notes FROM patients WHERE id = ?", [id]);
  assert.equal(row.notes, "so notas");
  assert.equal(row.allergies, "dipirona");
});

test("admin: PATCH só da duração não desfaz a remarcação pública em paralelo", async () => {
  const r = await fetch(`${base}/api/admin/appointments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ professionalId: prof.id, startsAt: "2031-03-14T09:00:00-03:00", durationMin: 30, patientName: "Remarca Corrida", patientPhone: "11922224444" }),
  });
  assert.equal(r.status, 201);
  const id = (await r.json()).appointment.id;
  const novoInicio = "2031-03-14T15:00:00-03:00";
  const novoFim = "2031-03-14T15:30:00-03:00";
  aposLeitura(/FROM appointments WHERE id = \? AND clinic_id/, id, () => bruto.run("UPDATE appointments SET starts_at = ?, ends_at = ? WHERE id = ?", [novoInicio, novoFim, id]));
  const patch = await fetch(`${base}/api/admin/appointments/${id}`, { method: "PATCH", headers, body: JSON.stringify({ durationMin: 60 }) });
  assert.equal(patch.status, 200, JSON.stringify(await patch.clone().json()));
  const row = await db.one("SELECT starts_at, ends_at, duration_min FROM appointments WHERE id = ?", [id]);
  assert.equal(new Date(row.starts_at).getTime(), new Date(novoInicio).getTime(), "o início remarcado sobrevive");
  assert.equal(new Date(row.ends_at).getTime(), new Date(novoInicio).getTime() + 60 * 60000, "fim = início remarcado + 60 min");
  assert.equal(row.duration_min, 60);
});

test("admin: PATCH que devolve a etapa atual fora do funil (scheduled) continua valido; etapa nova invalida da 400", async () => {
  const r = await fetch(`${base}/api/admin/patients`, { method: "POST", headers, body: JSON.stringify({ name: "Etapa Aceite", phone: "11977123431" }) });
  const id = (await r.json()).patient.id;
  // O agendamento pelo site grava 'scheduled', que nao esta em PATIENT_STAGES (o 'active_patient'
  // do aceite publico de proposta saiu na Q31).
  await bruto.run("UPDATE patients SET stage = 'scheduled' WHERE id = ?", [id]);
  const igual = await fetch(`${base}/api/admin/patients/${id}`, { method: "PATCH", headers, body: JSON.stringify({ name: "Etapa Aceite 2", stage: "scheduled" }) });
  assert.equal(igual.status, 200, JSON.stringify(await igual.clone().json()));
  const invalida = await fetch(`${base}/api/admin/patients/${id}`, { method: "PATCH", headers, body: JSON.stringify({ stage: "inexistente" }) });
  assert.equal(invalida.status, 400);
  assert.equal((await invalida.json()).code, "INVALID_STAGE");
  const row = await db.one("SELECT name, stage FROM patients WHERE id = ?", [id]);
  assert.equal(row.name, "Etapa Aceite 2");
  assert.equal(row.stage, "scheduled");
});

// Deadlock da FK (revisao M2-T5): INSERT de uma consulta de P pega FOR KEY SHARE em P. Se a
// releitura do paciente fosse FOR UPDATE, o PATCH (que ja gravou em P) e o POST (que ja inseriu a
// consulta e espera P) esperariam um pelo outro: 40P01 no Postgres. Com FOR NO KEY UPDATE, os dois passam.
test("admin: concluir a consulta de P e criar outra consulta de P ao mesmo tempo não dá deadlock", async () => {
  const outro = profs.find((p) => p.id !== prof.id);
  assert.ok(outro, "a clinica demo tem mais de um profissional");
  const rp = await fetch(`${base}/api/admin/patients`, { method: "POST", headers, body: JSON.stringify({ name: "Deadlock FK", phone: "11977123441" }) });
  assert.equal(rp.status, 201);
  const pid = (await rp.json()).patient.id;
  const ra = await fetch(`${base}/api/admin/appointments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ professionalId: prof.id, startsAt: "2031-03-15T09:00:00-03:00", durationMin: 30, patientId: pid }),
  });
  assert.equal(ra.status, 201);
  const a1 = (await ra.json()).appointment.id;
  let nova;
  // Antes da releitura de P no PATCH (que ja fez UPDATE em P): dispara a criacao e espera ela
  // inserir a consulta (KEY SHARE em P) e parar na releitura de P.
  antesNaTx.push({
    re: /SELECT id, stage, stage_history_json FROM patients/,
    id: pid,
    fn: async () => {
      nova = fetch(`${base}/api/admin/appointments`, {
        method: "POST",
        headers,
        body: JSON.stringify({ professionalId: outro.id, startsAt: "2031-03-15T14:00:00-03:00", durationMin: 30, patientId: pid }),
      });
      await new Promise((ok) => setTimeout(ok, 300));
    },
  });
  const patch = await fetch(`${base}/api/admin/appointments/${a1}`, { method: "PATCH", headers, body: JSON.stringify({ status: "completed" }) });
  const criada = await nova;
  assert.equal(antesNaTx.length, 0, "o gatilho rodou");
  assert.equal(patch.status, 200, JSON.stringify(await patch.clone().json()));
  assert.equal(criada.status, 201, JSON.stringify(await criada.clone().json()));
  const n = await db.one("SELECT COUNT(*) AS n FROM appointments WHERE patient_id = ?", [pid]);
  assert.equal(Number(n.n), 2);
});

// Trava da proposta (FOR NO KEY UPDATE na releitura do PATCH): o aceite publico entra logo depois
// da releitura e espera; sem a trava ele grava no meio e o PATCH sobrescreve o status com o lido.
test("admin: aceite público no meio do PATCH da proposta espera a vez e não se perde", async () => {
  const rp = await fetch(`${base}/api/admin/patients`, { method: "POST", headers, body: JSON.stringify({ name: "Proposta Trava", phone: "11977123451" }) });
  const pid = (await rp.json()).patient.id;
  const rc = await fetch(`${base}/api/admin/patients/${pid}/proposals`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Plano trava", totalCents: 100000, depositCents: 0, items: [{ name: "Item", qty: 1, unitCents: 100000 }] }),
  });
  assert.equal(rc.status, 201);
  const prop = (await rc.json()).proposal;
  let aceite;
  antesNaTx.push({
    re: /SELECT \* FROM proposals WHERE id = \?/,
    id: prop.id,
    depois: true,
    fn: async () => {
      aceite = fetch(`${base}/api/public/proposal/${prop.token}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "accept" }) });
      await new Promise((ok) => setTimeout(ok, 300));
    },
  });
  const patch = await fetch(`${base}/api/admin/proposals/${prop.id}`, { method: "PATCH", headers, body: JSON.stringify({ title: "Plano trava 2" }) });
  const ra = await aceite;
  assert.equal(antesNaTx.length, 0, "o gatilho rodou");
  assert.equal(patch.status, 200);
  assert.equal(ra.status, 200, JSON.stringify(await ra.clone().json()));
  const row = await db.one("SELECT title, status, accepted_at FROM proposals WHERE id = ?", [prop.id]);
  assert.equal(row.title, "Plano trava 2");
  assert.equal(row.status, "accepted", "o aceite sobrevive ao PATCH do título");
  assert.ok(row.accepted_at);
});
