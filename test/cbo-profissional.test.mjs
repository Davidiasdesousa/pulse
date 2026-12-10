// [upstream-sus] CBO obrigatório e dados do profissional (porte do projeto original: o teste de
// "Cadastro profissional" de scripts/run-tests.mjs do original, em node:test sobre o Postgres).
// O CBO vem da lista liberada (médicos, dentistas, fisioterapeutas) e decide a ficha do
// prontuário (specialty_key). Vale no Estúdio, no cadastro de funcionário com Consultório e no
// "eu também atendo" do primeiro acesso.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { cboInfo, formatCbo, isAllowedCbo, listarCbosLiberados, normalizeCbo, specialtyFromCbo } from "../server/cbo.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

let A, cookie, cookieB;
const H = () => ({ cookie, headers: { "X-Clinic-Id": "cli_cbo" } });
const post = (url, body) => A.http("POST", url, { ...H(), body });
const put = (url, body) => A.http("PUT", url, { ...H(), body });
const prof = (id) => A.db.one("SELECT * FROM professionals WHERE id = ?", [id]);
const contar = async () => (await A.db.one("SELECT COUNT(*) AS n FROM professionals WHERE clinic_id = 'cli_cbo'")).n;

before(async () => {
  A = await subirApp("cbo");
  const dona = await A.criarUsuario("dona@cbo.test");
  await A.criarClinicaComDono("cli_cbo", dona, { accountId: "acc_cbo" });
  await A.db.run("UPDATE accounts SET plan_id = 'agencia' WHERE id = 'acc_cbo'");
  cookie = await A.login("dona@cbo.test");
  const outra = await A.criarUsuario("dona@cbo-b.test");
  await A.criarClinicaComDono("cli_cbo_b", outra, { accountId: "acc_cbo_b" });
  await A.db.run("UPDATE accounts SET plan_id = 'agencia' WHERE id = 'acc_cbo_b'");
  cookieB = await A.login("dona@cbo-b.test");
});
after(async () => {
  await A?.fechar();
});

test("cbo.mjs: normaliza, formata, libera só médicos/dentistas/fisios e tira a ficha do prontuário", () => {
  assert.equal(normalizeCbo("2251-25"), "225125");
  assert.equal(normalizeCbo("2232b1"), "2232B1", "CBO do SUS com letra");
  assert.equal(normalizeCbo("12"), "");
  assert.equal(formatCbo("225125"), "2251-25");
  assert.equal(isAllowedCbo("2251-25"), true);
  assert.equal(isAllowedCbo("2235-05"), false, "enfermeiro ainda não entra");
  assert.equal(specialtyFromCbo("2232-08"), "odontologia");
  assert.equal(specialtyFromCbo("2236-05"), "fisioterapia");
  assert.equal(specialtyFromCbo("2251-20"), "cardiologia");
  assert.equal(specialtyFromCbo("2251-25"), "geral");
  assert.equal(cboInfo("2232-08").conselho, "CRO");
  const grupos = listarCbosLiberados();
  assert.deepEqual(grupos.map((g) => g.id), ["medico", "dentista", "fisio"]);
  assert.equal(grupos.reduce((n, g) => n + g.cbos.length, 0), 98);
});

test("GET /cbos: a lista liberada por grupo", async () => {
  const r = await A.http("GET", "/api/admin/cbos", H());
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.grupos.map((g) => g.id), ["medico", "dentista", "fisio"]);
  assert.ok(r.json.grupos[1].cbos.some((c) => c.codigo === "2232B1"));
});

