// Revisao M11 (publico I-1): quem sabe o telefone de uma paciente agenda pelo site e recebe os
// links. Cenario "Maria Sigilosa": a resposta do /book nao traz o id da ficha, a confirmacao so
// mostra o primeiro nome digitado no agendamento (sem telefone) e nem o agendamento nem a
// pre-triagem gravam na ficha de quem ja e paciente, nem em campo vazio: dados digitados, queixa,
// triagem, alergias e remedios ficam na consulta (a equipe ve la).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";
import { DEMO_EMAIL, DEMO_PASSWORD } from "../server/security.mjs";

process.env.PULSO_PUBLICO_LEITURAS_POR_MIN = "100000";
process.env.PULSO_PUBLICO_ESCRITAS_POR_MIN = "100000";
process.env.PULSO_PUBLICO_AGENDAMENTOS_POR_HORA = "100000";
delete process.env.PULSO_SAAS;

let S;
let ctx;
before(async () => {
  process.env.PULSO_DEMO = "1";
  S = await subirApp("ficha-publica", { autoSeed: true });
  const info = (await S.http("GET", "/api/public/clinic/default")).json;
  const service = info.services[0];
  const prof = info.professionals[0];
  const slots = (await S.http("GET", `/api/public/clinic/default/slots?days=14&serviceId=${service.id}&professionalId=${prof.id}`)).json.slots;
  const livres = [];
  let fim = "";
  for (const s of slots) {
    if (s.available !== false && s.startsAt >= fim) {
      livres.push(s);
      fim = s.endsAt;
    }
  }
  assert.ok(livres.length >= 3);
  ctx = { clinicId: info.clinic.id, service, prof, livres };
  await S.db.run(
    `INSERT INTO patients (id, clinic_id, name, phone, email, allergies, medications, chief_complaint, triage_json, stage, created_at, updated_at)
     VALUES ('pat_vitima', ?, 'Maria Sigilosa da Silva', '(11) 98888-7777', '', 'Dipirona', 'Losartana', '', '{"origem":"consultorio"}', 'active_patient', ?, ?)`,
    [ctx.clinicId, new Date().toISOString(), new Date().toISOString()],
  );
});
after(async () => {
  await S?.fechar();
});

const ficha = () => S.db.one("SELECT name, email, chief_complaint, triage_json, allergies, medications, birth_date FROM patients WHERE id = 'pat_vitima'");

test("Maria Sigilosa: /book sem o id da ficha, confirmacao so com o primeiro nome, triagem fica na consulta", async () => {
  const book = await S.http("POST", "/api/public/clinic/default/book", {
    body: {
      serviceId: ctx.service.id,
      professionalId: ctx.prof.id,
      startsAt: ctx.livres[0].startsAt,
      patientName: "Atacante",
      patientPhone: "11988887777",
      patientEmail: "atacante@x.test",
      birthDate: "1990-01-01",
      chiefComplaint: "queixa do atacante",
    },
  });
  assert.equal(book.status, 201, JSON.stringify(book.json));
  assert.ok(!JSON.stringify(book.json).includes("pat_vitima"), "o /book nao devolve o id da ficha");
  assert.equal(book.json.patient.id, undefined);
  const apt = await S.db.one("SELECT patient_id, chief_complaint FROM appointments WHERE id = ?", [book.json.appointment.id]);
  assert.equal(apt.patient_id, "pat_vitima", "a consulta fica na ficha certa");
  assert.equal(apt.chief_complaint, "queixa do atacante");
  let f = await ficha();
  assert.equal(f.chief_complaint, "", "queixa do site nao entra na ficha de quem ja era paciente");
  assert.equal(f.name, "Maria Sigilosa da Silva");
  // Nem campo vazio da ficha e preenchido: o e-mail digitado fica na consulta.
  assert.equal(f.email, "");
  assert.equal(JSON.parse((await S.db.one("SELECT booking_json FROM appointments WHERE id = ?", [book.json.appointment.id])).booking_json).email, "atacante@x.test");

  const conf = await S.http("GET", `/api/public/confirm/${book.json.appointment.confirmToken}`);
  assert.equal(conf.status, 200);
  assert.equal(conf.json.patient.name, "Atacante", "primeiro nome digitado no agendamento, nao o da ficha");
  const dump = JSON.stringify(conf.json);
  for (const segredo of ["Sigilosa", "98888", "88887777"]) assert.ok(!dump.includes(segredo), `confirmacao vazou ${segredo}`);

  const tri = await S.http("POST", `/api/public/triage/${book.json.appointment.triageToken}`, {
    body: { chiefComplaint: "triagem do atacante", allergies: "penicilina", medications: "rivotril", bloodType: "AB-", consentLgpd: true },
  });
  assert.equal(tri.status, 200, JSON.stringify(tri.json));
  f = await ficha();
  assert.equal(f.chief_complaint, "");
  assert.equal(f.triage_json, '{"origem":"consultorio"}');
  assert.equal(f.allergies, "Dipirona");
  assert.equal(f.medications, "Losartana");
  const depois = await S.db.one("SELECT chief_complaint, triage_json, triage_completed_at FROM appointments WHERE id = ?", [book.json.appointment.id]);
  assert.equal(depois.chief_complaint, "triagem do atacante");
  assert.ok(depois.triage_completed_at);
  const triagem = JSON.parse(depois.triage_json);
  assert.equal(triagem.allergies, "penicilina");
  assert.equal(triagem.medications, "rivotril");
  assert.equal(triagem.chiefComplaint, "triagem do atacante");

  // A equipe ve a triagem na consulta (agenda e fila).
  const login = await S.http("POST", "/api/auth/login", { body: { email: DEMO_EMAIL, password: DEMO_PASSWORD } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  const cookie = login.setCookies.map((c) => c.split(";")[0]).join("; ");
  const ag = await S.http("GET", `/api/admin/appointments/${book.json.appointment.id}`, { cookie, headers: { "X-Clinic-Id": ctx.clinicId } });
  assert.equal(ag.status, 200, JSON.stringify(ag.json));
  const a = ag.json.appointment || ag.json;
  assert.equal(a.triage?.allergies, "penicilina");
  assert.equal(a.chiefComplaint, "triagem do atacante");
  assert.equal(a.booking?.name, "Atacante", "a recepcao ve o nome digitado no agendamento");
});

test("paciente novo pelo site: a ficha nasce com a queixa do agendamento; a triagem fica na consulta", async () => {
  const book = await S.http("POST", "/api/public/clinic/default/book", {
    body: { serviceId: ctx.service.id, professionalId: ctx.prof.id, startsAt: ctx.livres[1].startsAt, patientName: "Joana Nova", patientPhone: "11977776666", chiefComplaint: "dor de cabeca" },
  });
  assert.equal(book.status, 201, JSON.stringify(book.json));
  assert.equal(book.json.patient.id, undefined);
  const apt = await S.db.one("SELECT patient_id FROM appointments WHERE id = ?", [book.json.appointment.id]);
  const nova = await S.db.one("SELECT chief_complaint, allergies FROM patients WHERE id = ?", [apt.patient_id]);
  assert.equal(nova.chief_complaint, "dor de cabeca");
  await S.http("POST", `/api/public/triage/${book.json.appointment.triageToken}`, { body: { chiefComplaint: "dor de cabeca forte", allergies: "sulfa" } });
  assert.equal((await S.db.one("SELECT allergies FROM patients WHERE id = ?", [apt.patient_id])).allergies, "");
  assert.equal(JSON.parse((await S.db.one("SELECT triage_json FROM appointments WHERE id = ?", [book.json.appointment.id])).triage_json).allergies, "sulfa");
});
