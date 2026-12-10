// Frente PRONT (porte do projeto original): alergias e remedios estruturados (com o resumo do
// paciente), consentimentos LGPD, quebra de vidro, identificacao do paciente (CNS, documento
// repetido), exame critico com ciencia, DCB e CIAP-2. A recepcao nao ve dado clinico.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subirApp, SENHA } from "./helpers/plataforma.mjs";
import { featureDaRota } from "../server/billing/feature-map.mjs";
import { normalizeCns, validCns } from "../server/cns.mjs";

let S;
const CLI = "cli_pront_listas";
let dono;
let med;
let rec;
let enf;
let paciente;

async function adm(quem, metodo, url, body) {
  return S.http(metodo, url, { cookie: quem.cookie, headers: { "X-Clinic-Id": CLI }, body });
}

before(async () => {
  S = await subirApp("pront-listas");
  const donoId = await S.criarUsuario("dono@pront-listas.test", { nome: "Dona Clinica" });
  await S.criarClinicaComDono(CLI, donoId);
  dono = { id: donoId, cookie: await S.login("dono@pront-listas.test") };
  const m = await adm(dono, "POST", "/api/admin/acessos", { name: "Dr. Rafael", email: "med@pront-listas.test", password: SENHA, accesses: ["profissional"], professionalId: "new", registry: "CRM-SP 123456", cboCode: "2251-25" });
  assert.equal(m.status, 201, JSON.stringify(m.json));
  med = { id: m.json.id, professionalId: m.json.professionalId, cookie: await S.login("med@pront-listas.test") };
  for (const [email, acesso] of [["rec@pront-listas.test", "recepcao"], ["enf@pront-listas.test", "enfermagem"]]) {
    const r = await adm(dono, "POST", "/api/admin/acessos", { name: acesso, email, password: SENHA, accesses: [acesso] });
    assert.equal(r.status, 201);
  }
  rec = { cookie: await S.login("rec@pront-listas.test") };
  enf = { cookie: await S.login("enf@pront-listas.test") };
  const p = await adm(dono, "POST", "/api/admin/patients", { name: "Paciente Listas", phone: "11990005555" });
  paciente = p.json.patient.id;
});

after(async () => {
  await S?.fechar();
});

const url = (p) => `/api/admin/patients/${paciente}${p}`;

test("alergia e remedio estruturados: proveniencia, resumo ativo do paciente e trilha", async () => {
  const a = await adm(med, "POST", url("/allergies"), { substance: "Dipirona", reaction: "Urticária", severity: "grave" });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  assert.equal(a.json.allergy.severity, "grave");
  assert.equal(a.json.allergy.status, "ativo");
  assert.equal(a.json.allergy.recordedBy, "Dr. Rafael");
  assert.ok(a.json.allergy.verifiedAt);
  const m = await adm(enf, "POST", url("/medications"), { name: "Varfarina", dosage: "5 mg", frequency: "1x/dia" });
  assert.equal(m.status, 201);
  assert.equal(m.json.medication.route, "VO");
  const ficha = await adm(med, "GET", url(""));
  assert.match(ficha.json.patient.allergies, /Dipirona \(grave\)/);
  assert.match(ficha.json.patient.medications, /Varfarina 5 mg/);
  assert.equal(ficha.json.structuredAllergies.length, 1);
  assert.equal(ficha.json.structuredMedications.length, 1);

  const ua = await adm(med, "PATCH", url(`/allergies/${a.json.allergy.id}`), { status: "inativo", verify: true });
  assert.equal(ua.status, 200);
  assert.equal(ua.json.allergy.status, "inativo");
  const um = await adm(med, "PATCH", url(`/medications/${m.json.medication.id}`), { status: "suspenso" });
  assert.equal(um.json.medication.status, "suspenso");
  const depois = await adm(med, "GET", url(""));
  assert.equal(depois.json.patient.allergies, "", "inativa sai do resumo ativo");
  assert.equal(depois.json.patient.medications, "");
  assert.equal(depois.json.structuredAllergies[0].status, "inativo", "o historico fica");

  assert.equal((await adm(med, "POST", url("/allergies"), { substance: "x" })).json.code, "INVALID_SUBSTANCE");
  assert.equal((await adm(med, "POST", url("/medications"), {})).json.code, "INVALID_MEDICATION");
  const acoes = (await S.db.all("SELECT action FROM audit_log WHERE clinic_id = ?", [CLI])).map((x) => x.action);
  for (const a2 of ["patient.allergy_recorded", "patient.allergy_updated", "patient.medication_recorded", "patient.medication_updated"]) assert.ok(acoes.includes(a2), a2);
});

