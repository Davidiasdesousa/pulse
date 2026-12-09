// [upstream-esp] Especialidades no prontuario (portado de scripts/run-tests.mjs do original):
// a evolucao guarda e devolve a especialidade (odontologia, cardiologia, fisioterapia) com os dados
// dela, aceita evolucao so com dado de especialidade, e o PATCH troca ou preserva os dois campos.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-especialidades-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let server;
let db;
let base;
let headers;
let patientId;

before(async () => {
  const created = await createApp({
    db: await dbDeTeste(),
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
  patientId = (await db.one("SELECT id FROM patients WHERE clinic_id = ? LIMIT 1", [ctx.clinic.id])).id;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const nota = async (body) => {
  const r = await fetch(`${base}/api/admin/patients/${patientId}/notes`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};

test("guarda Odontologia, Cardiologia e Fisioterapia no prontuario", async () => {
  const rOd = await nota({
    specialtyKey: "odontologia",
    specialtyData: { dentition: "permanente", teeth: { 16: { status: "carie", faces: ["O", "M"], procedure: "Restauração resina" } } },
  });
  assert.equal(rOd.status, 201, JSON.stringify(rOd.json));
  assert.equal(rOd.json.note.specialtyKey, "odontologia");
  assert.equal(rOd.json.note.specialtyData.teeth["16"].status, "carie");

  const rCardio = await nota({
    specialtyKey: "cardiologia",
    specialtyData: { paDir: "130/80", fc: "72", eco: { realizado: true, fevePct: "62" } },
  });
  assert.equal(rCardio.status, 201, JSON.stringify(rCardio.json));
  assert.equal(rCardio.json.note.specialtyKey, "cardiologia");
  assert.equal(rCardio.json.note.specialtyData.eco.fevePct, "62");

  const rFisio = await nota({
    specialtyKey: "fisioterapia",
    specialtyData: { sessaoAtual: 3, totalSessoes: 10, evaDor: 4, condutas: ["Cinesioterapia"] },
  });
  assert.equal(rFisio.status, 201, JSON.stringify(rFisio.json));
  assert.equal(rFisio.json.note.specialtyKey, "fisioterapia");
  assert.equal(rFisio.json.note.specialtyData.evaDor, 4);

  // A ficha do paciente devolve as evolucoes com a especialidade.
  const ficha = await (await fetch(`${base}/api/admin/patients/${patientId}`, { headers })).json();
  const notas = ficha.clinicalNotes || ficha.notes || [];
  const fisio = notas.find((n) => n.id === rFisio.json.note.id);
  assert.equal(fisio?.specialtyKey, "fisioterapia");
  assert.deepEqual(fisio?.specialtyData?.condutas, ["Cinesioterapia"]);
});

test("especialidade desconhecida vira geral; dado que nao e objeto vira {}", async () => {
  const r = await nota({ subjective: "dor leve", specialtyKey: "Astrologia", specialtyData: ["x"] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.note.specialtyKey, "geral");
  assert.deepEqual(r.json.note.specialtyData, {});
  const row = await db.one("SELECT specialty_key, specialty_data_json FROM clinical_notes WHERE id = ?", [r.json.note.id]);
  assert.equal(row.specialty_key, "geral");
  assert.equal(row.specialty_data_json, "{}");
});

test("evolucao sem especialidade continua geral e vazia (padrao da coluna)", async () => {
  const r = await nota({ subjective: "retorno" });
  assert.equal(r.status, 201);
  assert.equal(r.json.note.specialtyKey, "geral");
  assert.deepEqual(r.json.note.specialtyData, {});
});

test("dado de especialidade grande demais e descartado (limite de 64 KiB)", async () => {
  const r = await nota({ subjective: "x", specialtyKey: "odontologia", specialtyData: { obs: "a".repeat(70000) } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.note.specialtyData, {});
});

test("evolucao vazia continua recusada, mesmo com a especialidade escolhida", async () => {
  const r = await nota({ specialtyKey: "cardiologia", specialtyData: {} });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, "EMPTY_NOTE");
});

test("PATCH troca a especialidade e os dados; sem os campos, preserva", async () => {
  // [integracao] com a PRONT, so o rascunho e editavel (PATCH sem status "draft" finaliza).
  const criada = await nota({ status: "draft", specialtyKey: "fisioterapia", specialtyData: { evaDor: 7 } });
  const id = criada.json.note.id;
  const patch = async (body) => {
    const r = await fetch(`${base}/api/admin/patients/${patientId}/notes/${id}`, { method: "PATCH", headers, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const sem = await patch({ status: "draft", plan: "alongamento" });
  assert.equal(sem.status, 200, JSON.stringify(sem.json));
  assert.equal(sem.json.note.specialtyKey, "fisioterapia");
  assert.equal(sem.json.note.specialtyData.evaDor, 7);
  const com = await patch({ specialtyKey: "cardiologia", specialtyData: { fc: "80" } });
  assert.equal(com.status, 200, JSON.stringify(com.json));
  assert.equal(com.json.note.status, "finalized");
  assert.equal(com.json.note.specialtyKey, "cardiologia");
  assert.deepEqual(com.json.note.specialtyData, { fc: "80" });
});
