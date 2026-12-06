// Revisao M6b (Important 1 e 2, Q17): a sessao de suporte e SOMENTE LEITURA, com allowlist
// propria. Varre a pilha inteira de /api/admin com o cookie de suporte: so a allowlist responde
// 2xx, toda escrita da 403 SUPPORT_READ_ONLY, nada clinico vaza e toda requisicao vai para a
// trilha com meta.suporte. Tambem: o link de triagem nao devolve a queixa.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";

let A, dono, cookieSuporte, impId;
const agora = () => new Date().toISOString();
const SEGREDOS = [
  "tenho HIV", "nota-secreta", "alergia-secreta", "queixa-secreta", "nota-agenda", "resultado-secreto", "trg_sonda", "cnf_sonda",
  // Revisao M7a (I3): proposta (token do aceite publico), lancamento, historico de etapas, titulo e risco da consulta.
  "prp_tok_sonda", "proposta-secreta", "lancamento-secreto", "historico-secreto", "titulo-secreto", "risco-secreto",
];
const MOTIVO = "cliente pediu ajuda com a agenda";

// O que o suporte pode ler (GET). Tudo o mais responde 403.
const ALLOW = [
  /^\/api\/admin\/context$/,
  /^\/api\/admin\/appointments(\/[^/]+)?$/,
  /^\/api\/admin\/patients(\/[^/]+)?$/,
  /^\/api\/admin\/studio(\/professionals|\/services)?$/,
  /^\/api\/admin\/clinic-services$/,
  /^\/api\/admin\/whatsapp\/status$/,
];

