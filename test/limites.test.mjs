// M7-T3: limites do plano nos pontos de criacao (um teste por limite) e a corrida no ultimo lugar.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { assertLimit, usoAtual } from "../server/billing/limites.mjs";
import { assertLimit as assertLimitDeContas } from "../server/contas.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

let A, cookie, dona;
const agora = () => new Date().toISOString();
const limites = (l) => A.db.run("UPDATE accounts SET limits_override_json = ? WHERE id = 'acc_lim'", [JSON.stringify(l)]);
const post = (url, body) => A.http("POST", url, { cookie, body });

before(async () => {
  A = await subirApp("limites");
  dona = await A.criarUsuario("dona@limites.com");
  await A.criarClinicaComDono("cli_lim", dona, { accountId: "acc_lim" });
  await A.db.run("UPDATE accounts SET plan_id = 'agencia' WHERE id = 'acc_lim'");
  cookie = await A.login("dona@limites.com");
});
after(async () => {
  await A?.fechar();
});

test("assertLimit da contas.mjs e o real (assinatura (db, accountId, key) para a trilha A)", () => {
  assert.equal(assertLimitDeContas, assertLimit);
  assert.equal(assertLimit.length, 3);
});

test("clinics: o Modo Agencia cria ate o limite; o seguinte (e o clone) da 403 LIMIT_REACHED", async () => {
  await limites({ clinics: 2 });
  const r1 = await post("/api/admin/agency/clinics", { name: "Filial Um" });
  assert.equal(r1.status, 201, JSON.stringify(r1.json));
  const r2 = await post("/api/admin/agency/clinics", { name: "Filial Dois" });
  assert.equal(r2.status, 403);
  assert.equal(r2.json.code, "LIMIT_REACHED");
  const c = await post("/api/admin/agency/clinics/clone", { name: "Clone", sourceClinicId: "cli_lim" });
  assert.equal(c.status, 403, JSON.stringify(c.json));
  assert.equal(c.json.code, "LIMIT_REACHED");
  assert.equal(await usoAtual(A.db, "acc_lim", "clinics"), 2);
  await limites({});
});

test("revisao M7a I2: clone (que grava is_demo = 1) conta no limite de clinicas", async () => {
  const antes = await usoAtual(A.db, "acc_lim", "clinics");
  await limites({ clinics: antes + 1 });
  const out = [];
  for (let i = 0; i < 3; i++) {
    const r = await post("/api/admin/agency/clinics/clone", { name: `Clone ${i}`, sourceClinicId: "cli_lim", cloneSampleData: false });
    out.push(r.status === 201 ? "201" : `${r.status}:${r.json.code}`);
  }
  assert.deepEqual(out, ["201", "403:LIMIT_REACHED", "403:LIMIT_REACHED"]);
  assert.equal(await usoAtual(A.db, "acc_lim", "clinics"), antes + 1, "o clone entrou na conta");
  const real = await post("/api/admin/agency/clinics", { name: "Real depois do clone" });
  assert.equal(real.json.code, "LIMIT_REACHED");
  // O clone com is_demo = 1 viraria a clinica padrao da dona (ORDER BY is_demo DESC) nos testes seguintes.
  await A.db.run("UPDATE clinics SET is_demo = 0 WHERE account_id = 'acc_lim'");
  await limites({});
});

test("professionals: cadastro e reativacao param no limite (soma das clinicas da conta)", async () => {
  const usados = await usoAtual(A.db, "acc_lim", "professionals");
  await limites({ professionals: usados + 1 });
  const p1 = await post("/api/admin/studio/professionals", { name: "Dra. Um", cboCode: "2251-25" });
  assert.equal(p1.status, 201, JSON.stringify(p1.json));
  const p2 = await post("/api/admin/studio/professionals", { name: "Dr. Dois", cboCode: "2251-25" });
  assert.equal(p2.status, 403);
  assert.equal(p2.json.code, "LIMIT_REACHED");
  // Inativo nao conta; reativar conta.
  const inativo = await post("/api/admin/studio/professionals", { name: "Dr. Inativo", active: false, cboCode: "2251-25" });
  assert.equal(inativo.status, 201);
  const re = await A.http("PATCH", `/api/admin/studio/professionals/${inativo.json.professional.id}`, { cookie, body: { active: true } });
  assert.equal(re.status, 403);
  assert.equal(re.json.code, "LIMIT_REACHED");
  await limites({});
});