test("Estúdio: profissional novo exige CBO da lista; a ficha sai do CBO; editar sem CBO não barra", async () => {
  const sem = await post("/api/admin/studio/professionals", { name: "Dra. Sem CBO" });
  assert.equal(sem.status, 400);
  assert.equal(sem.json.code, "CBO_REQUIRED");
  assert.equal((await post("/api/admin/studio/professionals", { name: "Enf. Fora", cboCode: "2235-05" })).json.code, "CBO_REQUIRED");
  const ok = await post("/api/admin/studio/professionals", { name: "Dra. Dentista", role: "Dentista", cboCode: "223208" });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.equal(ok.json.professional.cboCode, "2232-08");
  assert.equal(ok.json.professional.specialtyKey, "odontologia");
  const id = ok.json.professional.id;
  // Trocar o CBO troca a ficha; CBO fora da lista não entra.
  assert.equal((await put(`/api/admin/studio/professionals/${id}`, { cboCode: "2251-20" })).status, 200);
  assert.equal((await prof(id)).specialty_key, "cardiologia");
  assert.equal((await put(`/api/admin/studio/professionals/${id}`, { cboCode: "3222-05" })).json.code, "CBO_REQUIRED");
  // Cadastro antigo sem CBO continua editável (foto, horário, ativo) sem escolher CBO.
  await A.db.run(
    "INSERT INTO professionals (id, clinic_id, name, role, created_at) VALUES ('prof_antigo', 'cli_cbo', 'Dr. Antigo', 'Clinico', ?)",
    [new Date().toISOString()],
  );
  const antigo = await put("/api/admin/studio/professionals/prof_antigo", { roomName: "Sala 9" });
  assert.equal(antigo.status, 200, JSON.stringify(antigo.json));
  assert.equal(antigo.json.professional.cboCode, "");
});

test("funcionário com Consultório: CBO obrigatório no cadastro novo, documentos validados e sem cadastro solto", async () => {
  const novo = (extra) =>
    post("/api/admin/acessos", {
      name: "Dr. Teste CBO",
      email: `cbo-${Math.random().toString(36).slice(2)}@cbo.test`,
      password: "senha-inicial-forte",
      accesses: ["profissional"],
      ...extra,
    });
  const sem = await novo({});
  assert.equal(sem.status, 400);
  assert.equal(sem.json.code, "CBO_REQUIRED");
  assert.equal((await novo({ cboCode: "2235-05" })).json.code, "CBO_NOT_ALLOWED");
  assert.equal((await novo({ cboCode: "2232-08", cpf: "529.982.247-24" })).json.code, "INVALID_CPF");
  assert.equal((await novo({ cboCode: "2232-08", cns: "700001234567890" })).json.code, "INVALID_CNS");
  assert.equal((await novo({ cboCode: "2232-08", ine: "123" })).json.code, "INVALID_INE");
  assert.equal((await novo({ cboCode: "2232-08", councilUf: "XX" })).json.code, "INVALID_UF");
  const dentista = await novo({ cboCode: "2232-08", cpf: "529.982.247-25", cns: "700 0012 3456 0008", councilUf: "mg", councilNumber: "12345", ine: "0001234567" });
  assert.equal(dentista.status, 201, JSON.stringify(dentista.json));
  const den = await prof(dentista.json.professionalId);
  assert.equal(den.cbo_code, "2232-08");
  assert.equal(den.specialty_key, "odontologia", "abre o odontograma");
  assert.equal(den.council, "CRO", "conselho vem do grupo do CBO");
  assert.equal(den.registry, "CRO-MG 12345");
  assert.equal(den.role, "Cirurgião-dentista clínico geral", "sem especialidade escrita, vale a descrição do CBO");
  assert.equal(den.cpf, "52998224725");
  assert.equal(den.cns, "700001234560008");
  assert.equal(den.ine, "0001234567");
  // CPF repetido em outro profissional: recusa e não deixa cadastro (nem pessoa) solto.
  const antes = await contar();
  const dup = await novo({ cboCode: "2251-25", cpf: "52998224725" });
  assert.equal(dup.status, 400);
  assert.equal(dup.json.code, "DUPLICATE_PROFESSIONAL_DOC");
  assert.equal(await contar(), antes);

  // Editar depois: vira fisioterapeuta, troca a ficha e o conselho.
  const edit = await put(`/api/admin/profissionais/${den.id}/dados`, { cboCode: "2236-05", councilNumber: "99887-F" });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(edit.json.professional.specialtyKey, "fisioterapia");
  assert.equal(edit.json.professional.council, "CREFITO");
  assert.equal(edit.json.professional.registry, "CREFITO-MG 99887-F");
  assert.equal((await put(`/api/admin/profissionais/${den.id}/dados`, { cboCode: "3222-05" })).json.code, "CBO_NOT_ALLOWED");
  const cardio = await put(`/api/admin/profissionais/${den.id}/dados`, { cboCode: "2251-20" });
  assert.equal(cardio.json.professional.specialtyKey, "cardiologia");
  assert.equal(cardio.json.professional.council, "CRM");
  // O contexto do painel (prontuário) lê a ficha nova.
  const ctx = await A.http("GET", "/api/admin/context", H());
  assert.equal(ctx.json.professionals.find((p) => p.id === den.id)?.specialtyKey, "cardiologia");
  await put(`/api/admin/profissionais/${den.id}/dados`, { cboCode: "2236-05" });
  const lista = await A.http("GET", "/api/admin/acessos", H());
  const naLista = lista.json.professionals.find((p) => p.id === den.id);
  assert.equal(naLista.cboDescricao, "Fisioterapeuta geral");
  assert.equal(naLista.cns, "700001234560008");

  // Recepção não mexe em dados de profissional.
  const rec = await post("/api/admin/acessos", { name: "Rui Recepção", email: "rui@cbo.test", password: "senha-bem-forte-123", accesses: ["recepcao"] });
  assert.equal(rec.status, 201);
  assert.equal(rec.json.professionalId, null, "recepção não ganha cadastro na agenda");
  const rui = await A.login("rui@cbo.test");
  const negado = await A.http("PUT", `/api/admin/profissionais/${den.id}/dados`, { cookie: rui, body: { cns: "" } });
  assert.equal(negado.status, 403);

  // Profissional de outra clínica: 404, nada muda.
  const deOutra = await A.http("PUT", `/api/admin/profissionais/${den.id}/dados`, { cookie: cookieB, body: { cns: "" } });
  assert.equal(deOutra.status, 404);
  assert.equal((await prof(den.id)).cns, "700001234560008");
});