before(async () => {
  A = await subirApp("suporte-leitura");
  dono = await A.superadmin("sup-leitura@pulso.app", "owner");
  const dona = await A.criarUsuario("dona@leitura.com");
  await A.criarClinicaComDono("cli_c", dona, { accountId: "acc_c" });
  await A.db.run("INSERT INTO professionals (id, clinic_id, name, role, created_at) VALUES ('prof_c','cli_c','Dr C','Clinico',?)", [agora()]);
  await A.db.run(
    `INSERT INTO patients (id, clinic_id, name, phone, notes, allergies, stage_history_json, created_at, updated_at)
     VALUES ('pac_c','cli_c','Paciente C','11999990000','nota-secreta','alergia-secreta',?,?,?)`,
    [JSON.stringify([{ from: null, stage: "lead_site", at: agora(), note: "historico-secreto" }]), agora(), agora()],
  );
  const hoje = agora().slice(0, 10);
  await A.db.run(
    `INSERT INTO appointments (id, clinic_id, patient_id, professional_id, starts_at, ends_at, title, risk, chief_complaint, triage_token, confirm_token, notes, created_at, updated_at)
     VALUES ('apt_c','cli_c','pac_c','prof_c', ?, ?, 'titulo-secreto', 'risco-secreto', 'queixa-secreta', 'trg_sonda', 'cnf_sonda', 'nota-agenda', ?, ?)`,
    [`${hoje}T13:00:00.000Z`, `${hoje}T13:30:00.000Z`, agora(), agora()],
  );
  await A.db.run(
    `INSERT INTO proposals (id, clinic_id, patient_id, token, title, items_json, total_cents, final_cents, status, created_at, updated_at)
     VALUES ('prp_c','cli_c','pac_c','prp_tok_sonda','proposta-secreta','[{"name":"Consulta","qty":1,"unit_cents":10000}]',10000,10000,'sent',?,?)`,
    [agora(), agora()],
  );
  await A.db.run(
    `INSERT INTO transactions (id, clinic_id, patient_id, description, amount_cents, due_date, created_at)
     VALUES ('trx_c','cli_c','pac_c','lancamento-secreto',10000,?,?)`,
    [hoje, agora()],
  );
  await A.db.run("INSERT INTO wa_contacts (id, clinic_id, phone, name, created_at) VALUES ('wac_c','cli_c','5511999990000','Paciente C',?)", [agora()]);
  await A.db.run(
    "INSERT INTO wa_messages (id, clinic_id, contact_id, direction, body, created_at) VALUES ('wam_c','cli_c','wac_c','in','tenho HIV e preciso do resultado',?)",
    [agora()],
  );
  await A.db.run(
    `INSERT INTO exames (id, clinic_id, patient_id, name, status, requested_at, result_note)
     VALUES ('exa_c','cli_c','pac_c','Hemograma','chegou',?,'resultado-secreto')`,
    [agora()],
  );
  const r = await A.http("POST", "/api/platform/impersonate", { cookie: dono.cookie, body: { clinicId: "cli_c", reason: MOTIVO } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  impId = r.json.impersonation.id;
  cookieSuporte = r.setCookies.find((c) => c.startsWith("pulso_suporte=")).split(";")[0];
});
after(async () => {
  await A?.fechar();
});

/** Caminhos (a.b[0].c) em que o texto aparece, para a mensagem de erro. */
function ondeAparece(v, s, caminho = "$", out = []) {
  if (typeof v === "string") {
    if (v.includes(s)) out.push(caminho);
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) ondeAparece(x, s, `${caminho}.${k}`, out);
  }
  return out;
}

/** Todas as rotas montadas sob /api/admin: [metodo, caminho com :params]. */
function rotasAdmin(app) {
  const out = [];
  const juntar = (a, b) => `${a}${b === "/" ? "" : b}`.replace(/\/+/g, "/");
  const andar = (stack, prefixo) => {
    for (const l of stack) {
      if (l.route) {
        const caminhos = Array.isArray(l.route.path) ? l.route.path : [l.route.path];
        for (const c of caminhos) {
          if (typeof c !== "string") continue;
          for (const m of Object.keys(l.route.methods)) if (m !== "_all") out.push([m.toUpperCase(), juntar(prefixo, c)]);
        }
      } else if (l.handle?.stack && (typeof l.rawPath === "string" || l.rawPath === undefined)) {
        andar(l.handle.stack, juntar(prefixo, typeof l.rawPath === "string" ? l.rawPath : ""));
      }
    }
  };
  andar(app.router.stack, "");
  const vistos = new Set();
  return out.filter(([m, p]) => p.startsWith("/api/admin") && !vistos.has(`${m} ${p}`) && vistos.add(`${m} ${p}`));
}

/** Troca os :params por ids da fixture conforme o recurso. */
function preencher(caminho) {
  return caminho.replace(/:(\w+)/g, (_m, nome) => {
    if (/conversations/.test(caminho) && nome === "id") return "wac_c";
    if (/contact/i.test(nome)) return "wac_c";
    if (/exames/.test(caminho) && nome === "id") return "exa_c";
    if (/patient/i.test(nome) || (/\/patients\/:/.test(caminho) && nome === "id")) return "pac_c";
    if (/appointment/i.test(nome) || (/\/appointments\/:/.test(caminho) && nome === "id")) return "apt_c";
    if (/prof/i.test(nome)) return "prof_c";
    return "x";
  });
}

test("varredura de /api/admin com o suporte: so a allowlist responde 2xx; escrita da 403 SUPPORT_READ_ONLY; nada vaza", async () => {
  const rotas = rotasAdmin(A.app);
  assert.ok(rotas.length > 80, `poucas rotas achadas (${rotas.length}): a varredura nao enxergou a pilha`);
  const fora = [];
  let leituras = 0;
  for (const [m, p] of rotas) {
    const url = preencher(p);
    const r = await A.http(m, url, { cookie: cookieSuporte, body: m === "GET" ? undefined : {} });
    const texto = JSON.stringify(r.json);
    for (const s of SEGREDOS) assert.ok(!texto.includes(s), `${m} ${url} vazou "${s}" em ${ondeAparece(r.json, s).join(", ")}`);
    if (m !== "GET") {
      if (r.status !== 403 || r.json.code !== "SUPPORT_READ_ONLY") fora.push(`${m} ${url}: ${r.status} ${r.json.code}`);
      continue;
    }
    leituras += 1;
    if (r.status >= 200 && r.status < 300 && !ALLOW.some((re) => re.test(url))) fora.push(`${m} ${url}: ${r.status} fora da allowlist`);
  }
  assert.deepEqual(fora, []);
  assert.ok(leituras > 30);
  // E a allowlist funciona de fato.
  for (const url of ["/api/admin/context", "/api/admin/appointments", "/api/admin/patients", "/api/admin/patients/pac_c", "/api/admin/studio/professionals"]) {
    assert.equal((await A.http("GET", url, { cookie: cookieSuporte })).status, 200, url);
  }
  const wa = await A.http("GET", "/api/admin/whatsapp/conversations/wac_c/messages", { cookie: cookieSuporte });
  assert.equal(wa.status, 403);
  assert.equal(wa.json.code, "SUPPORT_FORBIDDEN");
  assert.equal((await A.http("PUT", "/api/admin/me/perfil", { cookie: cookieSuporte, body: { name: "Suporte" } })).json.code, "SUPPORT_READ_ONLY");
  assert.equal((await A.http("POST", "/api/admin/midia/minha-foto", { cookie: cookieSuporte, body: {} })).json.code, "SUPPORT_READ_ONLY");
});

test("agenda do suporte sai sem triageToken/triageUrl, notas e queixa; a triagem publica nao devolve a queixa", async () => {
  const r = await A.http("GET", "/api/admin/appointments", { cookie: cookieSuporte });
  assert.equal(r.status, 200);
  const apt = (r.json.appointments || r.json.items || []).find((a) => a.id === "apt_c");
  assert.ok(apt, JSON.stringify(r.json).slice(0, 300));
  assert.ok(!apt.triageToken && !apt.triageUrl && !apt.triagePath, "sem o link da triagem");
  assert.ok(!apt.confirmToken && !apt.confirmUrl, "sem o link de confirmacao");
  assert.equal(apt.chiefComplaint, "");
  // A dona ve o link (a regra so vale para o suporte).
  const dona = await A.login("dona@leitura.com");
  const daDona = (await A.http("GET", "/api/admin/appointments", { cookie: dona })).json;
  assert.ok(JSON.stringify(daDona).includes("trg_sonda"));
  const tri = await A.http("GET", "/api/public/triage/trg_sonda");
  assert.equal(tri.status, 200);
  assert.ok(!JSON.stringify(tri.json).includes("queixa-secreta"), "a queixa nao sai pelo token");
  assert.equal(tri.json.appointment.chiefComplaint, "");
  assert.equal(tri.json.patient.chiefComplaint, "");
});

test("revisao M7a I3: a ficha do suporte nao traz propostas nem lancamentos; a da dona traz", async () => {
  const r = await A.http("GET", "/api/admin/patients/pac_c", { cookie: cookieSuporte });
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.proposals, r.json.transactions], [[], []]);
  assert.equal(r.json.appointments[0].title, "");
  assert.equal(r.json.appointments[0].risk, "");
  assert.equal(r.json.patient.stageHistory[0].note, "");
  const dona = await A.login("dona@leitura.com");
  const daDona = await A.http("GET", "/api/admin/patients/pac_c", { cookie: dona });
  assert.equal(daDona.json.proposals[0].token, "prp_tok_sonda");
  assert.equal(daDona.json.transactions[0].description, "lancamento-secreto");
});

