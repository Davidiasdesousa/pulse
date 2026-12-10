// Suite de isolamento, fronteiras fora de /api/admin e /api/v1 (M10-T1, estende a M2-T6).
//
// A test/isolation.test.mjs cobre as rotas autenticadas da clinica (sessao e chave de API). Esta
// cobre o resto da superficie, com duas clinicas A e B (contas, donos, dados com marcador):
//   1. /api/platform: anonimo, membro de clinica, dono de conta e sessao de suporte sempre negados;
//      admin `support` nao faz acao de `owner` (as rotas de dono vem da pilha do Express).
//   2. Sessao de suporte: so a clinica acessada; nunca abre /api/platform.
//   3. Rotas por token do paciente (confirmacao, triagem, proposta com Pix, ICS, TV): o token de A
//      nao serve no host de B (subdominio nem dominio proprio), com a mesma resposta de um token
//      que nao existe; enumeracao de token nao acha nada.
//   4. Host: o host de A so entrega dado de A em /api/public e em /midia; host desconhecido e
//      dominio pendente dao 404; no host da clinica, toda rota de API fora de /api/public da 404.
//   5. Chave de API de A contra B em /api/v1.
//   6. Webhooks publicos (Evolution, Meta e token generico do WhatsApp; Asaas): credencial de A
//      nao grava em B.
// No fim os dados de B estao identicos e o relatorio exige que toda rota fora de /api/admin e
// /api/v1 tenha sido exercitada por uma passada desta suite ou esteja na allowlist (chave
// `fronteiras` de test/isolation-allowlist.json), com motivo.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { subirApp } from "./helpers/plataforma.mjs";
import { SESSION_COOKIE_NAME, SUPORTE_COOKIE_NAME } from "../server/auth.mjs";
import { encryptJson } from "../server/secrets.mjs";
import { hashDoToken } from "../server/wa/evolution-managed.mjs";
import { nomeDaInstancia } from "../server/wa/evolution-client.mjs";
import { storageKey } from "../server/storage/index.mjs";
import { getSaoPauloTodayDateStr } from "../server/routes-public.mjs";
import { linkDoPacote } from "../server/lgpd/exportacao.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALLOWLIST = JSON.parse(fs.readFileSync(path.join(__dirname, "isolation-allowlist.json"), "utf8")).fronteiras || {};

const RAIZ = "localhost";
const APP = `app.${RAIZ}:4320`;
const TOKEN_ASAAS = "whk_asaas_fronteiras_0123456789";
process.env.PULSO_ROOT_DOMAIN = RAIZ;
process.env.PULSO_PUBLIC_URL = `http://${APP}`;
process.env.ASAAS_WEBHOOK_TOKEN = TOKEN_ASAAS;
// Rajadas do mesmo loopback: o limite publico por IP e o teto por clinica (M10-T5) tem teste
// proprio (test/limite-publico.test.mjs); aqui ficam altos para nao mascarar o que se testa.
process.env.PULSO_PUBLICO_LEITURAS_POR_MIN = "100000";
process.env.PULSO_PUBLICO_ESCRITAS_POR_MIN = "100000";
process.env.PULSO_PUBLICO_AGENDAMENTOS_POR_HORA = "100000";

const rand = crypto.randomBytes(4).toString("hex");
const MARCA = { A: `MARCA_A_${rand}`, B: `MARCA_B_${rand}` };
const L = ["A", "B"];

let S;
/** @type {Record<"A"|"B", any>} */
const C = { A: null, B: null };
const cobertas = new Set();
const falhas = [];

const chave = (metodo, caminho) => `${metodo} ${caminho}`;
const textoDe = (r) => `${JSON.stringify(r.json)}\n${[...(r.headers?.entries?.() || [])].map(([k, v]) => `${k}: ${v}`).join("\n")}`;
const vaza = (r, lado) => textoDe(r).toLowerCase().includes(MARCA[lado].toLowerCase());
const falhar = (onde, r, motivo) => falhas.push(`${onde} -> ${r.status} (${motivo}): ${JSON.stringify(r.json).slice(0, 160)}`);

// ---------------------------------------------------------------------------
// Rotas pela pilha do Express (todas, com o middleware de cada rota)
// ---------------------------------------------------------------------------

function listarRotas(app) {
  const out = [];
  const juntar = (pre, p) => `${pre}${p === "/" ? "" : p}` || "/";
  function andar(stack, pre) {
    for (const layer of stack) {
      if (layer.route) {
        for (const p of [].concat(layer.route.path)) {
          if (typeof p !== "string") continue; // fallback da SPA por regex (exclui /api)
          for (const m of Object.keys(layer.route.methods)) {
            if (m === "_all") continue;
            out.push({ metodo: m.toUpperCase(), caminho: juntar(pre, p), nomes: layer.route.stack.map((l) => l.name) });
          }
        }
      } else if (Array.isArray(layer.handle?.stack)) {
        for (const p of [].concat(layer.rawPath ?? "")) if (typeof p === "string") andar(layer.handle.stack, juntar(pre, p));
      }
    }
  }
  andar(app.router.stack, "");
  const vistos = new Set();
  return out.filter((r) => {
    const k = chave(r.metodo, r.caminho);
    if (vistos.has(k)) return false;
    vistos.add(k);
    return true;
  });
}

let rotas = [];
const ehApi = (r) => r.caminho.startsWith("/api/");
const daClinica = (r) => r.caminho.startsWith("/api/admin/") || r.caminho.startsWith("/api/v1/");

// ---------------------------------------------------------------------------
// Montagem
// ---------------------------------------------------------------------------