test("recepcao: nao registra alergia/remedio e a ficha sai sem a lista clinica", async () => {
  await adm(med, "POST", url("/allergies"), { substance: "Penicilina", severity: "moderada" });
  assert.equal((await adm(rec, "POST", url("/allergies"), { substance: "Látex" })).status, 403);
  assert.equal((await adm(rec, "POST", url("/medications"), { name: "Losartana" })).status, 403);
  const ficha = await adm(rec, "GET", url(""));
  assert.equal(ficha.status, 200);
  assert.deepEqual(ficha.json.structuredAllergies, []);
  assert.deepEqual(ficha.json.structuredMedications, []);
  assert.ok(!JSON.stringify(ficha.json).includes("Penicilina"));
});

test("consentimentos: append-only, vigente por categoria, validacoes; recepcao registra", async () => {
  assert.equal((await adm(rec, "POST", url("/consents"), { category: "x", status: "granted" })).json.code, "INVALID_CONSENT_CATEGORY");
  assert.equal((await adm(rec, "POST", url("/consents"), { category: "procedure", status: "granted" })).json.code, "SCOPE_DETAIL_REQUIRED");
  const g = await adm(rec, "POST", url("/consents"), { category: "communication_whatsapp", status: "granted", evidenceChannel: "presencial" });
  assert.equal(g.status, 201, JSON.stringify(g.json));
  const r = await adm(med, "POST", url("/consents"), { category: "communication_whatsapp", status: "revoked", revocationReason: "Pediu para parar" });
  assert.equal(r.status, 201);
  const p = await adm(med, "POST", url("/consents"), { category: "procedure", status: "granted", scopeDetail: "Exodontia do 38", guardianName: "Mãe", guardianDocument: "529.982.247-25" });
  assert.equal(p.json.consent.guardianDocument, "52998224725");
  const l = await adm(rec, "GET", url("/consents"));
  assert.equal(l.status, 200);
  assert.equal(l.json.items.length, 3);
  assert.equal(l.json.latestByCategory.communication_whatsapp.status, "revoked");
  assert.equal(l.json.latestByCategory.procedure.scopeDetail, "Exodontia do 38");
});

test("quebra de vidro: justificativa minima, prazo de 1 a 24 h, auditada; a ficha mostra o acesso vigente", async () => {
  assert.equal((await adm(med, "POST", url("/break-glass"), { reason: "curta" })).json.code, "REASON_REQUIRED");
  assert.equal((await adm(rec, "POST", url("/break-glass"), { reason: "Emergência clínica grave" })).status, 403);
  const b = await adm(med, "POST", url("/break-glass"), { reason: "Paciente inconsciente no pronto-atendimento", durationHours: 99 });
  assert.equal(b.status, 201);
  assert.equal(b.json.breakGlass.durationHours, 24);
  const ficha = await adm(med, "GET", url(""));
  assert.equal(ficha.json.breakGlass.id, b.json.breakGlass.id);
  assert.equal((await adm(dono, "GET", url(""))).json.breakGlass, null, "o acesso e de quem pediu");
  const t = await S.db.one("SELECT meta_json FROM audit_log WHERE action = 'patient.break_glass'");
  assert.equal(JSON.parse(t.meta_json).patientId, paciente);
});

test("identificacao: CNS, sexo, raca/cor, endereco e contato; CNS invalido 400; CPF/CNS repetido 409", async () => {
  assert.equal(normalizeCns("700 0012 3456 7894"), "700001234567894");
  assert.equal(normalizeCns("123"), null);
  assert.equal(normalizeCns(""), "");
  assert.ok(validCns("700001234560008"));
  assert.ok(!validCns("700001234567890"));
  const u = await adm(rec, "PATCH", url(""), {
    sex: "f", cns: "700 0012 3456 7894", motherName: "Maria Silva", socialName: "Ana", raceColor: "03", nationality: "010",
    address: { cep: "01310-100", street: "Av. Paulista", number: "1000", city: "São Paulo", state: "sp" },
    emergencyContact: { name: "João", relationship: "Irmão", phone: "(11) 98888-7777", isLegalGuardian: true },
  });
  assert.equal(u.status, 200, JSON.stringify(u.json));
  assert.equal(u.json.patient.sex, "F");
  assert.equal(u.json.patient.cns, "700001234567894");
  assert.equal(u.json.patient.address.state, "SP");
  assert.equal(u.json.patient.address.cep, "01310100");
  assert.match(u.json.patient.addressLine, /Av\. Paulista, 1000 .*São Paulo\/SP · CEP 01310-100/);
  assert.equal(u.json.patient.emergencyContact.phone, "11988887777");
  const ruim = await adm(rec, "PATCH", url(""), { cns: "12345678901234567890" });
  assert.equal(ruim.status, 400);
  assert.equal(ruim.json.code, "INVALID_CNS");
  // So o que veio muda.
  const parcial = await adm(rec, "PATCH", url(""), { socialName: "Aninha" });
  assert.equal(parcial.json.patient.cns, "700001234567894");
  assert.equal(parcial.json.patient.motherName, "Maria Silva");

  const dupCns = await adm(rec, "POST", "/api/admin/patients", { name: "Outro", phone: "11990006666", cns: "700001234567894" });
  assert.equal(dupCns.status, 409);
  assert.equal(dupCns.json.code, "DUPLICATE_PATIENT_IDENTIFIER");
  const a = await adm(rec, "POST", "/api/admin/patients", { name: "Com CPF", phone: "11990007777", cpf: "529.982.247-25" });
  assert.equal(a.status, 201);
  const dupCpf = await adm(rec, "POST", "/api/admin/patients", { name: "Mesmo CPF", phone: "11990008888", cpf: "52998224725" });
  assert.equal(dupCpf.status, 409);
  const troca = await adm(rec, "PATCH", url(""), { cpf: "529.982.247-25" });
  assert.equal(troca.status, 409);
  // O mesmo CPF em outra clinica nao conflita.
  const outra = await S.criarUsuario("dono2@pront-listas.test");
  await S.criarClinicaComDono("cli_pront_listas_2", outra);
  const c2 = await S.login("dono2@pront-listas.test");
  const r2 = await S.http("POST", "/api/admin/patients", { cookie: c2, headers: { "X-Clinic-Id": "cli_pront_listas_2" }, body: { name: "Outra Clinica", phone: "11990009999", cpf: "52998224725", cns: "700001234567894" } });
  assert.equal(r2.status, 201, JSON.stringify(r2.json));
});

