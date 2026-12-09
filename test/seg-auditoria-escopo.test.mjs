// Frente SEG (porte do projeto original): trilha de auditoria encadeada por clinica (hash SHA-256,
// trava `audit-seq`, UPDATE recusado no banco) e escopo do profissional ('own').
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { AUDIT_GENESIS_HASH, computeAuditEntryHash, verifyAuditChain } from "../server/auditoria-cadeia.mjs";
import { audit } from "../server/security.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

/** @type {Awaited<ReturnType<typeof subirApp>>} */
let A;
const C = {};

before(async () => {
  A = await subirApp("seg-auditoria");
  C.donoA = await A.criarUsuario("dono-a@aud.test");
  await A.criarClinicaComDono("cli_aud_a", C.donoA);
  C.donoB = await A.criarUsuario("dono-b@aud.test");
  await A.criarClinicaComDono("cli_aud_b", C.donoB);
  C.cA = await A.login("dono-a@aud.test");
  C.cB = await A.login("dono-b@aud.test");
});
after(async () => {
  await A?.fechar();
});

const req = (clinicId) => ({ method: "POST", originalUrl: "/teste", headers: {}, ip: "127.0.0.1", clinic: { id: clinicId } });

test("cadeia por clinica: seq sem buraco, hash encadeado e verificacao so da clinica", async () => {
  // Gravacoes em paralelo na mesma clinica: a trava da numeros unicos e seguidos.
  await Promise.all(Array.from({ length: 25 }, (_, i) => audit(A.db, req("cli_aud_a"), "teste.paralelo", { meta: { i } })));
  await audit(A.db, req("cli_aud_b"), "teste.b", { meta: { marca: "MARCA_B_aud" } });

  const linhas = await A.db.all("SELECT * FROM audit_log WHERE clinic_id = 'cli_aud_a' AND seq IS NOT NULL ORDER BY seq");
  assert.ok(linhas.length >= 25);
  linhas.forEach((l, i) => assert.equal(Number(l.seq), i + 1, "seq seguido a partir de 1"));
  assert.equal(linhas[0].prev_hash, AUDIT_GENESIS_HASH);
  for (let i = 1; i < linhas.length; i++) assert.equal(linhas[i].prev_hash, linhas[i - 1].entry_hash);
  for (const l of linhas) assert.equal(computeAuditEntryHash(l), l.entry_hash);

  const vA = await verifyAuditChain(A.db, { clinicId: "cli_aud_a" });
  assert.equal(vA.valid, true, JSON.stringify(vA.brokenAt));
  assert.equal(vA.totalEntries, linhas.length);
  assert.equal(vA.immutableTriggersActive, true);
  const vB = await verifyAuditChain(A.db, { clinicId: "cli_aud_b" });
  assert.equal(vB.valid, true);
  assert.ok(vB.totalEntries < vA.totalEntries, "a cadeia de B nao conta as linhas de A");

  // Pela rota (so a gestao, so a clinica do pedido).
  const r = await A.http("GET", "/api/admin/audit-logs/verify", { cookie: C.cA });
  assert.equal(r.status, 200);
  assert.equal(r.json.valid, true);
  const lista = await A.http("GET", "/api/admin/audit-logs?limit=200", { cookie: C.cA });
  assert.equal(lista.status, 200);
  assert.ok(lista.json.items.length > 0);
  assert.ok(!JSON.stringify(lista.json).includes("MARCA_B_aud"), "nada da clinica B");
  assert.ok(lista.json.items.every((it) => it.seq === null || Number.isInteger(it.seq)));
  assert.equal(lista.json.chainHead.seq, (await verifyAuditChain(A.db, { clinicId: "cli_aud_a" })).headSeq);
  const filtrada = await A.http("GET", "/api/admin/audit-logs?action=teste.paralelo&limit=5&offset=5", { cookie: C.cA });
  assert.equal(filtrada.json.items.length, 5);
  assert.ok(filtrada.json.items.every((it) => it.action === "teste.paralelo"));
  assert.equal(filtrada.json.total, 25);
  // X-Clinic-Id de outra clinica: 403 (A nao e membro de B).
  assert.equal((await A.http("GET", "/api/admin/audit-logs", { cookie: C.cA, headers: { "X-Clinic-Id": "cli_aud_b" } })).status, 403);
});

