// Revisao M11 (verificacao adversarial de publico I-1 e I-2), sonda virada regressao. Quem sabe o
// telefone de uma paciente agenda pelo site com dados inventados:
//   - nada do que digitou entra na ficha dela (nem e-mail, CPF ou nascimento em campo vazio, nem
//     o tipo sanguineo da pre-triagem, nem o nome dele no historico): fica na consulta;
//   - a confirmacao e a triagem mostram o primeiro nome que ELE digitou (nao o da ficha), entao
//     o link nao responde "esse telefone e da Joana";
// e, em HTTPS, o nome antigo do cookie de sessao ou de suporte nao vale.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_PUBLICO_LEITURAS_POR_MIN = "100000";
process.env.PULSO_PUBLICO_ESCRITAS_POR_MIN = "100000";
process.env.PULSO_PUBLICO_AGENDAMENTOS_POR_HORA = "100000";
delete process.env.PULSO_SAAS;

let S;
let ctx;
before(async () => {
  process.env.PULSO_DEMO = "1";
  S = await subirApp("sonda-pub", { autoSeed: true });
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
  ctx = { clinicId: info.clinic.id, service, prof, livres };
  const now = new Date().toISOString();
  await S.db.run(
    `INSERT INTO patients (id, clinic_id, name, phone, email, cpf, birth_date, blood_type, allergies, medications, chief_complaint, triage_json, stage, stage_history_json, created_at, updated_at)
     VALUES ('pat_v2', ?, 'Joana Reservada Lima', '(21) 97777-1111', '', '', '', '', 'Dipirona', '', '', '{}', 'active_patient', '[]', ?, ?)`,
    [ctx.clinicId, now, now],
  );
});
after(async () => {
  await S?.fechar();
});

test("I-1: agendamento e triagem com o telefone da Joana nao gravam nada na ficha dela nem revelam o nome", async () => {
  const book = await S.http("POST", "/api/public/clinic/default/book", {
    body: {
      serviceId: ctx.service.id,
      professionalId: ctx.prof.id,
      startsAt: ctx.livres[0].startsAt,
      patientName: "Atacante Qualquer",
      patientPhone: "21977771111",
      patientEmail: "atacante@evil.test",
      cpf: "52998224725",
      birthDate: "1980-02-02",
      chiefComplaint: "qq",
    },
  });
  assert.equal(book.status, 201, JSON.stringify(book.json));
  const aptId = book.json.appointment.id;

  const conf = await S.http("GET", `/api/public/confirm/${book.json.appointment.confirmToken}`);
  assert.equal(conf.json.patient.name, "Atacante", "a confirmacao mostra o nome digitado no agendamento");
  const triG = await S.http("GET", `/api/public/triage/${book.json.appointment.triageToken}`);
  assert.equal(triG.json.patient.name, "Atacante", "a triagem mostra o nome digitado no agendamento");
  for (const r of [conf, triG]) assert.ok(!JSON.stringify(r.json).includes("Joana"), "o link nao revela o nome da ficha");

  const tri = await S.http("POST", `/api/public/triage/${book.json.appointment.triageToken}`, {
    body: { chiefComplaint: "triagem atacante", bloodType: "AB-", cpf: "11144477735", birthDate: "1999-09-09", allergies: "nenhuma" },
  });
  assert.equal(tri.status, 200, JSON.stringify(tri.json));

  const f = await S.db.one("SELECT name, email, cpf, birth_date, blood_type, allergies, chief_complaint, stage_history_json FROM patients WHERE id = 'pat_v2'");
  assert.deepEqual(
    { name: f.name, email: f.email, cpf: f.cpf, birth_date: f.birth_date, blood_type: f.blood_type, allergies: f.allergies, chief_complaint: f.chief_complaint },
    { name: "Joana Reservada Lima", email: "", cpf: "", birth_date: "", blood_type: "", allergies: "Dipirona", chief_complaint: "" },
    "a ficha de quem ja e paciente nao recebe nada do link publico",
  );
  assert.ok(!f.stage_history_json.includes("Atacante"), "o historico da ficha nao leva o nome digitado");

  // O que foi digitado fica na consulta, para a recepcao conferir.
  const apt = await S.db.one("SELECT patient_id, booking_json, triage_json FROM appointments WHERE id = ?", [aptId]);
  assert.equal(apt.patient_id, "pat_v2");
  assert.deepEqual(JSON.parse(apt.booking_json), { name: "Atacante Qualquer", email: "atacante@evil.test", cpf: "52998224725", birthDate: "1980-02-02" });
  const triagem = JSON.parse(apt.triage_json);
  assert.equal(triagem.bloodType, "AB-");
  assert.equal(triagem.cpf, "11144477735");
  assert.equal(triagem.birthDate, "1999-09-09");

  const ics = await S.http("GET", `/api/public/appointment/${book.json.appointment.confirmToken}/ics`);
  assert.ok(!String(ics.json._texto || "").includes("Reservada"));
});

test("I-2: em HTTPS o nome antigo do cookie de sessao e de suporte nao vale", async () => {
  const adm = await S.superadmin("root@pub.test");
  const tok = (adm.cookie.match(/(?:__Host-)?pulso_session=([^;]+)/) || [])[1];
  assert.ok(tok);
  const HTTPS = { "X-Forwarded-Proto": "https" };
  assert.equal((await S.http("GET", "/api/auth/me", { cookie: `pulso_session=${tok}`, headers: HTTPS })).json.authenticated, false);
  assert.equal((await S.http("GET", "/api/platform/me", { cookie: `pulso_session=${tok}`, headers: HTTPS })).status, 401);
  assert.equal((await S.http("GET", "/api/platform/me", { cookie: `pulso_session=${tok}` })).status, 200, "em HTTP o nome sem prefixo vale");
  assert.equal((await S.http("GET", "/api/auth/me", { cookie: `__host-pulso_session=${tok}`, headers: HTTPS })).json.authenticated, false, "prefixo em minusculas nao vale");
  assert.equal((await S.http("GET", "/api/auth/me", { headers: { ...HTTPS, Authorization: `Bearer ${tok}` } })).json.authenticated, false, "token de sessao nao vale como Bearer");

  const imp = await S.http("POST", "/api/platform/impersonate", { cookie: adm.cookie, body: { clinicId: ctx.clinicId, reason: "sonda de verificacao" } });
  assert.equal(imp.status, 201, JSON.stringify(imp.json));
  const sup = (imp.setCookies.find((c) => /pulso_suporte=/.test(c)) || "").split(";")[0];
  const val = sup.split("=").slice(1).join("=");
  assert.ok(val);
  const r1 = await S.http("GET", "/api/auth/me", { cookie: `pulso_suporte=${val}`, headers: HTTPS });
  assert.equal(r1.json.authenticated, false, "suporte com o nome antigo em HTTPS nao entra");
  assert.ok(!r1.json.impersonation);
});
