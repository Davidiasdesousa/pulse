// M6-T5: Modo Agencia dentro da conta (so o dono da conta cria, clona e remove clinicas).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { hashPassword } from "../server/db.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-agencia-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SAAS = "1";
process.env.PULSO_PUBLIC_URL = "https://app.pulso.test";
process.env.PULSO_SIGNUP_MAX_POR_IP = "200";
delete process.env.PULSO_TURNSTILE_SECRET;

let server, db, base;
let A, B;
before(async () => {
  const created = await createApp({
    db: await dbDeTeste(path.join(tmpDir, "agencia.sqlite")),
    autoSeed: false,
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  db = created.db;
  server = created.app.listen(0, "127.0.0.1");
  server.keepAliveTimeout = 120_000;
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  A = await cadastrar("dono-a@exemplo.com", "Clinica A1");
  B = await cadastrar("dono-b@exemplo.com", "Clinica B1");
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const req = (method, url, cookie, { clinic, body } = {}) =>
  fetch(`${base}${url}`, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie, ...(clinic ? { "X-Clinic-Id": clinic } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

async function cadastrar(email, clinicName) {
  const res = await fetch(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: email, email, password: "senha-bem-forte-123", clinicName }),
  });
  assert.equal(res.status, 201);
  const j = await res.json();
  const clinicId = j.activeClinicId;
  const { account_id: accountId } = await db.one("SELECT account_id FROM clinics WHERE id = ?", [clinicId]);
  return { userId: j.user.id, clinicId, accountId, cookie: res.headers.get("set-cookie").split(";")[0] };
}

/** Usuario sem conta propria, membro da clinica com o papel dado. */
async function membro(email, clinicId, role) {
  const id = `usr_${email.replace(/\W/g, "")}`;
  const now = new Date().toISOString();
  await db.run(
    "INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES (?, ?, ?, ?, 'owner', ?, 1, ?)",
    [id, email, email, hashPassword("senha-do-membro-123"), clinicId, now],
  );
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, ?, ?)", [id, clinicId, role, now]);
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "senha-do-membro-123" }),
  });
  assert.equal(login.status, 200);
  return { userId: id, cookie: login.headers.get("set-cookie").split(";")[0] };
}

const contaDa = async (clinicId) => (await db.one("SELECT account_id FROM clinics WHERE id = ?", [clinicId]))?.account_id;
const clinicasDaConta = async (accountId) => (await db.one("SELECT COUNT(*) AS n FROM clinics WHERE account_id = ?", [accountId])).n;

test("dono da conta A cria e clona clinicas dentro da conta A", async () => {
  const nova = await req("POST", "/api/admin/agency/clinics", A.cookie, { clinic: A.clinicId, body: { name: "A2" } });
  assert.equal(nova.status, 201, await nova.clone().text());
  assert.equal(await contaDa((await nova.json()).clinic.id), A.accountId);

  const clone = await req("POST", "/api/admin/agency/clinics/clone", A.cookie, { clinic: A.clinicId, body: { name: "A3 demo" } });
  assert.equal(clone.status, 201, await clone.clone().text());
  const cj = await clone.json();
  assert.equal(cj.clonedFrom, A.clinicId);
  assert.equal(await contaDa(cj.clinic.id), A.accountId);
});

test("dono da conta A nao cria nem clona clinica na conta B", async () => {
  const antesB = await clinicasDaConta(B.accountId);
  const pedindoB = await req("POST", "/api/admin/agency/clinics", A.cookie, { clinic: A.clinicId, body: { name: "Invasora", accountId: B.accountId } });
  assert.equal(pedindoB.status, 403);
  assert.equal((await pedindoB.json()).code, "ACCOUNT_FORBIDDEN");
  const cloneB = await req("POST", "/api/admin/agency/clinics/clone", A.cookie, { clinic: A.clinicId, body: { name: "Clone invasor", accountId: B.accountId } });
  assert.equal(cloneB.status, 403);
  // Pela clinica de B (sem ser membro): o middleware ja barra.
  assert.equal((await req("POST", "/api/admin/agency/clinics", A.cookie, { clinic: B.clinicId, body: { name: "Invasora 2" } })).status, 403);
  assert.equal(await clinicasDaConta(B.accountId), antesB, "nenhuma clinica nova na conta B");
  assert.equal(await db.one("SELECT id FROM clinics WHERE name IN ('Invasora', 'Clone invasor', 'Invasora 2')"), undefined);
});