test("trilha imutavel: UPDATE recusado no banco; apagar uma linha do meio quebra a cadeia", async () => {
  const alvo = await A.db.one("SELECT id, seq FROM audit_log WHERE clinic_id = 'cli_aud_a' AND seq = 3");
  await assert.rejects(A.db.run("UPDATE audit_log SET action = 'adulterado' WHERE id = ?", [alvo.id]), /AUDIT_LOG_IMMUTABLE/);
  await A.db.run("DELETE FROM audit_log WHERE id = ?", [alvo.id]);
  const v = await verifyAuditChain(A.db, { clinicId: "cli_aud_a" });
  assert.equal(v.valid, false);
  assert.equal(v.brokenAt.reason, "SEQ_GAP");
  assert.equal(v.brokenAt.expectedSeq, 3);
  // B segue integra.
  assert.equal((await verifyAuditChain(A.db, { clinicId: "cli_aud_b" })).valid, true);
});

test("audit-logs e verify: so a gestao; linha fora da cadeia (antiga) e contada a parte", async () => {
  const prof = await A.criarUsuario("prof@aud.test");
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, created_at) VALUES (?, 'cli_aud_b', 'atendente', 'profissional', ?)", [prof, new Date().toISOString()]);
  const cProf = await A.login("prof@aud.test");
  assert.equal((await A.http("GET", "/api/admin/audit-logs", { cookie: cProf, headers: { "X-Clinic-Id": "cli_aud_b" } })).status, 403);
  assert.equal((await A.http("GET", "/api/admin/audit-logs/verify", { cookie: cProf, headers: { "X-Clinic-Id": "cli_aud_b" } })).status, 403);
  await A.db.run("INSERT INTO audit_log (id, clinic_id, action, created_at) VALUES ('aud_legado_b', 'cli_aud_b', 'legado', ?)", [new Date().toISOString()]);
  const v = await A.http("GET", "/api/admin/audit-logs/verify", { cookie: C.cB });
  assert.equal(v.json.valid, true);
  assert.equal(v.json.unchainedEntries, 1);
});

