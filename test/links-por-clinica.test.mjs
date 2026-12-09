// M8-T4: publicOriginFor(clinic). Com PULSO_ROOT_DOMAIN, os links que vao para o paciente
// (confirmar, triagem, proposta, ICS, TV, site, mensagens) usam o dominio proprio ativo da
// clinica, senao <slug>.<raiz>; nunca o Host do pedido. E-mails da conta seguem no app.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { publicOriginFor, publicOriginsFor } from "../server/origens.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_ROOT_DOMAIN = "localhost";
process.env.PULSO_PUBLIC_URL = "http://app.localhost:4320";
const APP = "app.localhost:4320";

let A, donaA, donaB;
const ids = {};
before(async () => {
  A = await subirApp("links-clinica", { hostPadrao: APP });
  const ua = await A.criarUsuario("dona-a@links.com");
  const ub = await A.criarUsuario("dona-b@links.com");
  await A.criarClinicaComDono("cli_lk_a", ua);
  await A.criarClinicaComDono("cli_lk_b", ub);
  const horas = JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, { enabled: true, start: "08:00", end: "19:00", lunchStart: "", lunchEnd: "" }])));
  await A.db.run("UPDATE clinics SET slug = 'clinica-a', opening_hours_json = ? WHERE id = 'cli_lk_a'", [horas]);
  await A.db.run("UPDATE clinics SET slug = 'clinica-b' WHERE id = 'cli_lk_b'");
  const agora = new Date().toISOString();
  // B tem dois dominios ativos e roteados (vale o verificado primeiro), um ativo ainda sem o router
  // no Traefik (verificado antes de todos, mas nao vale ate o sync; revisao M8, I-2) e um pendente.
  await A.db.run(
    `INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, verified_at, routed_at, created_at, updated_at) VALUES
       ('www.clinicab.com.br', 'cli_lk_b', 'active', 't1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:10:00.000Z', ?, ?),
       ('outro-b.com.br', 'cli_lk_b', 'active', 't2', '2026-12-05T00:00:00.000Z', '2026-12-05T00:10:00.000Z', ?, ?),
       ('ainda-sem-router-b.com.br', 'cli_lk_b', 'active', 't4', '2026-11-01T00:00:00.000Z', NULL, ?, ?),
       ('pendente-b.com.br', 'cli_lk_b', 'pending', 't3', NULL, NULL, ?, ?)`,
    [agora, agora, agora, agora, agora, agora, agora, agora],
  );
  donaA = await A.login("dona-a@links.com");
  donaB = await A.login("dona-b@links.com");
  for (const [lado, cookie] of [["a", donaA], ["b", donaB]]) {
    const ok = async (m, url, body) => {
      const r = await A.http(m, url, { cookie, body });
      assert.ok(r.status < 300, `${m} ${url}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
      return r.json;
    };
    const prof = await ok("POST", "/api/admin/studio/professionals", { name: `Dra ${lado}`, role: "Clinica", cboCode: "2251-25" });
    const svc = await ok("POST", "/api/admin/studio/services", { name: `Consulta ${lado}`, priceCents: 20000, durationMin: 30 });
    const pac = await ok("POST", "/api/admin/patients", { name: `Paciente ${lado}`, phone: `1199999000${lado === "a" ? 1 : 2}` });
    const apt = await ok("POST", "/api/admin/appointments", { patientId: pac.patient.id, professionalId: prof.professional.id, serviceId: svc.service.id, startsAt: "2030-03-05T10:00:00-03:00" });
    ids[lado] = { prof: prof.professional.id, svc: svc.service.id, pac: pac.patient.id, apt: apt.appointment.id, aptJson: apt.appointment };
  }
});
after(async () => {
  await A?.fechar();
});

test("publicOriginFor: dominio proprio ativo e roteado (o verificado primeiro), senao <slug>.<raiz>; pendente e sem router nao contam", async () => {
  assert.equal(await publicOriginFor(A.db, { id: "cli_lk_a", slug: "clinica-a" }), "http://clinica-a.localhost:4320");
  assert.equal(await publicOriginFor(A.db, "cli_lk_a"), "http://clinica-a.localhost:4320");
  assert.equal(await publicOriginFor(A.db, "cli_lk_b"), "http://www.clinicab.com.br:4320");
  const mapa = await publicOriginsFor(A.db, [{ id: "cli_lk_a" }, { id: "cli_lk_b", slug: "clinica-b" }]);
  assert.deepEqual(Object.fromEntries(mapa), { cli_lk_a: "http://clinica-a.localhost:4320", cli_lk_b: "http://www.clinicab.com.br:4320" });
  // Sem a raiz: a origem de sempre (PULSO_PUBLIC_URL).
  assert.equal(await publicOriginFor(A.db, "cli_lk_b", { env: { PULSO_PUBLIC_URL: "https://pulso.exemplo.com" } }), "https://pulso.exemplo.com");
});

test("painel: confirmar e triagem da agenda saem no site de cada clinica, mesmo com Host/X-Forwarded-Host forjado", async () => {
  assert.match(ids.a.aptJson.confirmUrl, /^http:\/\/clinica-a\.localhost:4320\/confirmar\//);
  assert.match(ids.b.aptJson.confirmUrl, /^http:\/\/www\.clinicab\.com\.br:4320\/confirmar\//);
  assert.match(ids.b.aptJson.triageUrl, /^http:\/\/www\.clinicab\.com\.br:4320\/triagem\//);
  const r = await A.http("GET", `/api/admin/appointments/${ids.a.apt}`, { cookie: donaA, headers: { "X-Forwarded-Host": "evil.com" } });
  assert.match(r.json.appointment.confirmUrl, /^http:\/\/clinica-a\.localhost:4320\//);
});

test("estudio e Modo Agencia: site, agendamento e TV no host da clinica; o site e a raiz do host", async () => {
  const st = await A.http("GET", "/api/admin/studio", { cookie: donaB });
  assert.equal(st.status, 200, JSON.stringify(st.json).slice(0, 200));
  const urls = st.json.clinic.urls;
  assert.equal(urls.landingUrl, "http://www.clinicab.com.br:4320/");
  assert.equal(urls.tvUrl, "http://www.clinicab.com.br:4320/tv/clinica-b");
  const tv = await A.http("GET", "/api/admin/tv/chave", { cookie: donaA });
  assert.match(tv.json.url, /^http:\/\/clinica-a\.localhost:4320\/tv\/clinica-a\?k=/);
});

test("agendamento pelo site da clinica: confirm_url e triage_url no host dela; o ICS tambem", async () => {
  const host = "clinica-a.localhost:4320";
  const slots = await A.http("GET", `/api/public/clinic/clinica-a/slots?days=14&serviceId=${ids.a.svc}`, { host });
  assert.equal(slots.status, 200);
  const slot = slots.json.firstAvailable;
  assert.ok(slot, "ha horario livre");
  const book = await A.http("POST", "/api/public/clinic/clinica-a/book", {
    host,
    headers: { Origin: "http://clinica-a.localhost:4320", "X-Forwarded-Host": "evil.com" },
    body: { name: "Maria da Silva", phone: "11988887777", serviceId: ids.a.svc, professionalId: slot.professionalId, startsAt: slot.startsAt, pagarNaClinica: true },
  });
  assert.equal(book.status, 201, JSON.stringify(book.json).slice(0, 300));
  const txt = JSON.stringify(book.json);
  // Na resposta os links sao relativos (o paciente ja esta no host da clinica); nada do Host forjado.
  assert.equal(book.json.links.confirmUrl, `/confirmar/${book.json.appointment.confirmToken}`);
  assert.doesNotMatch(txt, /evil\.com|app\.localhost/);
  const token = book.json.appointment.confirmToken;
  // A agenda da equipe mostra o link completo no host da clinica.
  const ag = await A.http("GET", `/api/admin/appointments/${book.json.appointment.id}`, { cookie: donaA });
  assert.equal(ag.json.appointment.confirmUrl, `http://clinica-a.localhost:4320/confirmar/${token}`);
  const ics = await A.http("GET", `/api/public/appointment/${token}/ics`, { host });
  assert.equal(ics.status, 200);
  assert.match(ics.json._texto, /http:\/\/clinica-a\.localhost:4320\/confirmar\//);
});

test("e-mails da conta seguem com a origem do app; nada de origemPublica no servidor", async () => {
  const { origemDoApp } = await import("../server/security.mjs");
  assert.equal(await origemDoApp(A.db), "http://app.localhost:4320");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const achados = [];
  const varrer = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) varrer(p);
      else if (/\.m?js$/.test(e.name) && fs.readFileSync(p, "utf8").includes("origemPublica")) achados.push(p);
    }
  };
  varrer(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "server"));
  assert.deepEqual(achados, []);
});
