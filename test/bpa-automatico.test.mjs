// [upstream-sus] BPA automático e exportação BPA-I (porte do teste "Fase 3 (SUS)" de
// scripts/run-tests.mjs do projeto original, em node:test sobre o Postgres do fork).
// Com a PRONT integrada, a nota é gravada sem profissional (autoria da sessão) e o teste liga o
// autor e a data do atendimento (encounter_at) no banco. Restante do cabeçalho original:
// O que depende da frente PRONT (CNS/sexo do paciente, data do atendimento, status e adendo da
// evolução) fica para a integração: aqui o paciente vai por CPF e a data é a do registro.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { subirApp, SENHA } from "./helpers/plataforma.mjs";

let A;
const S = {};
const COMP = "202606";
const DIA = "2026-06-15T13:00:00.000Z";
const G = () => ({ cookie: S.dona, headers: { "X-Clinic-Id": "cli_bpa" } });
const B = () => ({ cookie: S.donaB, headers: { "X-Clinic-Id": "cli_bpa_b" } });
const REC = () => ({ cookie: S.rec, headers: { "X-Clinic-Id": "cli_bpa" } });
const get = (url, h = G()) => A.http("GET", url, h);
const send = (metodo, url, body, h = G()) => A.http(metodo, url, { ...h, body });
/** Baixa sem JSON (o arquivo é Latin-1). */
async function baixar(url, h = G()) {
  const res = await fetch(`${A.base}${url}`, { headers: { Cookie: h.cookie, ...h.headers } });
  return { status: res.status, type: res.headers.get("content-type"), buf: Buffer.from(await res.arrayBuffer()) };
}

const SETTINGS = {
  responsibleName: "SECRETARIA MUNICIPAL DE SAUDE",
  responsibleAcronym: "SMS",
  responsibleDocument: "12345678000199",
  destinationName: "SECRETARIA MUNICIPAL DE SAUDE",
  destinationIndicator: "M",
  systemVersion: "BIO10",
};

