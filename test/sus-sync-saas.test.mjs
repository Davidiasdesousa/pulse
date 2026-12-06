// Revisao M11 (filas, I-1): no SaaS a base SUS e da plataforma. A clinica so pede `source: auto`
// (sem `filename` nem `force`), e um pedido por 6 h entra na fila, somando todas as clinicas; o
// superadmin (dono da plataforma, com motivo e auditoria) forca a sincronizacao que quiser.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { subirApp } from "./helpers/plataforma.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-sus-saas-"));
const datasusDir = path.join(tmp, "datasus");
fs.mkdirSync(datasusDir, { recursive: true });

let A, dono, suporte, cA, cB;
const saasAntes = process.env.PULSO_SAAS;

before(async () => {
  // Papel api: ninguem consome, entao o job fica na fila e os pedidos se encontram.
  A = await subirApp("sus-saas", { role: "api", susDbPath: path.join(tmp, "sus.sqlite"), datasusDir });
  dono = await A.superadmin("dono-sus@pulso.app", "owner");
  suporte = await A.superadmin("suporte-sus@pulso.app", "support");
  const ua = await A.criarUsuario("a@sus.com");
  await A.criarClinicaComDono("cli_sus_a", ua, { accountId: "acc_sus_a" });
  const ub = await A.criarUsuario("b@sus.com");
  await A.criarClinicaComDono("cli_sus_b", ub, { accountId: "acc_sus_b" });
  cA = await A.login("a@sus.com");
  cB = await A.login("b@sus.com");
  process.env.PULSO_SAAS = "1";
});

after(async () => {
  if (saasAntes === undefined) delete process.env.PULSO_SAAS;
  else process.env.PULSO_SAAS = saasAntes;
  await A?.fechar();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const jobsDoSync = () => A.db.all("SELECT id::text AS id, state, data, created_on FROM pgboss.job WHERE name = ? ORDER BY created_on", [QUEUES.SUS_SYNC]);
const idDoTicket = (t) => String(t).slice(0, String(t).lastIndexOf("."));

test("clinica no SaaS: so auto (filename e force ignorados) e um pedido por 6 h para todas as clinicas", async () => {
  await A.db.run("DELETE FROM pgboss.job WHERE name = ?", [QUEUES.SUS_SYNC]);
  const r1 = await A.http("POST", "/api/admin/sus/sync", { cookie: cA, body: { source: "ftp", filename: "BDSIA202001a.exe", force: true } });
  assert.equal(r1.status, 202, JSON.stringify(r1.json));
  assert.equal(r1.json.reused, false);
  let jobs = await jobsDoSync();
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].data, { filename: null, source: "auto", force: false });

  // Outra clinica, logo depois: recebe o mesmo job (ticket proprio) e nada novo entra.
  const r2 = await A.http("POST", "/api/admin/sus/sync", { cookie: cB, body: { source: "ftp", force: true } });
  assert.equal(r2.status, 202);
  assert.equal(r2.json.reused, true);
  assert.equal(idDoTicket(r2.json.jobId), idDoTicket(r1.json.jobId));
  assert.ok(r2.json.nextAllowedAt);

  // O job terminou (feito ou falhou): dentro das 6 h o pedido devolve o resultado, sem enfileirar.
  await A.db.run("UPDATE pgboss.job SET state = 'completed', completed_on = now(), output = ?::jsonb WHERE id = ?::uuid", [JSON.stringify({ skipped: true }), jobs[0].id]);
  const r3 = await A.http("POST", "/api/admin/sus/sync", { cookie: cA, body: {} });
  assert.equal(r3.status, 202);
  assert.equal(r3.json.status, "done");
  assert.equal(r3.json.reused, true);
  assert.equal((await jobsDoSync()).length, 1);
  // O ticket abre o andamento na clinica que pediu.
  const st = await A.http("GET", `/api/admin/sus/sync/${r3.json.jobId}`, { cookie: cA });
  assert.equal(st.status, 200);
  assert.equal(st.json.status, "done");

  // Passadas as 6 h, entra um pedido novo.
  await A.db.run("UPDATE pgboss.job SET created_on = now() - interval '7 hours' WHERE id = ?::uuid", [jobs[0].id]);
  const r4 = await A.http("POST", "/api/admin/sus/sync", { cookie: cB, body: { filename: "BDSIA202002a.exe" } });
  assert.equal(r4.status, 202);
  assert.equal(r4.json.reused, false);
  jobs = await jobsDoSync();
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs[1].data, { filename: null, source: "auto", force: false });
});

test("pedidos simultaneos de varias clinicas viram um job so", async () => {
  await A.db.run("DELETE FROM pgboss.job WHERE name = ?", [QUEUES.SUS_SYNC]);
  const rs = await Promise.all([cA, cB, cA, cB, cA, cB].map((cookie) => A.http("POST", "/api/admin/sus/sync", { cookie, body: {} })));
  assert.deepEqual(rs.map((r) => r.status), [202, 202, 202, 202, 202, 202]);
  assert.equal(new Set(rs.map((r) => idDoTicket(r.json.jobId))).size, 1);
  assert.equal((await jobsDoSync()).length, 1);
});

test("superadmin: forcar a sincronizacao exige o dono da plataforma e o motivo, aceita filename/force e audita", async () => {
  await A.db.run("DELETE FROM pgboss.job WHERE name = ?", [QUEUES.SUS_SYNC]);
  const url = "/api/platform/sus/sync";
  assert.equal((await A.http("POST", url, { cookie: cA, body: { reason: "teste" } })).status, 403);
  assert.equal((await A.http("POST", url, { cookie: suporte.cookie, body: { reason: "teste" } })).status, 403);
  assert.equal((await A.http("POST", url, { cookie: dono.cookie, body: {} })).status, 400);
  const invalido = await A.http("POST", url, { cookie: dono.cookie, body: { reason: "pacote", filename: "../../etc/passwd" } });
  assert.equal(invalido.status, 400);
  assert.equal(invalido.json.code, "INVALID_FILENAME");

  const r = await A.http("POST", url, { cookie: dono.cookie, body: { reason: "tabela de dezembro saiu", filename: "BDSIA202611a.exe", source: "ftp", force: true } });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  assert.ok(r.json.jobId);
  const jobs = await jobsDoSync();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, r.json.jobId);
  assert.deepEqual(jobs[0].data, { filename: "BDSIA202611a.exe", source: "ftp", force: true });
  const aud = await A.db.one("SELECT * FROM platform_audit WHERE action = 'sus.sync' ORDER BY created_at DESC LIMIT 1");
  assert.equal(aud.reason, "tabela de dezembro saiu");
  assert.equal(aud.admin_user_id, dono.userId);
  assert.equal(JSON.parse(aud.meta_json).jobId, r.json.jobId);

  // A clinica, dentro da janela, cai no job da plataforma.
  const c = await A.http("POST", "/api/admin/sus/sync", { cookie: cA, body: {} });
  assert.equal(c.status, 202);
  assert.equal(idDoTicket(c.json.jobId), r.json.jobId);

  // O andamento pelo superadmin.
  const st = await A.http("GET", `${url}/${r.json.jobId}`, { cookie: dono.cookie });
  assert.equal(st.status, 200);
  assert.equal(st.json.status, "queued");
  assert.equal((await A.http("GET", `${url}/00000000-0000-0000-0000-000000000000`, { cookie: dono.cookie })).status, 404);
});
