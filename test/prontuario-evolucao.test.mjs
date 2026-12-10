// Frente PRONT (porte do projeto original): evolucao com status (rascunho / finalizada), adendo,
// autoria da sessao, atendimento (telemedicina com ciencia), CIAP-2 e prescricao estruturada.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subirApp, SENHA } from "./helpers/plataforma.mjs";

let S;
const CLI = "cli_pront_evol";
let dono;
let med;
let medOutro;
let paciente;

async function adm(quem, metodo, url, body) {
  return S.http(metodo, url, { cookie: quem.cookie, headers: { "X-Clinic-Id": CLI }, body });
}

before(async () => {
  S = await subirApp("pront-evol");
  const donoId = await S.criarUsuario("dono@pront-evol.test", { nome: "Dona Clinica" });
  await S.criarClinicaComDono(CLI, donoId);
  dono = { id: donoId, cookie: await S.login("dono@pront-evol.test") };
  for (const [email, nome] of [["med@pront-evol.test", "Dr. Rafael"], ["med2@pront-evol.test", "Dra. Bia"]]) {
    const r = await adm(dono, "POST", "/api/admin/acessos", { name: nome, email, password: SENHA, accesses: ["profissional"], professionalId: "new", professionalRole: "Clínico geral", cboCode: "2251-25" });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const quem = { id: r.json.id, professionalId: r.json.professionalId, cookie: await S.login(email) };
    if (!med) med = quem;
    else medOutro = quem;
  }
  const p = await adm(dono, "POST", "/api/admin/patients", { name: "Paciente Evolucao", phone: "11990001111" });
  assert.equal(p.status, 201);
  paciente = p.json.patient.id;
});

after(async () => {
  await S?.fechar();
});

const notas = (path = "") => `/api/admin/patients/${paciente}/notes${path}`;

test("evolucao nasce finalizada: imutavel (PATCH/DELETE 409) e o legado 'signed' vale como finalizada", async () => {
  const c = await adm(med, "POST", notas(), { status: "signed", subjective: "Avaliação inicial", plan: "Conduta" });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  assert.equal(c.json.note.status, "finalized");
  assert.ok(c.json.note.finalizedAt);
  assert.equal(c.json.note.finalizedByUserId, med.id);
  assert.equal(c.json.note.professionalId, med.professionalId, "autor e o profissional da sessao");
  const id = c.json.note.id;
  const p = await adm(med, "PATCH", notas(`/${id}`), { plan: "Tentativa de adulterar" });
  assert.equal(p.status, 409);
  assert.equal(p.json.code, "NOTE_SIGNED_IMMUTABLE");
  const d = await adm(med, "DELETE", notas(`/${id}`));
  assert.equal(d.status, 409);
  const linha = await S.db.one("SELECT plan, status FROM clinical_notes WHERE id = ?", [id]);
  assert.deepEqual({ ...linha }, { plan: "Conduta", status: "finalized" });
});

test("autoria: profissional do corpo diferente do da sessao da 403; o dono sem cadastro grava sem profissional", async () => {
  const r = await adm(med, "POST", notas(), { subjective: "x", professionalId: medOutro.professionalId });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, "NOTE_AUTHOR_MISMATCH");
  const g = await adm(dono, "POST", notas(), { subjective: "Registro da gestao" });
  assert.equal(g.status, 201);
  assert.equal(g.json.note.professionalId, null);
  assert.equal(g.json.note.authorName, "Dona Clinica");
});