test("exame critico: valor e referencia na avaliacao; ciencia nominal so do profissional, auditada; recepcao nao ve o valor", async () => {
  const e = await adm(med, "POST", "/api/admin/exames", { patientId: paciente, names: ["Troponina I"] });
  assert.ok(e.status === 200 || e.status === 201, JSON.stringify(e.json));
  const id = (e.json.exams?.[0] || e.json.exam).id;
  const av = await adm(med, "POST", `/api/admin/exames/${id}/avaliar`, { acao: "agendar_retorno", resultNote: "Elevada", resultValue: "145", unit: "ng/L", refRange: "< 14 ng/L", isCritical: true });
  assert.equal(av.status, 200, JSON.stringify(av.json));
  assert.equal(av.json.exam.isCritical, true);
  assert.equal(av.json.exam.resultValue, "145");
  assert.equal(av.json.exam.acknowledgedAt, null);
  assert.equal((await adm(rec, "POST", `/api/admin/exames/${id}/acknowledge`, { note: "x" })).status, 403);
  const ack = await adm(med, "POST", `/api/admin/exames/${id}/acknowledge`, { note: "Paciente orientado; protocolo SCA" });
  assert.equal(ack.status, 200);
  assert.ok(ack.json.exam.acknowledgedAt);
  assert.equal(ack.json.exam.acknowledgedBy, "Dr. Rafael");
  assert.ok(await S.db.one("SELECT 1 FROM audit_log WHERE action = 'exam.critical_acknowledged'"));
  const lista = await adm(rec, "GET", `/api/admin/exames?patientId=${paciente}`);
  assert.ok(!JSON.stringify(lista.json).includes("145"), "a recepcao nao ve o valor do exame");
  assert.equal((await adm(med, "POST", "/api/admin/exames/exm_nao_existe/acknowledge", {})).status, 404);
});

test("DCB e CIAP-2: catalogos globais para a equipe clinica", async () => {
  const d = await adm(med, "GET", "/api/admin/dcb/search?q=rivotril");
  assert.equal(d.status, 200);
  assert.equal(d.json.items[0].dcbCode, "02581");
  assert.equal(d.json.items[0].prescriptionType, "notificacao_b");
  assert.ok(d.json.types.notificacao_b);
  assert.equal((await adm(rec, "GET", "/api/admin/dcb/search?q=rivotril")).status, 403);
  const c = await adm(med, "GET", "/api/admin/sus/ciap2?q=hipertens");
  assert.equal(c.status, 200);
  assert.ok(c.json.items.some((i) => i.code === "K86"));
  assert.equal((await adm(rec, "GET", "/api/admin/sus/ciap2?q=hipertens")).status, 403);
});

test("plano: a lista clinica e os consentimentos sao do prontuario (so a escrita exige o recurso)", () => {
  assert.equal(featureDaRota("/api/admin/patients/p1/allergies", "POST"), "prontuario");
  assert.equal(featureDaRota("/api/admin/patients/p1/medications/m1", "PATCH"), "prontuario");
  assert.equal(featureDaRota("/api/admin/patients/p1/consents", "POST"), "prontuario");
  assert.equal(featureDaRota("/api/admin/patients/p1/consents", "GET"), null);
  assert.equal(featureDaRota("/api/admin/patients/p1/notes/n1/documents", "POST"), "prontuario");
});