test("dono de A que tambem e membro de uma clinica de B cria na propria conta, nunca em B", async () => {
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'admin', ?)", [A.userId, B.clinicId, new Date().toISOString()]);
  const antesB = await clinicasDaConta(B.accountId);
  const nova = await req("POST", "/api/admin/agency/clinics", A.cookie, { clinic: B.clinicId, body: { name: "A pela B" } });
  assert.equal(nova.status, 201);
  assert.equal(await contaDa((await nova.json()).clinic.id), A.accountId);
  assert.equal(await clinicasDaConta(B.accountId), antesB);

  // Clonar a clinica de B (da qual e membro) para a conta A nao vale: a origem cai para uma clinica de A.
  const clone = await req("POST", "/api/admin/agency/clinics/clone", A.cookie, { clinic: A.clinicId, body: { name: "Copia de B", sourceClinicId: B.clinicId } });
  assert.equal(clone.status, 201);
  assert.equal((await clone.json()).clonedFrom, A.clinicId);
});

test("membro que nao e dono da conta recebe 403 ao criar, clonar ou remover", async () => {
  const admin = await membro("admin-b@exemplo.com", B.clinicId, "admin");
  const coDono = await membro("codono-b@exemplo.com", B.clinicId, "owner");
  const antesB = await clinicasDaConta(B.accountId);
  for (const m of [admin, coDono]) {
    const cria = await req("POST", "/api/admin/agency/clinics", m.cookie, { clinic: B.clinicId, body: { name: "Do membro" } });
    assert.equal(cria.status, 403);
    assert.equal((await cria.json()).code, "ACCOUNT_FORBIDDEN");
    const clona = await req("POST", "/api/admin/agency/clinics/clone", m.cookie, { clinic: B.clinicId, body: { name: "Clone do membro" } });
    assert.equal(clona.status, 403);
  }
  // Co-dono da clinica (owner em clinic_members) sem ser dono da conta nao remove a clinica.
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)", [coDono.userId, A.clinicId, new Date().toISOString()]);
  const del = await req("DELETE", `/api/admin/agency/clinics/${B.clinicId}`, coDono.cookie, { clinic: B.clinicId });
  assert.equal(del.status, 403);
  assert.ok(await db.one("SELECT id FROM clinics WHERE id = ?", [B.clinicId]));
  assert.equal(await clinicasDaConta(B.accountId), antesB);

  // O dono da conta B cria normalmente.
  const ok = await req("POST", "/api/admin/agency/clinics", B.cookie, { clinic: B.clinicId, body: { name: "B2" } });
  assert.equal(ok.status, 201);
  assert.equal(await clinicasDaConta(B.accountId), antesB + 1);
});

test("primeiro acesso: quem so tem a clinica de exemplo ganha a propria conta ao criar a clinica", async () => {
  await db.run("UPDATE clinics SET exemplo = 1 WHERE id = ?", [B.clinicId]);
  try {
    const novato = await membro("novato@exemplo.com", B.clinicId, "owner");
    const rs = await Promise.all([
      req("POST", "/api/admin/agency/clinics", novato.cookie, { clinic: B.clinicId, body: { name: "Minha Clinica" } }),
      req("POST", "/api/admin/agency/clinics", novato.cookie, { clinic: B.clinicId, body: { name: "Minha Clinica 2" } }),
    ]);
    assert.deepEqual(rs.map((r) => r.status), [201, 201]);
    const contas = await db.all("SELECT * FROM accounts WHERE owner_user_id = ?", [novato.userId]);
    assert.equal(contas.length, 1, "duas criacoes simultaneas abrem uma conta so");
    assert.equal(contas[0].status, "trial");
    for (const r of rs) assert.equal(await contaDa((await r.json()).clinic.id), contas[0].id);
  } finally {
    await db.run("UPDATE clinics SET exemplo = 0 WHERE id = ?", [B.clinicId]);
  }
});