test("escrita no painel registra os nomes dos campos, nunca os valores nem campo de senha", async () => {
  const r = await A.http("POST", "/api/admin/patients", { cookie: C.cA, body: { name: "Paciente Campos", phone: "11988887777", password: "nao-deveria" } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  // A trilha do painel grava no fim da resposta (res.on("finish")): espera a linha aparecer.
  let linha;
  for (let i = 0; i < 50 && !linha; i++) {
    linha = await A.db.one("SELECT meta_json FROM audit_log WHERE clinic_id = 'cli_aud_a' AND action = 'admin.write' AND path = '/api/admin/patients' ORDER BY seq DESC LIMIT 1");
    if (!linha) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(linha, "linha da escrita na trilha");
  const meta = JSON.parse(linha.meta_json);
  assert.ok(meta.changedFields.includes("name") && meta.changedFields.includes("phone"));
  assert.ok(!meta.changedFields.includes("password"));
  assert.ok(!linha.meta_json.includes("11988887777"));
});

test("escopo 'own': o profissional ve so a propria carteira e agenda; a gestao ve tudo", async () => {
  const ctx = { cookie: C.cA };
  const profX = (await A.http("POST", "/api/admin/studio/professionals", { ...ctx, body: { name: "Dra X", role: "Clinica", cboCode: "2251-25" } })).json.professional.id;
  const profY = (await A.http("POST", "/api/admin/studio/professionals", { ...ctx, body: { name: "Dr Y", role: "Clinico", cboCode: "2251-25" } })).json.professional.id;
  const pX = (await A.http("POST", "/api/admin/patients", { ...ctx, body: { name: "Paciente da X", phone: "11977776666" } })).json.patient.id;
  const pY = (await A.http("POST", "/api/admin/patients", { ...ctx, body: { name: "Paciente do Y", phone: "11966665555" } })).json.patient.id;
  const agX = await A.http("POST", "/api/admin/appointments", { ...ctx, body: { patientId: pX, professionalId: profX, startsAt: "2030-04-01T10:00:00-03:00", allowOverlap: true } });
  assert.ok([200, 201].includes(agX.status), JSON.stringify(agX.json));
  const agY = await A.http("POST", "/api/admin/appointments", { ...ctx, body: { patientId: pY, professionalId: profY, startsAt: "2030-04-01T11:00:00-03:00", allowOverlap: true } });
  assert.ok([200, 201].includes(agY.status), JSON.stringify(agY.json));

  const userX = await A.criarUsuario("dra-x@aud.test");
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, professional_id, created_at) VALUES (?, 'cli_aud_a', 'atendente', 'profissional', ?, ?)", [userX, profX, new Date().toISOString()]);
  const cX = await A.login("dra-x@aud.test");
  const h = { "X-Clinic-Id": "cli_aud_a" };

  // Padrao 'clinic': ve os dois.
  assert.equal((await A.http("GET", `/api/admin/patients/${pY}`, { cookie: cX, headers: h })).status, 200);

  // So a gestao muda o escopo; valor invalido 400.
  assert.equal((await A.http("PATCH", "/api/admin/clinic/visibility", { cookie: cX, headers: h, body: { professionalScope: "own" } })).status, 403);
  assert.equal((await A.http("PATCH", "/api/admin/clinic/visibility", { ...ctx, body: { professionalScope: "tudo" } })).status, 400);
  const vis = await A.http("PATCH", "/api/admin/clinic/visibility", { ...ctx, body: { professionalScope: "own" } });
  assert.deepEqual(vis.json, { professionalScope: "own" });

  const lista = await A.http("GET", "/api/admin/patients", { cookie: cX, headers: h });
  assert.equal(lista.status, 200);
  const ids = JSON.stringify(lista.json);
  assert.ok(ids.includes(pX) && !ids.includes(pY), "lista so com o paciente da X");
  const fora = await A.http("GET", `/api/admin/patients/${pY}`, { cookie: cX, headers: h });
  assert.equal(fora.status, 403);
  assert.equal(fora.json.code, "PROFESSIONAL_SCOPE_RESTRICTED");
  assert.equal((await A.http("GET", `/api/admin/patients/${pX}`, { cookie: cX, headers: h })).status, 200);
  assert.equal((await A.http("POST", `/api/admin/patients/${pY}/notes`, { cookie: cX, headers: h, body: { content: "evolucao" } })).status, 403);

  const agenda = await A.http("GET", "/api/admin/appointments?from=2030-03-30&to=2030-04-03", { cookie: cX, headers: h });
  assert.equal(agenda.status, 200);
  const ag = JSON.stringify(agenda.json);
  assert.ok(ag.includes(agX.json.appointment.id) && !ag.includes(agY.json.appointment.id));
  assert.equal((await A.http("GET", `/api/admin/appointments/${agY.json.appointment.id}`, { cookie: cX, headers: h })).status, 403);
  assert.equal((await A.http("GET", `/api/admin/appointments/${agX.json.appointment.id}`, { cookie: cX, headers: h })).status, 200);

  // A gestao continua vendo tudo.
  const todos = JSON.stringify((await A.http("GET", "/api/admin/patients", ctx)).json);
  assert.ok(todos.includes(pX) && todos.includes(pY));
  const negado = await A.db.one("SELECT 1 AS ok FROM audit_log WHERE clinic_id = 'cli_aud_a' AND action = 'patient.read_denied_scope' AND user_id = ?", [userX]);
  assert.ok(negado, "negacao na trilha");

  // [integracao] Rotas novas da PRONT e o exame: a mesma carteira. A quebra de vidro libera.
  for (const [metodo, url, body] of [
    ["GET", `/api/admin/patients/${pY}/consents`],
    ["POST", `/api/admin/patients/${pY}/consents`, { category: "privacy_notice", status: "granted" }],
    ["POST", `/api/admin/patients/${pY}/allergies`, { substance: "Dipirona" }],
    ["POST", `/api/admin/patients/${pY}/medications`, { name: "Losartana" }],
  ]) {
    const r = await A.http(metodo, url, { cookie: cX, headers: h, body });
    assert.equal(r.status, 403, `${metodo} ${url}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, "PROFESSIONAL_SCOPE_RESTRICTED");
  }
  assert.equal((await A.http("GET", `/api/admin/patients/${pX}/consents`, { cookie: cX, headers: h })).status, 200, "a propria carteira continua");
  const bg = await A.http("POST", `/api/admin/patients/${pY}/break-glass`, { cookie: cX, headers: h, body: { reason: "Paciente em atendimento de urgencia", durationHours: 1 } });
  assert.equal(bg.status, 201, JSON.stringify(bg.json));
  assert.equal((await A.http("GET", `/api/admin/patients/${pY}/consents`, { cookie: cX, headers: h })).status, 200, "liberado pela quebra de vidro");
  assert.equal((await A.http("GET", `/api/admin/patients/${pY}`, { cookie: cX, headers: h })).status, 200);
});