async function nota(patientId, professionalId, extra = {}) {
  // [integracao] Autoria da sessao (PRONT): a dona grava sem profissional e o teste liga o autor no banco.
  const r = await send("POST", `/api/admin/patients/${patientId}/notes`, {
    content: "Consulta",
    cidCode: "I10",
    sigtapCode: "0301010072",
    sigtapLabel: "Consulta médica em atenção especializada",
    ...extra,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = r.json.note?.id || (await A.db.one("SELECT id FROM clinical_notes WHERE patient_id = ? ORDER BY created_at DESC LIMIT 1", [patientId])).id;
  // Data fixa (competência de junho/2026): registro e atendimento (encounter_at, da PRONT).
  await A.db.run("UPDATE clinical_notes SET created_at = ?, encounter_at = ?, professional_id = ? WHERE id = ?", [DIA, DIA, professionalId, id]);
  return id;
}

before(async () => {
  A = await subirApp("bpa");
  for (const [cli, email, chave] of [["cli_bpa", "dona@bpa.test", "dona"], ["cli_bpa_b", "dona@bpa-b.test", "donaB"]]) {
    const u = await A.criarUsuario(email);
    await A.criarClinicaComDono(cli, u, { accountId: `acc_${cli}` });
    await A.db.run("UPDATE accounts SET plan_id = 'agencia' WHERE id = ?", [`acc_${cli}`]);
    S[chave] = await A.login(email);
  }
  const rec = await send("POST", "/api/admin/acessos", { name: "Rita Recepção", email: "rita@bpa.test", password: SENHA, accesses: ["recepcao"] });
  assert.equal(rec.status, 201, JSON.stringify(rec.json));
  S.rec = await A.login("rita@bpa.test");

  const p1 = await send("POST", "/api/admin/studio/professionals", { name: "Dra. Ana BPA", role: "Clínica", cboCode: "2251-25" });
  const p2 = await send("POST", "/api/admin/studio/professionals", { name: "Dr. Beto BPA", role: "Clínico", cboCode: "2251-25" });
  S.prof1 = p1.json.professional.id;
  S.prof2 = p2.json.professional.id;
  const pac = await send("POST", "/api/admin/patients", { name: "Paciente BPA Fase Tres", phone: "11912340099", cpf: "52998224725", birthDate: "1985-04-12" });
  assert.equal(pac.status, 201, JSON.stringify(pac.json));
  S.pac = pac.json.patient.id;
  S.n1 = await nota(S.pac, S.prof1);
  S.n2 = await nota(S.pac, S.prof2);

  // Clínica B: profissional e evolução com SIGTAP (nada dela pode aparecer em A).
  const pb = await send("POST", "/api/admin/studio/professionals", { name: "Dra. Clinica B", cboCode: "2251-25" }, B());
  S.profB = pb.json.professional.id;
  const pacB = await send("POST", "/api/admin/patients", { name: "Paciente Da Clinica B", phone: "11912340777", cpf: "11144477735" }, B());
  S.pacB = pacB.json.patient.id;
  const nb = await send("POST", `/api/admin/patients/${S.pacB}/notes`, { content: "B", sigtapCode: "0301010072" }, B());
  assert.equal(nb.status, 201);
  S.nB = (await A.db.one("SELECT id FROM clinical_notes WHERE patient_id = ?", [S.pacB])).id;
  await A.db.run("UPDATE clinical_notes SET created_at = ?, encounter_at = ?, professional_id = ? WHERE id = ?", [DIA, DIA, S.profB, S.nB]);
});
after(async () => {
  await A?.fechar();
});

test("só a gestão: recepção recebe 403 no BPA, na exportação e nos dados da remessa", async () => {
  for (const url of [`/api/admin/sus/bpa?competencia=${COMP}`, `/api/admin/sus/export/bpa-i?competencia=${COMP}`, "/api/admin/sus/bpa-settings", "/api/admin/sus/bpa-professionals"]) {
    assert.equal((await get(url, REC())).status, 403, url);
  }
  assert.equal((await send("POST", "/api/admin/sus/bpa/remessas", { competencia: COMP }, REC())).status, 403);
  assert.equal((await send("PATCH", `/api/admin/sus/bpa-professionals/${S.prof1}`, { cns: "700001234567819" }, REC())).status, 403);
});

test("dados da remessa: sem eles a exportação não inventa cabeçalho; com eles, salva e lê", async () => {
  assert.equal((await get(`/api/admin/sus/export/bpa-i?competencia=${COMP}`)).status, 400, "não gera cabeçalho institucional presumido");
  assert.equal((await send("PUT", "/api/admin/sus/bpa-settings", {})).status, 400);
  assert.equal((await send("PUT", "/api/admin/sus/bpa-settings", SETTINGS)).status, 200);
  const r = await get("/api/admin/sus/bpa-settings");
  assert.equal(r.json.settings.destinationName, SETTINGS.destinationName);
  assert.equal(r.json.settings.systemVersion, "BIO10");
});

test("pendências: sem CNES da clínica e sem CNS do profissional, nada fica pronto; cada uma diz onde corrigir", async () => {
  const v = await get(`/api/admin/sus/bpa?competencia=${COMP}`);
  assert.equal(v.status, 200, JSON.stringify(v.json));
  assert.equal(v.json.rows.length, 2, "só as evoluções desta clínica");
  assert.ok(!JSON.stringify(v.json).includes("Paciente Da Clinica B"));
  for (const row of v.json.rows) {
    assert.equal(row.status, "pendente");
    assert.ok(row.issues.some((i) => i.field === "prd-cnes" && i.fix === "clinica"));
    assert.ok(row.issues.some((i) => i.field === "prd_cnsmed" && i.fix === "profissional"));
  }
  const exp = await get(`/api/admin/sus/export/bpa-i?competencia=${COMP}`);
  assert.equal(exp.status, 200);
  assert.equal(exp.json.summary.readyCount, 0);
  assert.ok(exp.json.pending.find((p) => p.noteId === S.n1)?.missing.some((m) => m.startsWith("CNS do profissional (15 dígitos)")));
  assert.equal(exp.json.txt, "");
});

test("CNES e CNS: validados, só da própria clínica; com eles o BPA-I sai no formato do BPA Magnético", async () => {
  assert.equal((await send("PUT", "/api/admin/sus/bpa/cnes", { cnes: "123" })).status, 400);
  assert.equal((await send("PUT", "/api/admin/sus/bpa/cnes", { cnes: "2077485" })).json.cnes, "2077485");
  const cns = (id, valor, h) => send("PATCH", `/api/admin/sus/bpa-professionals/${id}`, { cns: valor }, h);
  assert.equal((await cns(S.prof1, "000000000000000")).status, 400);
  assert.equal((await cns(S.prof1, "7000012345678190")).status, 400);
  assert.equal((await cns(S.profB, "700001234567819")).status, 404, "profissional de outra clínica");
  assert.equal((await A.db.one("SELECT cns FROM professionals WHERE id = ?", [S.profB])).cns, "");
  const ok = await cns(S.prof1, "700 0012 3456 7819");
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.cns, "700001234567819");
  assert.equal((await cns(S.prof2, "700001234567819")).json.code, "DUPLICATE_PROFESSIONAL_DOC");
  assert.equal((await cns(S.prof2, "700001234567827")).status, 200);
  const lista = await get("/api/admin/sus/bpa-professionals");
  assert.equal(lista.json.professionals.find((p) => p.id === S.prof1)?.cns, "700001234567819");
  assert.equal(lista.json.professionals.find((p) => p.id === S.prof1)?.cboCode, "2251-25");
  assert.ok(!lista.json.professionals.some((p) => p.id === S.profB));

  const bpa = await get(`/api/admin/sus/export/bpa-i?competencia=${COMP}`);
  assert.equal(bpa.status, 200, JSON.stringify(bpa.json));
  assert.equal(bpa.json.summary.readyCount, 2, JSON.stringify(bpa.json.pending));
  const txt = bpa.json.txt;
  const linhas = txt.split("\r\n").filter(Boolean);
  assert.ok(txt.startsWith(`01#BPA#${COMP}`), "cabeçalho BPA-I");
  assert.equal(Buffer.byteLength(linhas[0], "latin1"), 130);
  assert.equal(txt.slice(29, 59), SETTINGS.responsibleName.padEnd(30, " "));
  assert.equal(txt.slice(59, 65), SETTINGS.responsibleAcronym.padEnd(6, " "));
  assert.equal(txt.slice(79, 119), SETTINGS.destinationName.padEnd(40, " "));
  const det = linhas.filter((l) => l.startsWith("03"));
  assert.equal(det.length, 2);
  for (const l of det) {
    assert.equal(Buffer.byteLength(l, "latin1"), 350);
    assert.ok(l.startsWith(`032077485${COMP}`), "linha 03 com CNES e competência");
    assert.equal(l.slice(44, 47), "001", "cada profissional começa na folha 001");
    assert.equal(l.slice(36, 44), "20260615");
    assert.equal(l.slice(338, 349), "52998224725", "paciente identificado por CPF (sem CNS)");
    assert.ok(l.toUpperCase().includes("PACIENTE BPA FASE TRES"));
  }
  const ordem = det.map((l) => l.slice(15, 30));
  assert.deepEqual(ordem, [...ordem].sort(), "linhas ordenadas pelo CNS do profissional");
  const resto = det.reduce((r, l) => (r + (Number(l.slice(49, 59)) % 1111) + (Number(l.slice(88, 94)) % 1111)) % 1111, 0);
  assert.equal(txt.slice(25, 29), String(1111 + resto).padStart(4, "0"), "campo de controle");
  assert.ok(!txt.includes("Clinica B") && !txt.includes("11144477735"));
  const down = await baixar(`/api/admin/sus/export/bpa-i?competencia=${COMP}&format=txt`);
  assert.equal(down.status, 200);
  assert.equal(down.buf.toString("latin1"), txt);
});

test("regras por procedimento: validadas e aplicadas no arquivo (caráter)", async () => {
  const regra = (body) => send("PUT", "/api/admin/sus/bpa/regras/0301010072", body);
  assert.equal((await regra({ carater: "9" })).status, 400);
  assert.equal((await regra({ servico: "135" })).status, 400, "serviço sem classificação");
  assert.equal((await send("PUT", "/api/admin/sus/bpa/regras/abc", { carater: "1" })).status, 400);
  const ok = await regra({ carater: "1" });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.rule.carater, "01");
  const det = (await get(`/api/admin/sus/export/bpa-i?competencia=${COMP}`)).json.txt.split("\r\n").filter((l) => l.startsWith("03"));
  assert.ok(det.every((l) => l.slice(94, 96) === "01"));
  const v = await get(`/api/admin/sus/bpa?competencia=${COMP}`);
  assert.equal(v.json.procedures.find((p) => p.sigtap === "0301010072")?.rule.carater, "01");
});