test("rascunho: o autor edita e finaliza (depois trava); outro profissional nao edita nem apaga", async () => {
  const d = await adm(med, "POST", notas(), { status: "draft", subjective: "Rascunho inicial", ciap2Code: "k86", ciap2Label: "Hipertensão sem complicações" });
  assert.equal(d.status, 201);
  assert.equal(d.json.note.status, "draft");
  assert.equal(d.json.note.finalizedAt, null);
  assert.equal(d.json.note.ciap2Code, "K86");
  const id = d.json.note.id;
  const alheio = await adm(medOutro, "PATCH", notas(`/${id}`), { subjective: "Mexendo no rascunho alheio", status: "draft" });
  assert.equal(alheio.status, 403);
  assert.equal((await adm(medOutro, "DELETE", notas(`/${id}`))).status, 403);
  const ed = await adm(med, "PATCH", notas(`/${id}`), { subjective: "Rascunho revisado", status: "draft" });
  assert.equal(ed.status, 200);
  assert.equal(ed.json.note.status, "draft");
  const fin = await adm(med, "PATCH", notas(`/${id}`), { subjective: "Versão final" });
  assert.equal(fin.status, 200);
  assert.equal(fin.json.note.status, "finalized");
  assert.equal((await adm(med, "PATCH", notas(`/${id}`), { subjective: "Não pode" })).status, 409);
  // Rascunho apaga.
  const d2 = await adm(med, "POST", notas(), { status: "draft", subjective: "Descartar" });
  const del = await adm(med, "DELETE", notas(`/${d2.json.note.id}`));
  assert.equal(del.status, 200);
  assert.equal(await S.db.one("SELECT id FROM clinical_notes WHERE id = ?", [d2.json.note.id]), undefined);
});

test("adendo: pendurado na original, que nao muda; motivo obrigatorio; rascunho nao recebe adendo; CID so de quem atende", async () => {
  const o = await adm(med, "POST", notas(), { subjective: "Dor torácica", plan: "Troponina" });
  const id = o.json.note.id;
  const sem = await adm(med, "POST", notas(`/${id}/amendments`), { content: "Sem motivo" });
  assert.equal(sem.status, 400);
  assert.equal(sem.json.code, "INVALID_AMENDMENT");
  const a = await adm(med, "POST", notas(`/${id}/amendments`), { reason: "Resultado de troponina recebido", content: "Troponina negativa seriada; alta mantida." });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  assert.equal(a.json.note.parentNoteId, id);
  assert.equal(a.json.note.amendmentReason, "Resultado de troponina recebido");
  assert.equal(a.json.note.status, "finalized");
  assert.equal(a.json.note.noteType, "amendment");
  assert.equal((await S.db.one("SELECT plan FROM clinical_notes WHERE id = ?", [id])).plan, "Troponina");
  const trilha = await S.db.one("SELECT meta_json FROM audit_log WHERE action = 'clinical_note.amendment_created' ORDER BY created_at DESC LIMIT 1");
  assert.equal(JSON.parse(trilha.meta_json).parentNoteId, id);

  const cidGestao = await adm(dono, "POST", notas(`/${id}/amendments`), { reason: "CID", content: "Troca o CID", cidCode: "I10" });
  assert.equal(cidGestao.status, 403);
  assert.equal(cidGestao.json.code, "CID_SO_PROFISSIONAL");
  const sigtapRuim = await adm(dono, "POST", notas(`/${id}/amendments`), { reason: "Código", content: "Corrige", sigtapCode: "123" });
  assert.equal(sigtapRuim.json.code, "INVALID_SIGTAP");
  const ret = await adm(med, "POST", notas(`/${id}/amendments`), { reason: "Retificação", content: "Corrige o CID", cidCode: "i10", cidLabel: "Hipertensão" });
  assert.equal(ret.status, 201);
  assert.equal(ret.json.note.cidCode, "I10");

  const rasc = await adm(med, "POST", notas(), { status: "draft", subjective: "Rascunho" });
  const r = await adm(med, "POST", notas(`/${rasc.json.note.id}/amendments`), { reason: "Motivo", content: "Texto do adendo" });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, "NOTE_IS_DRAFT");
  // Nota de outro paciente (mesma clinica) pendurada neste: 404.
  const outro = await adm(dono, "POST", "/api/admin/patients", { name: "Outro Paciente", phone: "11990002222" });
  const r2 = await adm(med, "POST", `/api/admin/patients/${outro.json.patient.id}/notes/${id}/amendments`, { reason: "Motivo", content: "Texto do adendo" });
  assert.equal(r2.status, 404);
});