test("PUT /acessos/:userId: entrar no Consultório sem cadastro pede o CBO; ligar a um cadastro que existe, não", async () => {
  const r = await post("/api/admin/acessos", { name: "Caio", email: "caio@cbo.test", password: "senha-inicial-forte", accesses: ["recepcao"] });
  assert.equal(r.status, 201);
  const semCbo = await put(`/api/admin/acessos/${r.json.id}`, { accesses: ["profissional"] });
  assert.equal(semCbo.status, 400);
  assert.equal(semCbo.json.code, "CBO_REQUIRED");
  const comCbo = await put(`/api/admin/acessos/${r.json.id}`, { accesses: ["profissional"], cboCode: "2251-25" });
  assert.equal(comCbo.status, 200, JSON.stringify(comCbo.json));
  assert.equal(comCbo.json.professionalCreated, true);
  assert.equal((await prof(comCbo.json.professionalId)).specialty_key, "geral");
  // Já tem o cadastro: mudar as equipes não pede o CBO de novo.
  const depois = await put(`/api/admin/acessos/${r.json.id}`, { accesses: ["profissional", "enfermagem"] });
  assert.equal(depois.status, 200, JSON.stringify(depois.json));
  assert.equal(depois.json.professionalId, comCbo.json.professionalId);
});

test("primeiro acesso: 'eu também atendo' exige CBO e reabre com ele preenchido", async () => {
  const sem = await post("/api/admin/primeiro-acesso/eu-atendo", { funcao: "Pediatra", registro: "CRM-SP 1234" });
  assert.equal(sem.status, 400);
  assert.equal(sem.json.code, "CBO_REQUIRED");
  const eu = await post("/api/admin/primeiro-acesso/eu-atendo", { funcao: "Pediatra", registro: "CRM-SP 1234", cboCode: "2251-24" });
  assert.equal(eu.status, 200, JSON.stringify(eu.json));
  const p = await prof(eu.json.professionalId);
  assert.equal(p.cbo_code, "2251-24");
  assert.equal(p.specialty_key, "geral");
  // Pedir de novo atualiza o mesmo cadastro (não duplica).
  const de2 = await post("/api/admin/primeiro-acesso/eu-atendo", { funcao: "Dentista", registro: "", cboCode: "2232-08" });
  assert.equal(de2.json.professionalId, eu.json.professionalId);
  assert.equal((await prof(eu.json.professionalId)).specialty_key, "odontologia");
  const st = await A.http("GET", "/api/admin/primeiro-acesso?reabrir=1", H());
  assert.equal(st.json.meuProfissional?.cboCode, "2232-08");
});