test("tirar do lote e voltar: só evolução da própria clínica", async () => {
  assert.equal((await send("POST", `/api/admin/sus/bpa/fora/${S.n1}`, { reason: "Paciente particular" })).status, 200);
  const v = await get(`/api/admin/sus/bpa?competencia=${COMP}`);
  assert.equal(v.json.rows.find((r) => r.noteId === S.n1)?.status, "fora");
  assert.equal(v.json.summary.out, 1);
  assert.equal((await send("POST", `/api/admin/sus/bpa/fora/${S.nB}`, { reason: "x" })).status, 404);
  assert.equal((await send("DELETE", `/api/admin/sus/bpa/fora/${S.nB}`)).status, 404);
  assert.equal((await A.db.one("SELECT COUNT(*) AS n FROM bpa_fora WHERE note_id = ?", [S.nB])).n, 0);
  assert.equal((await send("DELETE", `/api/admin/sus/bpa/fora/${S.n1}`)).status, 200);
  assert.equal((await get(`/api/admin/sus/bpa?competencia=${COMP}`)).json.summary.ready, 2);
});

test("remessas: versão nova a cada geração, arquivo guardado no storage da clínica, download só da clínica", async () => {
  const exp = (await get(`/api/admin/sus/export/bpa-i?competencia=${COMP}`)).json.txt;
  assert.equal((await send("POST", "/api/admin/sus/bpa/remessas", { competencia: "2026" })).status, 400);
  const gen = await send("POST", "/api/admin/sus/bpa/remessas", { competencia: COMP });
  assert.equal(gen.status, 201, JSON.stringify(gen.json));
  const r1 = gen.json.remessa;
  assert.equal(r1.versao, 1);
  assert.equal(r1.recordCount, 2);
  assert.equal(r1.createdBy, "dona@bpa.test");
  const linha = await A.db.one("SELECT storage_key, size_bytes FROM bpa_remessas WHERE id = ?", [r1.id]);
  assert.equal(linha.storage_key, `clinics/cli_bpa/bpa/${r1.id}.txt`);
  assert.equal(await A.storage.exists(linha.storage_key), true);
  const file = await baixar(`/api/admin/sus/bpa/remessas/${r1.id}/arquivo`);
  assert.equal(file.status, 200);
  assert.match(file.type, /iso-8859-1/);
  assert.equal(file.buf.toString("latin1"), exp, "o arquivo exatamente como foi gerado");
  assert.equal(file.buf.length, linha.size_bytes);
  // Outra clínica: nem baixa nem marca.
  assert.equal((await baixar(`/api/admin/sus/bpa/remessas/${r1.id}/arquivo`, B())).status, 404);
  assert.equal((await send("POST", `/api/admin/sus/bpa/remessas/${r1.id}/enviada`, {}, B())).status, 404);
  const r2 = (await send("POST", "/api/admin/sus/bpa/remessas", { competencia: COMP })).json.remessa;
  assert.equal(r2.versao, 2);
  // Duas gerações juntas não repetem a versão.
  const juntas = await Promise.all([1, 2].map(() => send("POST", "/api/admin/sus/bpa/remessas", { competencia: COMP })));
  assert.deepEqual(juntas.map((r) => r.status), [201, 201]);
  assert.deepEqual(juntas.map((r) => r.json.remessa.versao).sort(), [3, 4]);
  assert.equal((await send("POST", `/api/admin/sus/bpa/remessas/${r1.id}/enviada`, {})).status, 200);
  assert.equal((await send("POST", `/api/admin/sus/bpa/remessas/${r1.id}/enviada`, {})).status, 404, "não marca duas vezes");
  const v = await get(`/api/admin/sus/bpa?competencia=${COMP}`);
  assert.equal(v.json.status.sent, true);
  assert.equal(v.json.status.latestVersion, 4);
  assert.equal(v.json.remessas.length, 4);
  const acoes = (await A.db.all("SELECT action FROM audit_log WHERE clinic_id = 'cli_bpa'")).map((r) => r.action);
  for (const a of ["sus.export.bpa_i", "sus.professional.cns_updated", "sus.bpa.sent", "sus.bpa.file_downloaded", "sus.bpa.rule_saved"]) assert.ok(acoes.includes(a), a);
});