test("members: pessoa nova para no limite; quem ja e de outra clinica da conta nao conta de novo", async () => {
  const usados = await usoAtual(A.db, "acc_lim", "members");
  await limites({ members: usados + 1 });
  const pessoa = (email) => post("/api/admin/acessos", { name: "Bia", email, password: "senha-bem-forte-123", accesses: ["recepcao"] });
  assert.equal((await pessoa("bia@limites.com")).status, 201);
  const r = await pessoa("caio@limites.com");
  assert.equal(r.status, 403);
  assert.equal(r.json.code, "LIMIT_REACHED");
  const equipe = await post("/api/admin/whatsapp/team/members", { name: "Caio", email: "caio@limites.com", password: "senha-bem-forte-123" });
  assert.equal(equipe.status, 403);
  assert.equal(equipe.json.code, "LIMIT_REACHED");
  // Bia ja e da conta: entra em outra clinica da mesma conta sem gastar lugar.
  await inserirClinica(A.db, { id: "cli_lim_b", accountId: "acc_lim" });
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, 'cli_lim_b', 'owner', ?)", [dona, agora()]);
  const outra = await A.http("POST", "/api/admin/acessos", {
    cookie,
    headers: { "X-Clinic-Id": "cli_lim_b" },
    body: { name: "Bia", email: "bia@limites.com", password: "senha-bem-forte-123", accesses: ["recepcao"] },
  });
  assert.equal(outra.status, 201, JSON.stringify(outra.json));
  await limites({});
});

test("whatsapp_numbers: clinica nova conectando passa do limite; reconectar a mesma nao conta", async () => {
  await limites({ whatsapp_numbers: 1 });
  // Revisao M7a: a linha criada so por abrir a tela (config vazia) nao ocupa numero.
  await A.db.run("INSERT INTO wa_connections (clinic_id, provider, webhook_token, updated_at) VALUES ('cli_lim', 'baileys', 'tok_lim', ?)", [agora()]);
  await A.db.run("INSERT INTO wa_connections (clinic_id, provider, webhook_token, updated_at) VALUES ('cli_lim_b', 'baileys', 'tok_lim_b', ?)", [agora()]);
  assert.equal(await usoAtual(A.db, "acc_lim", "whatsapp_numbers"), 0);
  await A.db.run("UPDATE wa_connections SET provider = 'evolution', config_enc = 'cifrado' WHERE clinic_id = 'cli_lim'");
  assert.equal(await usoAtual(A.db, "acc_lim", "whatsapp_numbers"), 1);
  await assert.doesNotReject(A.db.tx((tx) => assertLimit(tx, "acc_lim", "whatsapp_numbers", { clinicId: "cli_lim" })));
  await assert.rejects(
    A.db.tx((tx) => assertLimit(tx, "acc_lim", "whatsapp_numbers", { clinicId: "cli_lim_b" })),
    (e) => e.status === 403 && e.code === "LIMIT_REACHED" && e.limit === 1 && e.used === 1,
  );
  await limites({});
});

test("storage_mb: anexo que passaria da cota da 403 e o arquivo nao fica no storage", async () => {
  await A.db.run("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES ('pac_lim', 'cli_lim', 'Paciente', '11977776666', ?, ?)", [agora(), agora()]);
  await limites({ storage_mb: 1 });
  const pdf = (kb) => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(kb * 1024, 32)]).toString("base64");
  const anexo = (kb) => post("/api/admin/anexos", { patientId: "pac_lim", title: "Laudo", file: { name: "laudo.pdf", mime: "application/pdf", dataBase64: pdf(kb) } });
  const a1 = await anexo(600);
  assert.equal(a1.status, 201, JSON.stringify(a1.json));
  const a2 = await anexo(600);
  assert.equal(a2.status, 403);
  assert.equal(a2.json.code, "LIMIT_REACHED");
  // Storage da trilha A (M4): o envio recusado pela cota sai do storage (a tx desfez).
  const pasta = path.join(A.tmpDir, "storage", "clinics", "cli_lim", "anexos");
  assert.equal(fs.readdirSync(pasta).length, 1, "so o primeiro arquivo ficou");
  assert.ok((await usoAtual(A.db, "acc_lim", "storage_mb")) >= 600 * 1024);
  await limites({});
});

test("sem limite no plano passa; erro ao ler os direitos nega (503)", async () => {
  // Fora do SaaS, conta sem plano nao tem limite.
  await A.db.run("UPDATE accounts SET plan_id = NULL WHERE id = 'acc_lim'");
  await assert.doesNotReject(assertLimit(A.db, "acc_lim", "clinics", { adicionar: 1000 }));
  await A.db.run("UPDATE accounts SET plan_id = 'agencia' WHERE id = 'acc_lim'");
  await assert.rejects(assertLimit(A.db, "acc_lim", "clinics", { adicionar: 1000 }), (e) => e.code === "LIMIT_REACHED");
  await assert.rejects(assertLimit(A.db, "acc_nao_existe", "clinics"), (e) => e.status === 503 && e.code === "ENTITLEMENTS_UNAVAILABLE");
  await assert.rejects(assertLimit(A.db, "acc_lim", "inventado"));
});

test("corrida no ultimo lugar: 6 cadastros simultaneos de profissional com 1 vaga, so 1 passa", async () => {
  const usados = await usoAtual(A.db, "acc_lim", "professionals");
  await limites({ professionals: usados + 1 });
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => post("/api/admin/studio/professionals", { name: `Corrida ${i}`, cboCode: "2251-25" })));
  const st = rs.map((r) => r.status);
  assert.equal(st.filter((s) => s === 201).length, 1, `status: ${st}`);
  assert.equal(st.filter((s) => s === 403).length, 5, `status: ${st}`);
  assert.equal(await usoAtual(A.db, "acc_lim", "professionals"), usados + 1);
  await limites({});
});