async function adm(lado, metodo, url, body) {
  const r = await S.http(metodo, url, { cookie: C[lado].cookie, headers: { "X-Clinic-Id": C[lado].id }, body });
  assert.ok(r.status >= 200 && r.status < 300, `${metodo} ${url}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  return r.json;
}

async function montar(lado) {
  const m = MARCA[lado];
  const id = `cli_front_${lado.toLowerCase()}_${rand}`;
  const conta = `acc_front_${lado.toLowerCase()}_${rand}`;
  const slug = `fronteira-${lado.toLowerCase()}-${rand}`;
  const dominio = `fronteira-${lado.toLowerCase()}-${rand}.com.br`;
  const dono = await S.criarUsuario(`dono-${lado.toLowerCase()}-${rand}@fronteira.com`, { nome: `Dono ${m}` });
  await S.criarClinicaComDono(id, dono, { accountId: conta });
  const tv = `tv_${lado}_${crypto.randomBytes(9).toString("base64url")}`;
  await S.db.run("UPDATE clinics SET slug = ?, name = ?, tagline = ?, tv_token = ? WHERE id = ?", [slug, `Clinica ${m}`, m, tv, id]);
  await S.db.run("UPDATE accounts SET asaas_customer_id = ? WHERE id = ?", [`cus_front_${lado}_${rand}`, conta]);
  const agora = new Date().toISOString();
  await S.db.run(
    `INSERT INTO subscriptions (id, account_id, plan_id, status, asaas_subscription_id, created_at, updated_at)
     VALUES (?, ?, 'profissional', 'active', ?, ?, ?)`,
    [`sub_front_${lado}_${rand}`, conta, `sub_asaas_front_${lado}_${rand}`, agora, agora],
  );
  await S.db.run(
    "INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, verified_at, created_at, updated_at) VALUES (?, ?, 'active', ?, ?, ?, ?)",
    [dominio, id, `tok_${lado}_${rand}`, agora, agora, agora],
  );
  const pendente = `pendente-${lado.toLowerCase()}-${rand}.com.br`;
  await S.db.run(
    "INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, http_proof, verified_at, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?, NULL, ?, ?)",
    [pendente, id, `tokp_${lado}_${rand}`, `prova-${lado}-${m}`, agora, agora],
  );
  C[lado] = { id, conta, slug, dominio, pendente, tv, donoId: dono, hostSub: `${slug}.${RAIZ}:4320`, hostDominio: dominio };
  C[lado].cookie = await S.login(`dono-${lado.toLowerCase()}-${rand}@fronteira.com`);

  const prof = await adm(lado, "POST", "/api/admin/studio/professionals", { name: `Dra ${m}`, role: `Clinica ${m}`, bio: m, cboCode: "2251-25" });
  const svc = await adm(lado, "POST", "/api/admin/studio/services", { name: `Consulta ${m}`, description: m, priceCents: 20000, durationMin: 30 });
  const pac = await adm(lado, "POST", "/api/admin/patients", { name: `${m} Paciente`, phone: lado === "A" ? "11991110000" : "21992220000", notes: m });
  // Consulta de hoje (aparece na TV do dia), com os tokens de confirmacao e triagem.
  const hoje = getSaoPauloTodayDateStr();
  const apt = await adm(lado, "POST", "/api/admin/appointments", {
    patientId: pac.patient.id,
    professionalId: prof.professional.id,
    serviceId: svc.service.id,
    startsAt: `${hoje}T23:00:00-03:00`,
    title: `Consulta ${m}`,
    notes: m,
    allowOverlap: true,
  });
  const prop = await adm(lado, "POST", `/api/admin/patients/${pac.patient.id}/proposals`, {
    title: `Plano ${m}`,
    notes: m,
    items: [{ name: `Item ${m}`, qty: 1, unitCents: 40000 }],
    depositCents: 10000,
  });
  const tokens = await S.db.one("SELECT confirm_token, triage_token FROM appointments WHERE id = ?", [apt.appointment.id]);
  assert.ok(tokens.confirm_token && tokens.triage_token, "consulta com tokens");
  const propToken = (await S.db.one("SELECT token FROM proposals WHERE id = ?", [prop.proposal.id])).token;
  assert.ok(propToken, "proposta com token");
  const key = await adm(lado, "POST", "/api/admin/api-keys", { name: `Chave ${m}` });
  // [upstream-pront] Documento clinico selado: o codigo abre a conferencia publica.
  const nota = await adm(lado, "POST", `/api/admin/patients/${pac.patient.id}/notes`, { subjective: `Conteudo sigiloso ${m}`, plan: `Plano ${m}` });
  const documento = await adm(lado, "POST", `/api/admin/patients/${pac.patient.id}/notes/${nota.note.id}/documents`, { kind: "atestado" });
  Object.assign(C[lado], {
    professional: prof.professional.id,
    service: svc.service.id,
    patient: pac.patient.id,
    appointment: apt.appointment.id,
    proposal: prop.proposal.id,
    confirm: tokens.confirm_token,
    triage: tokens.triage_token,
    propToken,
    apiKey: key.apiKey,
    verifyCode: documento.document.verifyCode,
  });

  // Foto do site no storage local da suite (/midia publica, M4-T3).
  C[lado].foto = `img_front_${lado}_${rand}.png`;
  const fp = path.join(S.tmpDir, "storage", storageKey(id, "site", C[lado].foto));
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(m)]));

  // Exportacao total pronta (M10-T3): pacote no storage e link assinado (o do e-mail).
  const exp = { id: `exp_front_${lado}_${rand}`, expires_at: new Date(Date.now() + 72 * 3600 * 1000).toISOString() };
  const chaveExp = storageKey(id, "exports", `${exp.id}.zip`);
  const fpExp = path.join(S.tmpDir, "storage", chaveExp);
  fs.mkdirSync(path.dirname(fpExp), { recursive: true });
  fs.writeFileSync(fpExp, Buffer.from(`PK pacote ${m}`));
  await S.db.run(
    `INSERT INTO tenant_exports (id, account_id, clinic_id, status, origin, storage_key, created_at, ready_at, expires_at)
     VALUES (?, ?, ?, 'ready', 'owner', ?, ?, ?, ?)`,
    [exp.id, conta, id, chaveExp, agora, agora, exp.expires_at],
  );
  C[lado].exportacao = { ...exp, link: linkDoPacote("", exp) };

  // WhatsApp: token generico, token da instancia gerenciada e Meta (app secret + verify token).
  Object.assign(C[lado], {
    waToken: `pwh_${lado}_${crypto.randomBytes(16).toString("hex")}`,
    waManaged: `pevo_${lado}_${crypto.randomBytes(16).toString("hex")}`,
    metaSecret: `segredo_meta_${lado}_${rand}`,
    metaVerify: `verifica_meta_${lado}_${rand}`,
  });
  await S.db.run(
    `INSERT INTO wa_connections (clinic_id, provider, config_enc, webhook_token, managed_token_hash, updated_at)
     VALUES (?, 'meta', ?, ?, ?, ?)
     ON CONFLICT (clinic_id) DO UPDATE SET config_enc = excluded.config_enc, webhook_token = excluded.webhook_token, managed_token_hash = excluded.managed_token_hash`,
    [id, encryptJson({ meta: { appSecret: C[lado].metaSecret, verifyToken: C[lado].metaVerify } }), C[lado].waToken, hashDoToken(C[lado].waManaged), agora],
  );
}

/** Linhas de B nas tabelas da clinica e da conta (texto ordenado): qualquer mudanca aparece. */
async function retratoDeB() {
  const tabelas = (
    await S.db.all("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'")
  ).map((r) => r.t);
  const out = {};
  for (const t of tabelas.sort()) {
    if (t === "audit_log" || t === "schema_migrations") continue;
    const cols = (await S.db.all("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?", [t])).map((r) => r.c);
    const onde = [];
    const ps = [];
    if (cols.includes("clinic_id")) onde.push("clinic_id = ?") && ps.push(C.B.id);
    if (cols.includes("account_id")) onde.push("account_id = ?") && ps.push(C.B.conta);
    if (t === "clinics" || t === "accounts") onde.push("id = ?") && ps.push(t === "clinics" ? C.B.id : C.B.conta);
    if (!onde.length) continue;
    const rows = await S.db.all(`SELECT * FROM ${t} WHERE ${onde.join(" OR ")}`, ps);
    // O uso legitimo de B nos controles (a chave de B lendo /api/v1) anda o last_used_at; o resto
    // tem que ficar igual.
    for (const r of rows) delete r.last_used_at;
    // A reverificacao dos dominios ativos (cron do domains.sync, revisao M8) pode rodar no meio da
    // suite e anota a checagem (o dominio de teste nao resolve): e o worker, nao uma tentativa.
    if (t === "clinic_domains") for (const r of rows) for (const c of ["check_failures", "last_check_at", "last_error", "updated_at"]) delete r[c];
    const linhas = rows.map((r) => JSON.stringify(r, Object.keys(r).sort())).sort();
    if (linhas.length) out[t] = linhas;
  }
  return out;
}

let retratoAntes;
const jobsDeB = async () =>
  (await S.db.one("SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'wa.inbound' AND data->>'clinicId' = ?", [C.B.id])).n;
let jobsAntes;

before(async () => {
  S = await subirApp("iso-fronteiras", { hostPadrao: APP });
  for (const l of L) await montar(l);
  rotas = listarRotas(S.app);
  retratoAntes = await retratoDeB();
  jobsAntes = await jobsDeB();
});

after(async () => {
  await S?.fechar();
  delete process.env.ASAAS_WEBHOOK_TOKEN;
});

const preencher = (caminho, valores = {}) => caminho.replace(/:(\w+)/g, (_m, p) => encodeURIComponent(valores[p] ?? `x_${p}`));

// ---------------------------------------------------------------------------
// 1. /api/platform
// ---------------------------------------------------------------------------

const rotasPlataforma = () => rotas.filter((r) => r.caminho.startsWith("/api/platform/"));
/** Rota so do dono da plataforma: o `requirePlatformAdmin(db, "owner")` (nome platformAdmin) na propria rota. */
const soDono = (r) => r.nomes.includes("platformAdmin");
const ENCERRAR = "POST /api/platform/impersonate/end";
const urlPlataforma = (r) => preencher(r.caminho, { id: r.caminho.includes("/plans/") ? "plano-inexistente" : C.A.conta });

test("1. /api/platform: anonimo, membro de clinica, dono de conta e sessao de suporte sempre negados", async () => {
  falhas.length = 0;
  const lista = rotasPlataforma();
  assert.ok(lista.length >= 20, `rotas de plataforma: ${lista.length}`);
  // Recepcao de A (membro sem ser dono) e o dono de A (dono da conta e da clinica).
  const equipe = await adm("A", "POST", "/api/admin/acessos", { name: `Equipe ${MARCA.A}`, email: `equipe-a-${rand}@fronteira.com`, password: "senha-bem-forte-123", accesses: ["recepcao"] });
  assert.ok(equipe.id);
  const cookieEquipe = await S.login(`equipe-a-${rand}@fronteira.com`);
  // Sessao de suporte: um admin dono abre a impersonacao de A; o cookie de suporte sozinho, e o
  // token dele no lugar do cookie de sessao, nao abrem /api/platform.
  const admin = await S.superadmin(`admin-dono-${rand}@pulso.app`, "owner");
  const imp = await S.http("POST", "/api/platform/impersonate", { cookie: admin.cookie, body: { clinicId: C.A.id, reason: "teste de isolamento" } });
  assert.equal(imp.status, 201, JSON.stringify(imp.json));
  const bruto = imp.setCookies.find((c) => c.startsWith(`${SUPORTE_COOKIE_NAME}=`)).split(";")[0].split("=")[1];
  C.suporte = { admin, bruto };
  const quem = [
    ["anonimo", "", 401],
    ["recepcao de A", cookieEquipe, 403],
    ["dono da clinica e da conta A", C.A.cookie, 403],
    ["so o cookie de suporte", `${SUPORTE_COOKIE_NAME}=${bruto}`, 401],
    ["token de suporte como sessao", `${SESSION_COOKIE_NAME}=${bruto}`, 401],
  ];
  for (const r of lista) {
    cobertas.add(chave(r.metodo, r.caminho));
    for (const [rotulo, cookie, esperado] of quem) {
      // O cookie de suporte e a prova de posse para encerrar a propria impersonacao (M6-T9): ali
      // ele vale por desenho. Os outros papeis tentam encerrar e nada acaba.
      if (chave(r.metodo, r.caminho) === ENCERRAR && rotulo === "so o cookie de suporte") continue;
      const resp = await S.http(r.metodo, urlPlataforma(r), { cookie, body: r.metodo === "GET" ? undefined : { reason: "tentativa", clinicId: C.B.id, planId: "x", days: 5 } });
      if (chave(r.metodo, r.caminho) === ENCERRAR) {
        // Sem cookie de suporte valido, encerrar so limpa o cookie: nada acaba.
        if (resp.status !== 200 || resp.json.ended !== null) falhar(`${rotulo} ${r.metodo} ${r.caminho}`, resp, "encerrar sem suporte valido");
        continue;
      }
      const negado = esperado === 401 ? resp.status === 401 : resp.status === 403 && resp.json.code === "PLATFORM_FORBIDDEN";
      if (!negado) falhar(`${rotulo} ${r.metodo} ${r.caminho}`, resp, `esperado ${esperado}`);
      if (vaza(resp, "B")) falhar(`${rotulo} ${r.metodo} ${r.caminho}`, resp, "dado de B");
    }
  }
  // Nada aconteceu: nenhuma impersonacao alem da do teste, nenhuma conta mexida.
  assert.equal((await S.db.one("SELECT count(*)::int AS n FROM impersonations")).n, 1);
  assert.deepEqual(falhas, []);
});

test("1b. admin `support` nao faz acao de `owner`; nas outras chega ao handler", async () => {
  falhas.length = 0;
  const sup = await S.superadmin(`admin-suporte-${rand}@pulso.app`, "support");
  const lista = rotasPlataforma().filter((r) => !r.caminho.startsWith("/api/platform/auth/") && chave(r.metodo, r.caminho) !== ENCERRAR);
  const deDono = lista.filter(soDono).map((r) => chave(r.metodo, r.caminho));
  // A deteccao pela pilha nao pode ser vazia: as acoes conhecidas do dono estao todas la.
  for (const k of [
    "POST /api/platform/accounts/:id/suspend",
    "POST /api/platform/accounts/:id/reactivate",
    "POST /api/platform/accounts/:id/extend-trial",
    "POST /api/platform/accounts/:id/change-plan",
    "PUT /api/platform/accounts/:id/overrides",
    "POST /api/platform/plans",
    "PUT /api/platform/plans/:id",
    "DELETE /api/platform/plans/:id",
    "POST /api/platform/accounts/:id/billing-status",
  ]) {
    assert.ok(deDono.includes(k), `rota de dono sem a trava de papel: ${k}`);
  }
  const contaAntes = await S.db.one("SELECT * FROM accounts WHERE id = ?", [C.A.conta]);
  for (const r of lista) {
    // Corpo valido (motivo, dias, plano): a unica coisa que pode barrar e o papel.
    const body = r.metodo === "GET" ? undefined : { reason: "suporte tentando", days: 5, planId: "essencial", status: "active", features: {}, limits: {} };
    const resp = await S.http(r.metodo, urlPlataforma(r), { cookie: sup.cookie, body: r.caminho === "/api/platform/impersonate" ? {} : body });
    const k = chave(r.metodo, r.caminho);
    if (soDono(r)) {
      if (resp.status !== 403 || resp.json.code !== "PLATFORM_ROLE_FORBIDDEN") falhar(`support ${k}`, resp, "esperado 403 PLATFORM_ROLE_FORBIDDEN");
    } else if (resp.status === 401 || (resp.status === 403 && /^PLATFORM_/.test(resp.json.code || ""))) {
      falhar(`support ${k}`, resp, "o suporte deveria chegar ao handler");
    }
  }
  assert.deepEqual(await S.db.one("SELECT * FROM accounts WHERE id = ?", [C.A.conta]), contaAntes, "a conta nao mudou");
  assert.deepEqual(falhas, []);
});

// ---------------------------------------------------------------------------
// 2. Sessao de suporte
// ---------------------------------------------------------------------------

test("2. sessao de suporte: presa a clinica acessada (A); clinicId de B e ignorado e o id de B da 404", async () => {
  const cookie = `${C.suporte.admin.cookie}; ${SUPORTE_COOKIE_NAME}=${C.suporte.bruto}`;
  const propria = await S.http("GET", "/api/admin/patients", { cookie, headers: { "X-Clinic-Id": C.A.id } });
  assert.equal(propria.status, 200, "o suporte ve a clinica acessada");
  assert.ok(vaza(propria, "A"));
  // O activeClinic do suporte usa so a clinica da impersonacao (cabecalho e query nao trocam).
  for (const [url, headers] of [
    ["/api/admin/patients", { "X-Clinic-Id": C.B.id }],
    [`/api/admin/patients?clinicId=${C.B.id}`, {}],
  ]) {
    const r = await S.http("GET", url, { cookie, headers });
    assert.equal(r.status, 200, `${url}: ${r.status}`);
    assert.ok(vaza(r, "A"), `${url}: a lista e a de A`);
    assert.ok(!vaza(r, "B"), `${url}: dado de B`);
  }
  for (const headers of [{ "X-Clinic-Id": C.A.id }, { "X-Clinic-Id": C.B.id }]) {
    const r = await S.http("GET", `/api/admin/patients/${C.B.patient}`, { cookie, headers });
    assert.equal(r.status, 404);
    assert.ok(!vaza(r, "B"));
  }
});

test("2b. /api/auth/me so lista as clinicas do usuario (dono, suporte), nem com clinicId de B", async () => {
  cobertas.add("GET /api/auth/me");
  const suporte = `${C.suporte.admin.cookie}; ${SUPORTE_COOKIE_NAME}=${C.suporte.bruto}`;
  for (const [rotulo, cookie] of [["dono de A", C.A.cookie], ["suporte em A", suporte]]) {
    const r = await S.http("GET", `/api/auth/me?clinicId=${C.B.id}`, { cookie, headers: { "X-Clinic-Id": C.B.id } });
    assert.equal(r.status, 200);
    assert.equal(r.json.authenticated, true, rotulo);
    assert.deepEqual(r.json.clinics.map((c) => c.id), [C.A.id], `${rotulo}: so a clinica A`);
    assert.ok(!vaza(r, "B"), `${rotulo} viu B`);
  }
});

// ---------------------------------------------------------------------------
// 3. Rotas por token do paciente
// ---------------------------------------------------------------------------

/** [rota, url com o token de um lado, corpo (POST)] */
const ROTAS_TOKEN = [
  ["GET /api/public/confirm/:token", (l) => `/api/public/confirm/${C[l].confirm}`],
  ["POST /api/public/confirm/:token", (l) => `/api/public/confirm/${C[l].confirm}`, { action: "cancel", reason: "teste" }],
  ["GET /api/public/triage/:token", (l) => `/api/public/triage/${C[l].triage}`],
  ["POST /api/public/triage/:token", (l) => `/api/public/triage/${C[l].triage}`, { chiefComplaint: "dor de cabeca forte", allergies: "nenhuma" }],
  ["GET /api/public/proposal/:token", (l) => `/api/public/proposal/${C[l].propToken}`],
  ["POST /api/public/proposal/:token", (l) => `/api/public/proposal/${C[l].propToken}`, { action: "accept" }],
  ["GET /api/public/appointment/:token/ics", (l) => `/api/public/appointment/${C[l].confirm}/ics`],
  ["GET /api/public/appointment/:token/ics", (l) => `/api/public/appointment/${C[l].triage}/ics`],
];

const resumo = (r) => JSON.stringify({ s: r.status, code: r.json?.code ?? null, error: r.json?.error ?? null });
const estadoDe = async (l) => ({
  apt: await S.db.one("SELECT * FROM appointments WHERE id = ?", [C[l].appointment]),
  prop: await S.db.one("SELECT * FROM proposals WHERE id = ?", [C[l].proposal]),
  pac: await S.db.one("SELECT * FROM patients WHERE id = ?", [C[l].patient]),
});

test("3. token de A no host de B (subdominio e dominio proprio): 404 igual a token inexistente, nada gravado", async () => {
  falhas.length = 0;
  const antes = await estadoDe("A");
  for (const [rota, url, body] of ROTAS_TOKEN) {
    cobertas.add(rota);
    const metodo = rota.split(" ")[0];
    // Token que nao existe, mesmo formato: a resposta de referencia.
    const inexistente = url("A").replace(/[A-Za-z0-9_-]{6}(\/ics)?$/, (_m, ics) => `zzzzzz${ics || ""}`);
    for (const host of [C.B.hostSub, C.B.hostDominio]) {
      const r = await S.http(metodo, url("A"), { host, body });
      const ref = await S.http(metodo, inexistente, { host, body });
      if (r.status !== 404) falhar(`${rota} host ${host}`, r, "token de A no host de B: esperado 404");
      if (resumo(r) !== resumo(ref)) falhar(`${rota} host ${host}`, r, `resposta diferente da de token inexistente (${resumo(ref)})`);
      if (vaza(r, "A")) falhar(`${rota} host ${host}`, r, "dado de A no host de B");
    }
  }
  assert.deepEqual(await estadoDe("A"), antes, "nada de A mudou pelas tentativas no host de B");
  // Controle: no host de A (e no app, links antigos) o token de A abre.
  for (const host of [C.A.hostSub, C.A.hostDominio, APP]) {
    for (const [rota, url] of ROTAS_TOKEN.filter(([k]) => k.startsWith("GET"))) {
      const r = await S.http("GET", url("A"), { host });
      if (r.status !== 200 || !vaza(r, "A")) falhar(`controle ${rota} host ${host}`, r, "o token de A deveria abrir no host de A");
    }
  }
  assert.deepEqual(falhas, []);
});

test("3b. TV: a chave de A nao abre a TV de B (nem no app, nem no host de B); slug de B no host de A da 404", async () => {
  cobertas.add("GET /api/public/tv/:slug");
  const tv = (slug, k, host) => S.http("GET", `/api/public/tv/${encodeURIComponent(slug)}?k=${encodeURIComponent(k)}`, { host });
  for (const host of [APP, C.B.hostSub, C.B.hostDominio]) {
    const r = await tv(C.B.slug, C.A.tv, host);
    assert.equal(r.status, 401, `chave de A na TV de B (${host})`);
    assert.ok(!vaza(r, "B"));
  }
  for (const host of [C.A.hostSub, C.A.hostDominio]) {
    for (const [slug, k] of [[C.B.slug, C.B.tv], [C.B.id, C.B.tv], [C.B.slug, C.A.tv]]) {
      const r = await tv(slug, k, host);
      assert.equal(r.status, 404, `TV de B no host de A (${host}, ${slug})`);
      assert.ok(!vaza(r, "B"));
    }
  }
  // Controle: a TV de B abre com a chave de B (no app e no host de B) e traz o paciente do dia.
  for (const host of [APP, C.B.hostSub]) {
    const r = await tv(C.B.slug, C.B.tv, host);
    assert.equal(r.status, 200);
    assert.ok(vaza(r, "B"), "a TV de B traz a fila de B");
    assert.ok(!vaza(r, "A"));
  }
});

test("3c. enumeracao de token: variacoes, curingas e lixo nunca acham consulta ou proposta", async () => {
  const falsos = (t) => {
    const ultimo = t.at(-1) === "A" ? "B" : "A";
    return [
      `${t.slice(0, -1)}${ultimo}`,
      t.toUpperCase() === t ? t.toLowerCase() : t.toUpperCase(),
      t.slice(0, 4),
      `${t.split("_")[0]}_`,
      `${t.split("_")[0]}_${crypto.randomBytes(12).toString("base64url")}`,
      "%",
      "_",
      `${t.slice(0, 6)}%`,
      "' OR '1'='1",
      "x".repeat(2000),
      C.A.appointment,
      C.A.proposal,
    ];
  };
  for (const [rota, url, body] of ROTAS_TOKEN) {
    const metodo = rota.split(" ")[0];
    const real = url("A");
    const tokenReal = real.match(/\/(?:confirm|triage|proposal|appointment)\/([^/]+)/)[1];
    for (const f of falsos(tokenReal)) {
      const u = real.replace(tokenReal, encodeURIComponent(f));
      for (const host of [APP, C.A.hostSub]) {
        const r = await S.http(metodo, u, { host, body });
        assert.equal(r.status, 404, `${rota} com ${f.slice(0, 30)} (${host}): ${r.status}`);
        assert.ok(!vaza(r, "A") && !vaza(r, "B"), `${rota} com ${f.slice(0, 30)} vazou`);
      }
    }
  }
});

test("3d. conferencia publica de documento: codigo de A no host de B da 404 igual a inexistente; no host de A e no app, sem dado do paciente", async () => {
  cobertas.add("GET /api/public/verify-document/:code");
  const url = (code) => `/api/public/verify-document/${encodeURIComponent(code)}`;
  const inexistente = "BL-0000-0000-0000-0000";
  for (const host of [C.B.hostSub, C.B.hostDominio]) {
    const r = await S.http("GET", url(C.A.verifyCode), { host });
    const ref = await S.http("GET", url(inexistente), { host });
    assert.equal(r.status, 404, `codigo de A no host de B (${host})`);
    assert.equal(resumo(r), resumo(ref), "igual a codigo inexistente");
    assert.ok(!vaza(r, "A"));
  }
  for (const host of [C.A.hostSub, C.A.hostDominio, APP]) {
    const r = await S.http("GET", url(C.A.verifyCode), { host });
    assert.equal(r.status, 200, `controle no host ${host}`);
    assert.equal(r.json.valid, true);
    const texto = JSON.stringify(r.json);
    for (const proibido of [`${MARCA.A} Paciente`, `Conteudo sigiloso ${MARCA.A}`, `Plano ${MARCA.A}`, C.A.patient, C.A.id]) {
      assert.ok(!texto.includes(proibido), `a conferencia publica vazou ${proibido}`);
    }
    assert.ok(!vaza(r, "B"));
  }
  // Enumeracao: variacoes do codigo real e curingas nao acham nada.
  const real = C.A.verifyCode;
  for (const f of [`${real.slice(0, -1)}${real.at(-1) === "0" ? "1" : "0"}`, real.toLowerCase().replace("bl-", "BL-").slice(0, 10), "%", "BL-%", "' OR '1'='1"]) {
    const r = await S.http("GET", url(f), { host: APP });
    assert.equal(r.status, 404, f);
    assert.ok(!vaza(r, "A") && !vaza(r, "B"));
  }
});

// ---------------------------------------------------------------------------
// 4. Host
// ---------------------------------------------------------------------------

const ROTAS_SITE = [
  ["GET /api/public/site", () => "/api/public/site"],
  ["GET /api/public/clinic", () => "/api/public/clinic"],
  ["GET /api/public/clinic/:slug", (s) => `/api/public/clinic/${encodeURIComponent(s)}`],
  ["GET /api/public/clinic/:slug/slots", (s) => `/api/public/clinic/${encodeURIComponent(s)}/slots`],
  ["POST /api/public/clinic/:slug/book", (s) => `/api/public/clinic/${encodeURIComponent(s)}/book`],
];

test("4. host de A: so dado de A em /api/public; slug, id e query de B dao 404 ou dado de A", async () => {
  falhas.length = 0;
  const booking = { serviceId: C.B.service, professionalId: C.B.professional, startsAt: "2030-03-05T10:00:00-03:00", name: "Paciente Teste", phone: "11990000000" };
  for (const host of [C.A.hostSub, C.A.hostDominio]) {
    // Sem slug: a clinica do host, mesmo com clinicId/slug de B na query.
    for (const url of ["/api/public/site", "/api/public/clinic", `/api/public/clinic?clinicId=${C.B.id}&slug=${C.B.slug}`, `/api/public/site?clinicId=${C.B.id}`]) {
      const r = await S.http("GET", url, { host });
      if (r.status !== 200 || !vaza(r, "A")) falhar(`host A ${url}`, r, "esperado o site de A");
      if (vaza(r, "B")) falhar(`host A ${url}`, r, "dado de B");
    }
    for (const [rota, url] of ROTAS_SITE.slice(2)) {
      cobertas.add(rota);
      for (const s of [C.B.slug, C.B.id, "default"]) {
        const metodo = rota.split(" ")[0];
        const r = await S.http(metodo, url(s), { host, body: metodo === "POST" ? booking : undefined });
        // "default" no host de A e a propria A (slots/landing); slug ou id de B da 404.
        if (s !== "default" && r.status !== 404) falhar(`host A ${metodo} ${url(s)}`, r, "slug/id de B no host de A: esperado 404");
        if (vaza(r, "B")) falhar(`host A ${metodo} ${url(s)}`, r, "dado de B");
      }
    }
  }
  for (const [rota] of ROTAS_SITE.slice(0, 2)) cobertas.add(rota);
  // Nenhum agendamento novo em B pelo host de A.
  assert.equal((await S.db.one("SELECT count(*)::int AS n FROM appointments WHERE clinic_id = ?", [C.B.id])).n, 1);
  assert.deepEqual(falhas, []);
});

test("4b. host desconhecido, slug inexistente e dominio pendente: 404 em /api/public; raiz nao entrega clinica", async () => {
  cobertas.add("GET /api/public/clinics");
  for (const host of [`nao-existe-${rand}.${RAIZ}`, "evil.com", C.B.pendente, `${C.B.slug}.evil.com`, `a.${C.B.slug}.${RAIZ}`, "127.0.0.1:4320"]) {
    for (const url of ["/api/public/site", "/api/public/clinic", `/api/public/clinic/${C.B.slug}`, `/api/public/confirm/${C.B.confirm}`, "/api/public/clinics"]) {
      const r = await S.http("GET", url, { host });
      assert.equal(r.status, 404, `${host} ${url}: ${r.status}`);
      assert.ok(!vaza(r, "B") && !vaza(r, "A"));
    }
  }
  // Raiz: so o site da plataforma, sem dado de clinica; nada de /api/public/clinic nem de token.
  const site = await S.http("GET", "/api/public/site", { host: `${RAIZ}:4320` });
  assert.equal(site.status, 200);
  assert.ok(!vaza(site, "A") && !vaza(site, "B"));
  for (const url of ["/api/public/clinic", `/api/public/clinic/${C.B.slug}`, `/api/public/confirm/${C.B.confirm}`, "/api/public/clinics", `/api/public/tv/${C.B.slug}?k=${C.B.tv}`]) {
    const r = await S.http("GET", url, { host: `www.${RAIZ}` });
    assert.equal(r.status, 404, `raiz ${url}: ${r.status}`);
    assert.ok(!vaza(r, "B"));
  }
  // A lista de clinicas nao existe com a raiz configurada (listaria todos os clientes).
  assert.equal((await S.http("GET", "/api/public/clinics")).status, 404);
});

test("4c. /midia no host de A so serve a foto de A; a de B da 404 la (e abre no host de B)", async () => {
  const foto = (l) => `/midia/${C[l].id}/${C[l].foto}`;
  for (const host of [C.A.hostSub, C.A.hostDominio]) {
    const r = await S.http("GET", foto("B"), { host });
    assert.equal(r.status, 404, `foto de B no host de A (${host}): ${r.status}`);
    assert.ok(!vaza(r, "B"));
    assert.equal((await S.http("GET", foto("A"), { host })).status, 200, "a foto de A abre no host de A");
  }
  assert.equal((await S.http("GET", foto("B"), { host: C.B.hostSub })).status, 200, "a foto de B abre no host de B");
  // No app (links antigos do painel e do site por slug) a foto publica continua abrindo.
  assert.equal((await S.http("GET", foto("B"), { host: APP })).status, 200);
});

test("4e. desafio HTTP do dominio proprio (revisao M8): a prova de B so sai no dominio de B, com o token de B", async () => {
  const desafio = (host, l) => S.http("GET", `/.well-known/pulso/tokp_${l}_${rand}`, { host });
  const ok = await desafio(C.B.pendente, "B");
  assert.equal(ok.status, 200, "controle: a prova de B no dominio de B");
  assert.ok(vaza(ok, "B"));
  for (const [host, l] of [[C.A.pendente, "B"], [C.B.pendente, "A"], [C.A.hostSub, "B"], [APP, "B"], [C.A.dominio, "B"]]) {
    const r = await desafio(host, l);
    assert.equal(r.status, 404, `${host} com o token de ${l}: ${r.status}`);
    assert.ok(!vaza(r, "B") && !vaza(r, "A"));
  }
});

test("4f. exportacao: o link assinado de A nao baixa o pacote de B, e no host de B o pacote de A nao sai", async () => {
  cobertas.add("GET /api/public/exportacao/:id");
  const { link: linkA } = C.A.exportacao;
  const u = new URL(linkA, "http://x");
  const comId = (id) => `/api/public/exportacao/${encodeURIComponent(id)}${u.search}`;
  const ateB = Date.parse(C.B.exportacao.expires_at);
  const tentativas = [
    ["id de B com a assinatura de A", comId(C.B.exportacao.id), APP],
    ["validade de B com a assinatura de A", `/api/public/exportacao/${C.B.exportacao.id}?ate=${ateB}&ass=${u.searchParams.get("ass")}`, APP],
    ["sem assinatura", `/api/public/exportacao/${C.B.exportacao.id}?ate=${ateB}`, APP],
    ["assinatura de lixo", `/api/public/exportacao/${C.B.exportacao.id}?ate=${ateB}&ass=${"A".repeat(32)}`, APP],
    ["curinga no id", `/api/public/exportacao/exp_%25?ate=${ateB}&ass=x`, APP],
    ["link de B no host de A", C.B.exportacao.link, C.A.hostSub],
    ["link de B no dominio de A", C.B.exportacao.link, C.A.hostDominio],
  ];
  for (const [onde, url, host] of tentativas) {
    const r = await S.http("GET", url, { host });
    assert.equal(r.status, 403, `${onde}: ${r.status}`);
    assert.equal(r.json.code, "LINK_INVALID", onde);
    assert.ok(!vaza(r, "B") && !vaza(r, "A"), onde);
  }
  // O link de A no host de B responde igual ao link invalido (o host de B so entrega B).
  for (const host of [C.B.hostSub, C.B.hostDominio]) {
    const r = await S.http("GET", linkA, { host });
    assert.equal(r.status, 403, `link de A no host de B (${host}): ${r.status}`);
    assert.ok(!vaza(r, "A"));
  }
  // Controle: o link de A baixa o pacote de A no app (o link do e-mail) e no host de A.
  for (const host of [APP, C.A.hostSub]) {
    const ok = await S.http("GET", linkA, { host });
    assert.equal(ok.status, 200, `controle no ${host}: ${ok.status}`);
    assert.ok(vaza(ok, "A"));
  }
});

test("4d. host de A: toda rota de API fora de /api/public da 404, mesmo com a sessao e a chave de B", async () => {
  falhas.length = 0;
  const livres = new Set(["/api/health", "/api/ready"]);
  const fora = rotas.filter((r) => ehApi(r) && !r.caminho.startsWith("/api/public/") && !livres.has(r.caminho));
  assert.ok(fora.length > 200, `rotas de API fora de /api/public: ${fora.length}`);
  for (const host of [C.A.hostSub, C.A.hostDominio]) {
    for (const r of fora) {
      const url = preencher(r.caminho, { id: C.B.patient, clinicId: C.B.id });
      const resp = await S.http(r.metodo, url, {
        host,
        cookie: C.B.cookie,
        headers: { "X-Clinic-Id": C.B.id, Authorization: `Bearer ${C.B.apiKey}` },
        body: r.metodo === "GET" || r.metodo === "HEAD" ? undefined : {},
      });
      if (resp.status !== 404 || resp.json.code !== "NOT_FOUND") falhar(`host ${host} ${r.metodo} ${url}`, resp, "esperado 404 do portao");
    }
  }
  assert.deepEqual(falhas, []);
});

// ---------------------------------------------------------------------------
// 5. Chave de API
// ---------------------------------------------------------------------------

test("5. chave de API de A nunca alcanca B em /api/v1 (id, cabecalho, query, host)", async () => {
  const comChave = (l, metodo, url, { headers = {}, body, host } = {}) =>
    S.http(metodo, url, { host, body, headers: { Authorization: `Bearer ${C[l].apiKey}`, ...headers } });
  for (const [url, headers] of [
    ["/api/v1/patients", { "X-Clinic-Id": C.B.id }],
    [`/api/v1/patients?clinicId=${C.B.id}`, {}],
    ["/api/v1/appointments", { "X-Clinic-Id": C.B.id }],
    ["/api/v1/clinic", { "X-Clinic-Id": C.B.id }],
  ]) {
    const r = await comChave("A", "GET", url, { headers });
    assert.equal(r.status, 200, `${url}: ${r.status}`);
    assert.ok(!vaza(r, "B"), `${url} com a chave de A trouxe B`);
    assert.ok(vaza(r, "A"), `${url} traz a clinica da chave (A)`);
  }
  const antes = await S.db.one("SELECT status FROM appointments WHERE id = ?", [C.B.appointment]);
  const conf = await comChave("A", "POST", `/api/v1/appointments/${C.B.appointment}/confirm`, { body: {} });
  assert.equal(conf.status, 404);
  assert.deepEqual(await S.db.one("SELECT status FROM appointments WHERE id = ?", [C.B.appointment]), antes);
  const nova = await comChave("A", "POST", "/api/v1/appointments", {
    body: { patientId: C.B.patient, professionalId: C.A.professional, serviceId: C.A.service, startsAt: "2031-01-10T10:00:00-03:00", allowOverlap: true },
  });
  assert.equal(nova.status, 404, `agendar paciente de B com a chave de A: ${nova.status}`);
  // A chave de A no host de B (ou no de A): a API v1 so existe no app.
  for (const host of [C.B.hostSub, C.A.hostSub]) assert.equal((await comChave("A", "GET", "/api/v1/patients", { host })).status, 404);
  // Controle: a chave de B ve B.
  const b = await comChave("B", "GET", "/api/v1/patients");
  assert.ok(vaza(b, "B"));
});

// ---------------------------------------------------------------------------
// 6. Webhooks publicos
// ---------------------------------------------------------------------------

const webhookDe = (l, q = "") => `/api/public/whatsapp/${C[l].id}/webhook${q}`;
const evo = (instancia, id) => ({
  event: "messages.upsert",
  instance: instancia,
  data: { key: { remoteJid: "5521977770000@s.whatsapp.net", id, fromMe: false }, message: { conversation: `Oi ${MARCA.A}` }, pushName: "Invasor" },
});
const generico = (id) => ({ data: { key: { remoteJid: "5521977770000@s.whatsapp.net", id }, message: { conversation: `Oi ${MARCA.A}` }, pushName: "Invasor" } });
const metaCorpo = (id) => ({
  entry: [{ changes: [{ value: { contacts: [{ wa_id: "5521977770000", profile: { name: "Invasor" } }], messages: [{ from: "5521977770000", id, text: { body: `Oi ${MARCA.A}` } }] } }] }],
});
const assinar = (segredo, corpo) => `sha256=${crypto.createHmac("sha256", segredo).update(JSON.stringify(corpo)).digest("hex")}`;

test("6. WhatsApp: token, token gerenciado, assinatura e verify token de A nao entram em B", async () => {
  cobertas.add("POST /api/public/whatsapp/:clinicId/webhook");
  cobertas.add("GET /api/public/whatsapp/:clinicId/webhook");
  const tentativas = [
    ["token generico de A na query", webhookDe("B", `?token=${C.A.waToken}`), generico("W1"), {}],
    ["token generico de A no cabecalho", webhookDe("B"), generico("W2"), { "x-pulso-token": C.A.waToken }],
    ["token gerenciado de A, instancia de B", webhookDe("B", `?token=${C.A.waManaged}`), evo(nomeDaInstancia(C.B.id), "W3"), {}],
    ["token gerenciado de A, instancia de A", webhookDe("B", `?token=${C.A.waManaged}`), evo(nomeDaInstancia(C.A.id), "W4"), {}],
    ["assinatura da Meta com o segredo de A", webhookDe("B"), metaCorpo("W5"), { "x-hub-signature-256": assinar(C.A.metaSecret, metaCorpo("W5")) }],
    ["sem credencial", webhookDe("B"), generico("W6"), {}],
  ];
  for (const host of [APP, C.A.hostSub]) {
    for (const [rotulo, url, body, headers] of tentativas) {
      const r = await S.http("POST", url, { host, body, headers });
      assert.equal(r.status, 401, `${rotulo} (${host}): ${r.status} ${JSON.stringify(r.json)}`);
    }
  }
  // Token gerenciado de A no caminho de A, com a instancia de B no corpo: ignorado (nao vira de B).
  const misturado = await S.http("POST", webhookDe("A", `?token=${C.A.waManaged}`), { body: evo(nomeDaInstancia(C.B.id), "W7") });
  assert.equal(misturado.status, 200);
  assert.equal(misturado.json.queued, 0);
  // Verify token da Meta de A no caminho de B.
  const desafio = await S.http("GET", webhookDe("B", `?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(C.A.metaVerify)}&hub.challenge=4242`));
  assert.equal(desafio.status, 403);
  assert.equal(await jobsDeB(), jobsAntes, "nenhum wa.inbound de B enfileirado");
});

test("6b. Asaas: o evento e da conta da assinatura (A); cliente e referencia de B no corpo nao mexem em B", async () => {
  cobertas.add("POST /api/public/billing/asaas");
  const dataAsaas = () => new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
  const enviar = (corpo, token = TOKEN_ASAAS) => S.http("POST", "/api/public/billing/asaas", { body: corpo, headers: token ? { "asaas-access-token": token } : {} });
  const contaB = () => S.db.one("SELECT * FROM accounts WHERE id = ?", [C.B.conta]);
  const antesB = await contaB();
  const eventos = [
    {
      id: `evt_front_1_${rand}`,
      event: "PAYMENT_OVERDUE",
      dateCreated: dataAsaas(),
      payment: { id: `pay_front_1_${rand}`, subscription: `sub_asaas_front_A_${rand}`, customer: `cus_front_B_${rand}`, externalReference: C.B.conta, value: 99.9, dueDate: "2026-12-10" },
    },
    {
      id: `evt_front_2_${rand}`,
      event: "PAYMENT_OVERDUE",
      dateCreated: dataAsaas(),
      payment: { id: `pay_front_2_${rand}`, customer: `cus_front_A_${rand}`, externalReference: C.B.conta, value: 99.9, dueDate: "2026-12-10" },
    },
  ];
  // Sem o token da plataforma (ou com outro): 401 e nada gravado.
  for (const token of [null, "token-errado", C.A.waToken]) {
    assert.equal((await enviar({ ...eventos[0], id: `evt_front_x_${rand}` }, token)).status, 401);
  }
  assert.equal((await S.db.one("SELECT count(*)::int AS n FROM billing_events WHERE event_id = ?", [`evt_front_x_${rand}`])).n, 0);
  for (const ev of eventos) {
    const r = await enviar(ev);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const linha = await S.db.one("SELECT account_id FROM billing_events WHERE event_id = ?", [ev.id]);
    assert.equal(linha.account_id, C.A.conta, `${ev.id} ficou na conta de A`);
  }
  assert.deepEqual(await contaB(), antesB, "a conta de B nao mudou");
  assert.equal((await S.db.one("SELECT status FROM accounts WHERE id = ?", [C.A.conta])).status, "overdue", "o evento valeu para A");
});

// ---------------------------------------------------------------------------
// Fechamento
// ---------------------------------------------------------------------------

test("dados de B intactos depois de todas as tentativas", async () => {
  await new Promise((r) => setTimeout(r, 300)); // ganchos sem await
  const depois = await retratoDeB();
  const mudou = [];
  for (const t of new Set([...Object.keys(retratoAntes), ...Object.keys(depois)])) {
    // Sessao do dono de B: last_seen_at anda com o uso legitimo (controles) e nao e dado da clinica.
    if (t === "sessions") continue;
    const a = retratoAntes[t] || [];
    const d = depois[t] || [];
    if (JSON.stringify(a) !== JSON.stringify(d)) mudou.push(`${t}: ${a.length} -> ${d.length}; depois ${JSON.stringify(d.filter((x) => !a.includes(x))).slice(0, 300)}`);
  }
  assert.deepEqual(mudou, []);
  assert.equal(await jobsDeB(), jobsAntes);
});

test("controle dos webhooks: as credenciais de B entram em B (a sonda acharia a escrita)", async () => {
  const r = await S.http("POST", webhookDe("B", `?token=${C.B.waToken}`), { body: generico("CTRL-1") });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const meta = await S.http("POST", webhookDe("B"), { body: metaCorpo("CTRL-2"), headers: { "x-hub-signature-256": assinar(C.B.metaSecret, metaCorpo("CTRL-2")) } });
  assert.equal(meta.status, 200, JSON.stringify(meta.json));
  const desafio = await S.http("GET", webhookDe("B", `?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(C.B.metaVerify)}&hub.challenge=4242`));
  assert.equal(desafio.status, 200);
  assert.equal(await jobsDeB(), jobsAntes + 2, "os dois eventos de B entraram na fila de B");
});

test("relatorio: toda rota fora de /api/admin e /api/v1 exercitada por uma passada ou na allowlist com motivo", (t) => {
  const alvo = rotas.filter((r) => ehApi(r) && !daClinica(r));
  const fora = [];
  for (const r of alvo) {
    const k = chave(r.metodo, r.caminho);
    if (cobertas.has(k)) continue;
    if (Object.hasOwn(ALLOWLIST, k)) {
      assert.ok(String(ALLOWLIST[k] || "").trim(), `sem motivo: ${k}`);
      t.diagnostic(`allowlist: ${k} (${ALLOWLIST[k]})`);
      continue;
    }
    fora.push(k);
  }
  for (const k of Object.keys(ALLOWLIST)) {
    if (k.startsWith("_")) continue;
    assert.ok(alvo.some((r) => chave(r.metodo, r.caminho) === k), `allowlist cita rota que nao existe: ${k}`);
    assert.ok(!cobertas.has(k), `allowlist cita rota que a suite ja cobre: ${k}`);
  }
  t.diagnostic(`rotas de fronteira cobertas ${alvo.length - fora.length - Object.keys(ALLOWLIST).filter((k) => !k.startsWith("_")).length} + allowlist ${Object.keys(ALLOWLIST).filter((k) => !k.startsWith("_")).length} / total ${alvo.length}`);
  assert.deepEqual(fora, [], "rotas de fronteira sem passada nem allowlist");
});