test("por prefeitura: paciente encaminhado (prefeitura padrão), destino e mapeamento, autorização da consulta", async () => {
  const svc = await send("POST", "/api/admin/studio/services", { name: "Consulta SUS", priceCents: 1000, durationMin: 30, sigtapCode: "0301010072" });
  assert.ok([200, 201].includes(svc.status), JSON.stringify(svc.json));
  const ct = await send("POST", "/api/admin/contracts", {
    kind: "convenio", clientType: "prefeitura", clientName: "Prefeitura de Montes Claros", title: "Consultas SUS",
    items: [{ serviceId: svc.json.service.id, unitCents: 1000 }], billingDay: 10, startsOn: "2026-01-01", endsOn: "2026-12-31",
  });
  assert.ok([200, 201].includes(ct.status), JSON.stringify(ct.json));
  const prefId = ct.json.contract.id;
  assert.equal((await send("POST", `/api/admin/contracts/${prefId}/status`, { status: "ativo" })).status, 200);

  // Prefeitura padrão na ficha: só contrato ativo desta clínica.
  const agora = new Date().toISOString();
  await A.db.run(
    `INSERT INTO contracts (id, clinic_id, kind, client_type, client_name, number, title, status, starts_on, created_at, updated_at)
     VALUES ('ct_pref_b', 'cli_bpa_b', 'convenio', 'prefeitura', 'Prefeitura B', 'B-1', 'B', 'ativo', '2026-01-01', ?, ?)`,
    [agora, agora],
  );
  const ctB = { json: { contract: { id: "ct_pref_b" } } };
  assert.equal((await send("PATCH", `/api/admin/patients/${S.pac}`, { contractId: ctB.json.contract.id })).status, 404);
  const ligado = await send("PATCH", `/api/admin/patients/${S.pac}`, { contractId: prefId });
  assert.equal(ligado.status, 200, JSON.stringify(ligado.json));
  assert.equal(ligado.json.patient.contractId, prefId);

  // Outro paciente (particular) fica fora do arquivo da prefeitura.
  const part = await send("POST", "/api/admin/patients", { name: "Paciente Particular BPA", phone: "11912340999", cpf: "11144477735" });
  await nota(part.json.patient.id, S.prof1);

  const v = await get(`/api/admin/sus/bpa?competencia=${COMP}&contrato=${prefId}`);
  assert.equal(v.status, 200, JSON.stringify(v.json));
  assert.equal(v.json.prefeitura.id, prefId);
  assert.equal(v.json.prefeitura.destinoNome, "SECRETARIA MUNICIPAL DE SAUDE", "destino já vem pré-configurado");
  assert.ok(v.json.prefeitura.procedimentos.includes("0301010072"));
  assert.ok(v.json.rows.length >= 2);
  assert.ok(!v.json.rows.some((r) => r.patientName === "Paciente Particular BPA"));
  assert.ok(v.json.semPrefeitura >= 1, "mostra quantos ficaram sem prefeitura");
  assert.ok(v.json.prefeituras.some((p) => p.id === prefId && p.atendimentos >= 2));
  assert.ok(v.json.campos.some((c) => c.key === "numero_autorizacao"));

  // Destino e mapeamento: contrato de outra clínica dá 404.
  assert.equal((await send("PUT", `/api/admin/sus/bpa/prefeituras/${ctB.json.contract.id}`, { destinoNome: "X" })).status, 404);
  assert.equal((await send("PUT", `/api/admin/sus/bpa/prefeituras/${prefId}`, { mapeamento: { cns: { origem: "fixo", valor: "1" } } })).status, 400);
  const salvo = await send("PUT", `/api/admin/sus/bpa/prefeituras/${prefId}`, { destinoNome: "Secretaria de Saúde de Montes Claros", municipioIbge: "3143302", mapeamento: { situacao_rua: { origem: "fixo", valor: "N" } } });
  assert.equal(salvo.status, 200, JSON.stringify(salvo.json));
  assert.equal(salvo.json.prefeitura.destinoNome, "SECRETARIA DE SAUDE DE MONTES CLAROS", "sem acento, como no BPA Magnético");

  // Consulta nova do paciente encaminhado já nasce paga pela prefeitura; a autorização vai no arquivo.
  const appt = await send("POST", "/api/admin/appointments", { patientId: S.pac, professionalId: S.prof1, serviceId: svc.json.service.id, startsAt: "2026-06-20T10:00:00-03:00", allowOverlap: true });
  assert.equal(appt.status, 201, JSON.stringify(appt.json));
  assert.equal(appt.json.appointment.contractId, prefId, "prefeitura padrão do paciente");
  const aut = await send("PUT", `/api/admin/appointments/${appt.json.appointment.id}/payer`, { contractId: prefId, susAutorizacao: "abc-123" });
  assert.equal(aut.status, 200, JSON.stringify(aut.json));
  assert.equal(aut.json.susAutorizacao, "ABC123");
  assert.equal((await send("PUT", `/api/admin/appointments/${appt.json.appointment.id}/payer`, { contractId: prefId, susAutorizacao: "12345678901234" })).status, 400);
  await nota(S.pac, S.prof2, { appointmentId: appt.json.appointment.id, cidCode: "" });
  await A.db.run("UPDATE clinical_notes SET created_at = '2026-06-20T13:00:00.000Z', encounter_at = '2026-06-20T13:00:00.000Z' WHERE appointment_id = ?", [appt.json.appointment.id]);

  const gen = await send("POST", "/api/admin/sus/bpa/remessas", { competencia: COMP, contrato: prefId });
  assert.equal(gen.status, 201, JSON.stringify(gen.json));
  assert.equal(gen.json.remessa.versao, 1, "a prefeitura tem a própria sequência de versões");
  assert.match(gen.json.remessa.fileName, /MONTES-CLAROS\.txt$/);
  const file = (await baixar(`/api/admin/sus/bpa/remessas/${gen.json.remessa.id}/arquivo`)).buf.toString("latin1").split("\r\n");
  assert.ok(file[0].includes("SECRETARIA DE SAUDE DE MONTES CLAROS"), "destino da prefeitura no cabeçalho");
  assert.ok(file.some((l) => l.startsWith("03") && l.includes("ABC123")), "nº da autorização na linha do atendimento");
  assert.ok(!file.some((l) => l.toUpperCase().includes("PACIENTE PARTICULAR BPA")));
  assert.equal((await send("POST", "/api/admin/sus/bpa/remessas", { competencia: COMP, contrato: ctB.json.contract.id })).status, 404);
});

test("exportação da clínica leva as tabelas e o arquivo do BPA; a de B não leva nada de A", async () => {
  const { montarPacote } = await import("../server/lgpd/exportacao.mjs");
  const { lerZip } = await import("../server/lgpd/zip.mjs");
  const zip = lerZip((await montarPacote(A.db, A.storage, { clinicId: "cli_bpa", exportId: "exp_bpa" })).buf);
  const nomes = [...zip.keys()];
  assert.ok(nomes.some((n) => n.includes("bpa_remessas")), nomes.join(","));
  assert.ok(nomes.some((n) => n.startsWith("arquivos/bpa/")), nomes.join(","));
  const zipB = lerZip((await montarPacote(A.db, A.storage, { clinicId: "cli_bpa_b", exportId: "exp_bpa_b" })).buf);
  assert.ok(![...zipB.keys()].some((n) => n.startsWith("arquivos/bpa/")));
});