test("atendimento: data com fuso e modalidade validas; telemedicina exige a ciencia", async () => {
  const ruim = await adm(med, "POST", notas(), { subjective: "x", encounterAt: "2026-12-09 10:00", encounterModality: "presencial" });
  assert.equal(ruim.status, 400);
  assert.equal(ruim.json.code, "INVALID_ENCOUNTER");
  const semCiencia = await adm(med, "POST", notas(), { subjective: "x", encounterAt: "2026-12-09T10:00:00-03:00", encounterModality: "telemedicina" });
  assert.equal(semCiencia.status, 400);
  assert.equal(semCiencia.json.code, "TELEMEDICINE_ACKNOWLEDGMENT_REQUIRED");
  const ok = await adm(med, "POST", notas(), { status: "draft", subjective: "x", encounterAt: "2026-12-09T10:00:00-03:00", encounterModality: "telemedicina", telemedicineAcknowledged: true });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.note.encounterAt, "2026-12-09T13:00:00.000Z");
  assert.ok(ok.json.note.telemedicineAcknowledgedAt);
  // Mesma data e modalidade: a ciencia ja registrada vale na edicao.
  const ed = await adm(med, "PATCH", notas(`/${ok.json.note.id}`), { subjective: "y" });
  assert.equal(ed.status, 200);
  assert.equal(ed.json.note.telemedicineAcknowledgedAt, ok.json.note.telemedicineAcknowledgedAt);
});

test("consulta do corpo precisa ser deste paciente; prescricao estruturada com alerta ignorado e controlada vai para a trilha", async () => {
  const outro = await adm(dono, "POST", "/api/admin/patients", { name: "Outro da Agenda", phone: "11990003333" });
  const apt = await adm(dono, "POST", "/api/admin/appointments", { patientId: outro.json.patient.id, professionalId: med.professionalId, startsAt: "2030-03-05T10:00:00-03:00", allowOverlap: true });
  assert.equal(apt.status, 201, JSON.stringify(apt.json));
  const r = await adm(med, "POST", notas(), { subjective: "x", appointmentId: apt.json.appointment.id });
  assert.equal(r.status, 404);
  assert.equal(r.json.code, "INVALID_NOTE_APPOINTMENT");

  const rx = await adm(med, "POST", notas(), {
    plan: "Prescrição",
    prescription: [
      { medication: "Amiodarona 200mg", dosage: "1 cp", route: "VO", frequency: "1x/dia", overrideReason: "Benefício supera risco; ECG semanal" },
      { medication: "Clonazepam", activeIngredient: "Clonazepam", dcbCode: "02581", prescriptionType: "notificacao_b" },
      { medication: "Sem tipo", prescriptionType: "inventado" },
    ],
  });
  assert.equal(rx.status, 201);
  assert.equal(rx.json.note.prescription[0].overrideReason, "Benefício supera risco; ECG semanal");
  assert.equal(rx.json.note.prescription[2].prescriptionType, "simples");
  assert.equal(rx.json.regulatory.primaryType, "notificacao_b");
  assert.ok(rx.json.regulatory.missingFields.includes("notificationNumber"));
  const acoes = (await S.db.all("SELECT action FROM audit_log WHERE clinic_id = ?", [CLI])).map((a) => a.action);
  assert.ok(acoes.includes("clinical_note.cds_override"));
  assert.ok(acoes.includes("clinical_note.controlled_prescription"));
});

test("recepcao nao alcanca o adendo nem a nota", async () => {
  const r = await adm(dono, "POST", "/api/admin/acessos", { name: "Rita", email: "rec@pront-evol.test", password: SENHA, accesses: ["recepcao"] });
  assert.equal(r.status, 201);
  const rec = { cookie: await S.login("rec@pront-evol.test") };
  const n = await S.db.one("SELECT id FROM clinical_notes WHERE patient_id = ? AND status = 'finalized' LIMIT 1", [paciente]);
  const a = await adm(rec, "POST", notas(`/${n.id}/amendments`), { reason: "Motivo", content: "Texto" });
  assert.equal(a.status, 403);
});