test("revisao M7a I4: a busca da agenda nao olha as notas para quem nao tem acesso clinico (suporte)", async () => {
  const busca = (cookie, q) => A.http("GET", `/api/admin/appointments?search=${encodeURIComponent(q)}`, { cookie });
  const sup = await busca(cookieSuporte, "nota-agenda");
  assert.equal(sup.status, 200);
  assert.equal((sup.json.appointments || []).length, 0, "nota nao vira oraculo");
  assert.equal(((await busca(cookieSuporte, "titulo-secreto")).json.appointments || []).length, 0, "titulo tambem nao");
  assert.equal(((await busca(cookieSuporte, "Paciente C")).json.appointments || []).length, 1, "nome continua buscavel");
  const dona = await A.login("dona@leitura.com");
  assert.equal(((await busca(dona, "nota-agenda")).json.appointments || []).length, 1, "a gestao busca nas notas");
});

test("toda requisicao do suporte vai para a trilha da clinica, leitura inclusive, com admin, motivo e acesso", async () => {
  await A.http("GET", "/api/admin/studio/services", { cookie: cookieSuporte });
  await new Promise((res) => setTimeout(res, 150)); // a trilha grava no "finish"
  const linhas = await A.db.all("SELECT action, path, meta_json FROM audit_log WHERE user_id = ? AND clinic_id = 'cli_c'", [dono.userId]);
  const leitura = linhas.find((l) => l.action === "support.read" && l.path === "/api/admin/studio/services");
  assert.ok(leitura, "leitura comum registrada");
  assert.deepEqual(JSON.parse(leitura.meta_json).suporte, { id: impId, admin: dono.userId, motivo: MOTIVO });
  assert.ok(linhas.some((l) => l.action === "access.denied_support"), "negacoes registradas");
  for (const l of linhas) assert.equal(JSON.parse(l.meta_json).suporte?.id, impId, `${l.action} ${l.path} sem meta.suporte`);
});

test("revisao M7a: /api/auth/me e o logout do suporte tambem vao para a trilha da clinica", async () => {
  const me = await A.http("GET", "/api/auth/me", { cookie: cookieSuporte });
  assert.equal(me.status, 200);
  assert.ok(me.json.impersonation);
  const sair = await A.http("POST", "/api/auth/logout", { cookie: cookieSuporte, body: {}, headers: { Origin: A.base } });
  assert.equal(sair.status, 200);
  await new Promise((res) => setTimeout(res, 100));
  const linhas = await A.db.all("SELECT action, path, meta_json FROM audit_log WHERE user_id = ? AND clinic_id = 'cli_c' AND path LIKE '/api/auth/%'", [dono.userId]);
  const leu = linhas.find((l) => l.action === "support.read" && l.path === "/api/auth/me");
  const saiu = linhas.find((l) => l.action === "support.logout" && l.path === "/api/auth/logout");
  assert.ok(leu, JSON.stringify(linhas));
  assert.ok(saiu, JSON.stringify(linhas));
  assert.deepEqual(JSON.parse(saiu.meta_json).suporte, { id: impId, admin: dono.userId, motivo: MOTIVO });
  assert.ok((await A.db.one("SELECT ended_at FROM impersonations WHERE id = ?", [impId])).ended_at, "a impersonacao acabou");
});
