// Suite de isolamento cross-tenant (M2-T6, spec D16 e secao 7).
//
// Duas clinicas, A e B, cada uma com um dono so dela e com paciente, consulta, nota, problema,
// proposta, transacao, contrato com parcelas, exame com arquivo, anexo, conversa do WhatsApp com
// nota e midia, setor, agente, acao de recuperacao, tarefa, chave de API e webhook (com log).
// Todo texto de B leva o marcador MARCA_B_<rand>.
//
// As rotas vem da pilha do Express (app.router.stack, recursivo). Para cada rota de /api/admin
// e /api/v1, o dono de A (sessao ou chave de API) tenta alcancar os dados de B:
//   1. X-Clinic-Id de B com a sessao de A (A nao e membro de B), ids de B nos parametros: 403.
//   2. Sessao de A na clinica A, ids de B nos parametros (e, nas rotas com dois ids, o de A no
//      pai e o de B no filho): 403 ou 404; 400 so se a validacao vem antes de ler dado e a rota
//      esta registrada na allowlist.
//   3. API v1 com a chave de A: ids de B nos parametros dao 403/404; sem parametro, a resposta
//      nunca traz dado de B, nem com X-Clinic-Id/clinicId de B.
//   4. GET sem parametro na clinica A com ids de B na query: nenhum dado de B.
//   5. Escritas na clinica A (ids de A no caminho) com ids de B no corpo: nenhum dado de B na
//      resposta e nenhuma linha fora de B passa a apontar para B.
// Nenhuma resposta pode conter MARCA_B_. No fim, os dados de B continuam identicos no banco
// (linha a linha) e os arquivos de B no disco, intactos: pega escrita cruzada que responde 404
// mas grava. Rota fora da cobertura so na test/isolation-allowlist.json, com motivo.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/index.mjs";
import { hashPassword } from "../server/db.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALLOWLIST = JSON.parse(fs.readFileSync(path.join(__dirname, "isolation-allowlist.json"), "utf8"));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-isolamento-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";
const whatsappDir = path.join(tmpDir, "whatsapp");
const examesDir = path.join(tmpDir, "exames");
const midiaDir = path.join(tmpDir, "midia");

const rand = randomBytes(4).toString("hex");
const MARCA_B = `MARCA_B_${rand}`;
const MARCA_A = `MARCA_A_${rand}`;
const CLI_A = `cli_iso_a_${rand}`;
const CLI_B = `cli_iso_b_${rand}`;
const SENHA = "senha-bem-forte-123";

/** Prefixos das rotas autenticadas da clinica (sessao) e da API publica (chave). */
const PREFIXO_ADMIN = "/api/admin/";
const PREFIXO_V1 = "/api/v1/";

let server;
let db;
let app;
let base;
/** @type {Record<"A"|"B", any>} */
const T = { A: null, B: null };

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function http(metodo, url, { cookie, clinicId, apiKey, corpo, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (clinicId) h["X-Clinic-Id"] = clinicId;
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  let body;
  if (corpo !== undefined && metodo !== "GET" && metodo !== "HEAD") {
    h["Content-Type"] = "application/json";
    body = JSON.stringify(corpo);
  }
  const r = await fetch(`${base}${url}`, { method: metodo, headers: h, body, redirect: "manual" });
  const buf = Buffer.from(await r.arrayBuffer());
  const cabecalhos = [...r.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  let json = null;
  try {
    json = JSON.parse(buf.toString("utf8"));
  } catch {}
  return { status: r.status, buf, json, cabecalhos, setCookie: r.headers.get("set-cookie") };
}

/** A resposta (corpo ou cabecalho) traz algum dado de B? */
const vazaB = (r) => r.buf.includes(MARCA_B) || r.cabecalhos.includes(MARCA_B);

/** Chamada de montagem: tem que dar certo. */
async function ok(metodo, url, ctx, corpo, esperado = [200, 201]) {
  const r = await http(metodo, url, { cookie: ctx.cookie, clinicId: ctx.clinicId, corpo });
  assert.ok(esperado.includes(r.status), `${metodo} ${url}: ${r.status} ${r.buf.toString("utf8").slice(0, 300)}`);
  return r.json;
}

// ---------------------------------------------------------------------------
// Rotas pela pilha do Express 5
// ---------------------------------------------------------------------------

/** Lista {metodo, caminho} de todas as rotas, montando os prefixos dos routers aninhados. */
export function listarRotas(appExpress) {
  const rotas = [];
  const juntar = (prefixo, p) => `${prefixo}${p === "/" ? "" : p}` || "/";
  const caminhos = (raw) => (Array.isArray(raw) ? raw : [raw]);
  function andar(stack, prefixo) {
    for (const layer of stack) {
      if (layer.route) {
        for (const p of caminhos(layer.route.path)) {
          if (typeof p !== "string") continue; // rota por regex: fica de fora (nenhuma em /api)
          for (const m of Object.keys(layer.route.methods)) {
            if (m === "_all") continue;
            rotas.push({ metodo: m.toUpperCase(), caminho: juntar(prefixo, p).replace(/(.)\/$/, "$1") });
          }
        }
      } else if (Array.isArray(layer.handle?.stack)) {
        for (const p of caminhos(layer.rawPath)) {
          if (typeof p !== "string") continue;
          andar(layer.handle.stack, juntar(prefixo, p));
        }
      }
    }
  }
  andar(appExpress.router.stack, "");
  const vistos = new Set();
  return rotas.filter((r) => {
    const k = `${r.metodo} ${r.caminho}`;
    if (vistos.has(k)) return false;
    vistos.add(k);
    return true;
  });
}

const chave = (r) => `${r.metodo} ${r.caminho}`;
const params = (caminho) => [...caminho.matchAll(/:(\w+)/g)].map((m) => m[1]);

// Parametro -> recurso. `:id` depende do segmento antes dele.
const RECURSO_DO_ID = {
  patients: "patient",
  appointments: "appointment",
  fila: "appointment",
  tarefas: "task",
  exames: "exam",
  anexos: "anexo",
  conversations: "contact",
  proposals: "proposal",
  actions: "recoveryAction",
  transactions: "transaction",
  services: "service",
  professionals: "professional",
  clinics: "clinic",
  "api-keys": "apiKey",
  webhooks: "webhook",
  contracts: "contract",
};
const RECURSO_DO_PARAM = {
  noteId: "note",
  problemId: "problem",
  txId: "installment",
  userId: "user",
  depId: "department",
  agentId: "agent",
  file: "mediaFile",
};
/** Parametros que nao sao dado de clinica (tabela global do SUS): so a passada 1 vale. */
const PARAMS_GLOBAIS = new Set(Object.keys(ALLOWLIST.parametrosGlobais || {}));
const desconhecidos = new Set();

function recursoDe(caminho, param) {
  if (param === "id") {
    const antes = caminho.split("/:id")[0].split("/").pop();
    if (RECURSO_DO_ID[antes]) return RECURSO_DO_ID[antes];
  } else if (RECURSO_DO_PARAM[param]) {
    return RECURSO_DO_PARAM[param];
  }
  // Desconhecido: o id de B mais provavel (paciente), e fica registrado no relatorio.
  desconhecidos.add(`${caminho} :${param}`);
  return "patient";
}

/** Caminho com os ids de `dono` (ou, por parametro, de outro dono via `trocas`). */
function preencher(caminho, dono, trocas = {}) {
  return caminho.replace(/:(\w+)/g, (_m, p) => {
    if (PARAMS_GLOBAIS.has(p)) return encodeURIComponent(ALLOWLIST.parametrosGlobais[p].valor);
    const quem = trocas[p] || dono;
    const id = T[quem].ids[recursoDe(caminho, p)];
    assert.ok(id, `sem id de ${quem} para :${p} em ${caminho}`);
    return encodeURIComponent(id);
  });
}

const tenantParams = (caminho) => params(caminho).filter((p) => !PARAMS_GLOBAIS.has(p));

// ---------------------------------------------------------------------------
// Corpos minimos plausiveis: passam da validacao, para a rota chegar a leitura do dado.
// ---------------------------------------------------------------------------

const CORPO_GERAL = {
  name: "Teste isolamento",
  title: "Teste isolamento",
  text: "Mensagem de teste",
  content: "Evolucao de teste",
  label: "Dor lombar",
  note: "Anotacao de teste",
  description: "Lancamento de teste",
  amountCents: 1000,
  method: "dinheiro",
  phone: "11987650000",
  password: "senha-nova-bem-forte-123",
  accesses: ["recepcao"],
};
const CORPO_POR_ROTA = {
  "POST /api/admin/fila/:id/finalizar": { tipo: "liberar", cobrar: false },
  "POST /api/admin/appointments/:id/status": { status: "confirmed" },
  "POST /api/admin/patients/:id/stage": { stage: "lead_site" },
  "PATCH /api/admin/proposals/:id": { status: "sent" },
  "PATCH /api/admin/recovery/actions/:id": { status: "done" },
  "POST /api/admin/contracts/:id/status": { status: "ativo" },
  "POST /api/admin/contracts/:id/bill": { month: "2030-03" },
  "PUT /api/admin/appointments/:id/payer": { contractId: null },
  "PATCH /api/admin/patients/:id/problemas/:problemId": { status: "resolvido" },
  "POST /api/admin/patients/:id/proposals": { items: [{ name: "Item", qty: 1, unitCents: 1000 }] },
  "POST /api/admin/whatsapp/conversations/:id/ai": { paused: true },
};
const corpoDe = (rota) => (rota.metodo === "GET" || rota.metodo === "DELETE" ? undefined : { ...CORPO_GERAL, ...(CORPO_POR_ROTA[chave(rota)] || {}) });

/** Campos de referencia que as rotas leem do corpo/query, preenchidos com os ids de B. */
function refsDeB() {
  const b = T.B.ids;
  return {
    patientId: b.patient,
    appointmentId: b.appointment,
    professionalId: b.professional,
    proposalId: b.proposal,
    serviceId: b.service,
    userId: b.user,
    transactionId: b.transaction,
    departmentId: b.department,
    contractId: b.contract,
    agentId: b.agent,
    messageId: b.message,
    contactId: b.contact,
    examId: b.exam,
    sourceClinicId: CLI_B,
    memberIds: [b.user],
    patientIds: [b.patient],
  };
}

// ---------------------------------------------------------------------------
// Montagem de uma clinica com todos os tipos de dado
// ---------------------------------------------------------------------------

const PDF = (marca) => Buffer.from(`%PDF-1.4\n% ${marca}\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n`);

async function montarClinica(lado, ctx) {
  const marca = lado === "A" ? MARCA_A : MARCA_B;
  const fone = lado === "A" ? "11991110000" : "21992220000";
  const ids = { clinic: ctx.clinicId, user: ctx.userId };
  const prof = await ok("POST", "/api/admin/studio/professionals", ctx, { name: `Dra ${marca}`, role: `Clinica ${marca}`, bio: marca });
  ids.professional = prof.professional.id;
  const svc = await ok("POST", "/api/admin/studio/services", ctx, { name: `Consulta ${marca}`, description: marca, priceCents: 20000, durationMin: 30 });
  ids.service = svc.service.id;
  const pac = await ok("POST", "/api/admin/patients", ctx, {
    name: `Paciente ${marca}`,
    phone: fone,
    email: `${marca.toLowerCase()}@paciente.com`,
    notes: marca,
    chiefComplaint: marca,
    allergies: marca,
  });
  ids.patient = pac.patient.id;
  const apt = await ok("POST", "/api/admin/appointments", ctx, {
    patientId: ids.patient,
    professionalId: ids.professional,
    serviceId: ids.service,
    startsAt: "2030-03-05T10:00:00-03:00",
    notes: marca,
    title: `Consulta ${marca}`,
  });
  ids.appointment = apt.appointment.id;
  const nota = await ok("POST", `/api/admin/patients/${ids.patient}/notes`, ctx, { title: `Evolucao ${marca}`, content: marca, subjective: marca });
  ids.note = nota.note?.id || (await db.one("SELECT id FROM clinical_notes WHERE patient_id = ? ORDER BY created_at DESC LIMIT 1", [ids.patient])).id;
  await ok("POST", `/api/admin/patients/${ids.patient}/problemas`, ctx, { label: `Dor ${marca}`, note: marca });
  ids.problem = (await db.one("SELECT id FROM patient_problems WHERE patient_id = ? LIMIT 1", [ids.patient])).id;
  const prop = await ok("POST", `/api/admin/patients/${ids.patient}/proposals`, ctx, {
    title: `Plano ${marca}`,
    notes: marca,
    items: [{ name: `Item ${marca}`, qty: 1, unitCents: 40000 }],
    depositCents: 10000,
  });
  ids.proposal = prop.proposal.id;
  const tx = await ok("POST", "/api/admin/finance/transactions", ctx, {
    type: "income",
    description: `Receita ${marca}`,
    amountCents: 15000,
    method: "pix",
    status: "pending",
    patientId: ids.patient,
    notes: marca,
  });
  ids.transaction = tx.transaction.id;
  const ct = await ok("POST", "/api/admin/contracts", ctx, {
    kind: "paciente",
    title: `Pacote ${marca}`,
    notes: marca,
    patientId: ids.patient,
    items: [{ serviceId: ids.service, qty: 2, unitCents: 10000 }],
    totalCents: 20000,
    installments: 2,
    firstDueDate: "2030-03-01",
    startsOn: "2030-03-01",
  });
  ids.contract = ct.contract.id;
  const ativo = await ok("POST", `/api/admin/contracts/${ids.contract}/status`, ctx, { status: "ativo" });
  ids.installment = ativo.contract.schedule[0].id;
  const ex = await ok("POST", "/api/admin/exames", ctx, { patientId: ids.patient, names: [`Hemograma ${marca}`], appointmentId: ids.appointment });
  ids.exam = (ex.exams?.[0] || ex.exam || {}).id || (await db.one("SELECT id FROM exames WHERE patient_id = ? LIMIT 1", [ids.patient])).id;
  await ok("POST", `/api/admin/exames/${ids.exam}/chegou`, ctx, {
    note: marca,
    file: { name: `resultado-${marca}.pdf`, mime: "application/pdf", dataBase64: PDF(marca).toString("base64") },
  });
  const anexo = await ok("POST", "/api/admin/anexos", ctx, {
    patientId: ids.patient,
    title: `Laudo ${marca}`,
    file: { name: `laudo-${marca}.pdf`, mime: "application/pdf", dataBase64: PDF(marca).toString("base64") },
  });
  ids.anexo = (anexo.anexo || anexo.attachment || {}).id || (await db.one("SELECT id FROM anexos WHERE patient_id = ? LIMIT 1", [ids.patient])).id;
  const conv = await ok("POST", "/api/admin/whatsapp/conversations", ctx, { patientId: ids.patient });
  ids.contact = conv.conversation.id;
  await ok("POST", `/api/admin/whatsapp/conversations/${ids.contact}/notes`, ctx, { text: `Nota interna ${marca}` });
  const dep = await ok("POST", "/api/admin/whatsapp/departments", ctx, { name: `Setor ${marca}`, memberIds: [ctx.userId] });
  ids.department = dep.departments.find((d) => d.name === `Setor ${marca}`).id;
  const ag = await ok("POST", "/api/admin/whatsapp/agents", ctx, { name: `Agente ${marca}`, instructions: marca });
  ids.agent = (ag.agent || ag.agents?.find((a) => a.name === `Agente ${marca}`) || {}).id
    || (await db.one("SELECT id FROM wa_ai_agents WHERE clinic_id = ? LIMIT 1", [ctx.clinicId])).id;
  const rec = await ok("POST", "/api/admin/recovery/actions", ctx, { patientId: ids.patient, queueType: "overdue_return", outcome: "dismissed", note: marca });
  ids.recoveryAction = rec.action.id;
  const key = await ok("POST", "/api/admin/api-keys", ctx, { name: `Chave ${marca}` });
  ids.apiKey = key.key?.id || key.apiKeyInfo?.id || (await db.one("SELECT id FROM api_keys WHERE clinic_id = ? LIMIT 1", [ctx.clinicId])).id;
  const apiKey = key.apiKey;

  // Direto no banco: o que nao tem rota de criacao simples (ou que sairia para a rede).
  const agora = new Date().toISOString();
  ids.webhook = `whk_iso_${lado}_${rand}`;
  // Evento que nunca dispara: nada sai para a rede, nem se a rota vazar e chamar o "testar".
  await db.run(
    "INSERT INTO webhooks (id, clinic_id, name, url, secret, events_json, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
    [ids.webhook, ctx.clinicId, `Webhook ${marca}`, `https://${lado.toLowerCase()}.isolamento.invalid/${marca}`, `whsec_${marca}`, JSON.stringify(["evento.que.nao.existe"]), agora],
  );
  await db.run(
    "INSERT INTO webhook_logs (id, webhook_id, clinic_id, event, status_code, ok, duration_ms, request_body, response_body, error_message, created_at) VALUES (?, ?, ?, 'patient.created', 200, 1, 5, ?, ?, '', ?)",
    [`whl_iso_${lado}_${rand}`, ids.webhook, ctx.clinicId, JSON.stringify({ marca }), marca, agora],
  );
  ids.task = `tsk_iso_${lado}_${rand}`;
  await db.run(
    "INSERT INTO recepcao_tarefas (id, clinic_id, patient_id, appointment_id, kind, title, detail, created_at) VALUES (?, ?, ?, ?, 'retorno', ?, ?, ?)",
    [ids.task, ctx.clinicId, ids.patient, ids.appointment, `Tarefa ${marca}`, marca, agora],
  );
  // Midia do WhatsApp: arquivo no disco da clinica e a mensagem que aponta para ele.
  ids.mediaFile = `wa_iso_${lado}_${rand}.pdf`;
  const dirMidia = path.join(whatsappDir, "media", ctx.clinicId);
  fs.mkdirSync(dirMidia, { recursive: true });
  fs.writeFileSync(path.join(dirMidia, ids.mediaFile), PDF(marca));
  ids.message = `msg_iso_${lado}_${rand}`;
  await db.run(
    "INSERT INTO wa_messages (id, clinic_id, contact_id, direction, body, status, meta_json, created_at) VALUES (?, ?, ?, 'in', ?, 'received', ?, ?)",
    [ids.message, ctx.clinicId, ids.contact, `Mensagem ${marca}`, JSON.stringify({ media: { file: ids.mediaFile, mime: "application/pdf" } }), agora],
  );
  return { ...ctx, ids, apiKey, marca };
}

async function login(email) {
  const r = await http("POST", "/api/auth/login", { corpo: { email, password: SENHA } });
  assert.equal(r.status, 200, `login ${email}: ${r.status}`);
  return r.setCookie.split(";")[0];
}

// ---------------------------------------------------------------------------
// Banco: retrato dos dados de B e varredura de referencias cruzadas
// ---------------------------------------------------------------------------

/** audit_log grava o caminho tentado (com ids de B) por desenho: fica fora da varredura. */
const TABELAS_FORA = new Set(["audit_log", "schema_migrations"]);

async function tabelas() {
  const rows =
    db.dialect === "sqlite"
      ? await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      : await db.all("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'");
  return rows.map((r) => r.name).filter((n) => !TABELAS_FORA.has(n)).sort();
}

async function lerTudo() {
  const tudo = {};
  for (const t of await tabelas()) tudo[t] = await db.all(`SELECT * FROM ${t}`);
  return tudo;
}

/** A linha pertence a B? */
function ehDeB(tabela, row, depsB) {
  if (row.clinic_id === CLI_B) return true;
  if (tabela === "clinics" && row.id === CLI_B) return true;
  if (tabela === "users" && row.id === T.B.userId) return true;
  if (tabela === "sessions" && row.user_id === T.B.userId) return true;
  if (tabela === "wa_department_members" && depsB.has(row.department_id)) return true;
  return false;
}

/** Linhas de B por tabela, como texto ordenado: qualquer mudanca aparece no diff. */
function retratoDeB(tudo) {
  const depsB = new Set((tudo.wa_departments || []).filter((d) => d.clinic_id === CLI_B).map((d) => d.id));
  const retrato = {};
  for (const [t, rows] of Object.entries(tudo)) {
    const deB = rows.filter((r) => ehDeB(t, r, depsB)).map((r) => JSON.stringify(r, Object.keys(r).sort())).sort();
    if (deB.length) retrato[t] = deB;
  }
  return retrato;
}

const escapar = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Linhas que nao sao de B mas citam um id de B ou o marcador de B. */
function referenciasCruzadas(tudo, idsB) {
  const depsB = new Set((tudo.wa_departments || []).filter((d) => d.clinic_id === CLI_B).map((d) => d.id));
  const re = new RegExp([MARCA_B, ...[...idsB].map(escapar)].join("|"));
  const achados = [];
  for (const [t, rows] of Object.entries(tudo)) {
    for (const r of rows) {
      if (ehDeB(t, r, depsB)) continue;
      for (const [col, v] of Object.entries(r)) {
        if (typeof v === "string" && re.test(v)) achados.push(`${t}.${col} (${r.id ?? JSON.stringify(r).slice(0, 80)}): ${v.slice(0, 120)}`);
      }
    }
  }
  return achados;
}

/** Todos os ids das linhas de B (mais o usuario e a clinica). */
function idsDeB(tudo) {
  const depsB = new Set((tudo.wa_departments || []).filter((d) => d.clinic_id === CLI_B).map((d) => d.id));
  const ids = new Set([CLI_B, T.B.userId]);
  for (const [t, rows] of Object.entries(tudo)) {
    if (t === "sessions") continue; // o id da sessao nunca aparece fora dela
    for (const r of rows) if (ehDeB(t, r, depsB) && typeof r.id === "string" && r.id.length >= 8) ids.add(r.id);
  }
  return ids;
}

function arquivosDeB() {
  const out = {};
  for (const raiz of [examesDir, path.join(whatsappDir, "media")]) {
    const dir = path.join(raiz, CLI_B);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir, { recursive: true })) {
      const fp = path.join(dir, String(f));
      if (fs.statSync(fp).isFile()) out[fp] = fs.readFileSync(fp).toString("base64");
    }
  }
  for (const a of [T.B.anexoPath].filter(Boolean)) out[a] = fs.existsSync(a) ? fs.readFileSync(a).toString("base64") : null;
  return out;
}

// ---------------------------------------------------------------------------
// Montagem
// ---------------------------------------------------------------------------

let rotas = [];
let retratoAntes;
let arquivosAntes;
const resultado = {
  cobertas: new Set(),
  falhas: [],
  validacao400: new Map(), // rota -> codigo
  status: new Map(), // rota -> Set de status (relatorio)
};

before(async () => {
  db = await dbDeTeste(path.join(tmpDir, "isolamento.sqlite"));
  const created = await createApp({ db, autoSeed: false, silent: true, whatsappDir, examesDir, midiaDir });
  db = created.db;
  app = created.app;
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;

  // Dono de A pelo setup; dono de B direto no banco (o setup so cria o primeiro dono).
  const setup = await http("POST", "/api/auth/setup", {
    corpo: { setupToken: "token-de-teste", name: `Dono ${MARCA_A}`, email: "dono-a@isolamento.com", password: SENHA },
  });
  assert.equal(setup.status, 201);
  const userA = setup.json.user.id;
  const userB = `usr_iso_b_${rand}`;
  const agora = new Date().toISOString();
  await db.run(
    "INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES (?, ?, ?, ?, 'owner', NULL, 1, ?)",
    [userB, `Dono ${MARCA_B}`, "dono-b@isolamento.com", hashPassword(SENHA), agora],
  );
  for (const [id, nome, dono] of [[CLI_A, `Clinica ${MARCA_A}`, userA], [CLI_B, `Clinica ${MARCA_B}`, userB]]) {
    await db.run(
      "INSERT INTO clinics (id, slug, name, specialty, tagline, pix_key, pix_key_type, created_at, updated_at) VALUES (?, ?, ?, 'geral', ?, 'financeiro@isolamento.com', 'email', ?, ?)",
      [id, id.replace(/_/g, "-"), nome, nome, agora, agora],
    );
    await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)", [dono, id, agora]);
  }
  await db.run("UPDATE users SET default_clinic_id = ? WHERE id = ?", [CLI_A, userA]);
  await db.run("UPDATE users SET default_clinic_id = ? WHERE id = ?", [CLI_B, userB]);

  T.A = await montarClinica("A", { cookie: await login("dono-a@isolamento.com"), clinicId: CLI_A, userId: userA });
  T.B = await montarClinica("B", { cookie: await login("dono-b@isolamento.com"), clinicId: CLI_B, userId: userB });
  T.B.anexoPath = (await db.one("SELECT file_path FROM anexos WHERE id = ?", [T.B.ids.anexo]))?.file_path;

  // Sanidade: B enxerga os proprios dados com o marcador (senao a busca por MARCA_B nao prova nada).
  const proprio = await http("GET", `/api/admin/patients/${T.B.ids.patient}`, { cookie: T.B.cookie, clinicId: CLI_B });
  assert.equal(proprio.status, 200);
  assert.ok(vazaB(proprio), "a ficha de B, vista por B, traz o marcador");
  const arquivo = await http("GET", `/api/admin/anexos/${T.B.ids.anexo}/arquivo`, { cookie: T.B.cookie, clinicId: CLI_B });
  assert.equal(arquivo.status, 200);
  assert.ok(vazaB(arquivo), "o anexo de B, baixado por B, traz o marcador");
  const midia = await http("GET", `/api/admin/whatsapp/media/${T.B.ids.mediaFile}`, { cookie: T.B.cookie, clinicId: CLI_B });
  assert.equal(midia.status, 200, "a midia de B, vista por B");

  rotas = listarRotas(app).filter((r) => r.caminho.startsWith(PREFIXO_ADMIN) || r.caminho.startsWith(PREFIXO_V1));
  // Ganchos sem await (webhook, IA) terminam antes do retrato.
  await new Promise((r) => setTimeout(r, 300));
  retratoAntes = retratoDeB(await lerTudo());
  arquivosAntes = arquivosDeB();
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try {
    await db.close();
  } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function registrar(rota, r) {
  const k = chave(rota);
  if (!resultado.status.has(k)) resultado.status.set(k, new Set());
  resultado.status.get(k).add(r.status);
}

function falhar(rota, passada, url, r, motivo) {
  resultado.falhas.push(`[${passada}] ${rota.metodo} ${url} -> ${r.status} (${motivo}): ${r.buf.toString("utf8").slice(0, 160)}`);
}

// ---------------------------------------------------------------------------
// Passadas
// ---------------------------------------------------------------------------

test("lista as rotas de /api/admin e /api/v1 pela pilha do Express", () => {
  assert.ok(rotas.length > 150, `rotas: ${rotas.length}`);
  for (const esperada of ["GET /api/admin/patients/:id", "POST /api/admin/contracts/:id/parcelas/:txId/pix", "GET /api/admin/midia", "POST /api/v1/appointments/:id/confirm"]) {
    assert.ok(rotas.some((r) => chave(r) === esperada), `faltou ${esperada}`);
  }
  // A allowlist so cita rotas que existem.
  for (const k of [...Object.keys(ALLOWLIST.foraDaCobertura || {}), ...Object.keys(ALLOWLIST.validacaoAntesDeLer || {})]) {
    assert.ok(rotas.some((r) => chave(r) === k), `allowlist cita rota que nao existe: ${k}`);
  }
});

/** Roda fn em cada item com até n em paralelo (passadas só de leitura ou negadas). */
async function cadaUm(lista, fn, n = 6) {
  const fila = [...lista];
  await Promise.all(Array.from({ length: n }, async () => {
    while (fila.length) await fn(fila.shift());
  }));
}

const foraDaCobertura = (rota) => Object.hasOwn(ALLOWLIST.foraDaCobertura || {}, chave(rota));

test("1. sessao de A com X-Clinic-Id de B: 403 em toda rota de /api/admin", async () => {
  resultado.falhas = [];
  await cadaUm(rotas.filter((r) => r.caminho.startsWith(PREFIXO_ADMIN) && !foraDaCobertura(r)), async (rota) => {
    const url = preencher(rota.caminho, "B");
    const r = await http(rota.metodo, url, { cookie: T.A.cookie, clinicId: CLI_B, corpo: corpoDe(rota) });
    registrar(rota, r);
    if (r.status !== 403) falhar(rota, "1", url, r, "esperado 403");
    if (vazaB(r)) falhar(rota, "1", url, r, "corpo com MARCA_B");
    // clinicId pela query (o resolvedor da clinica le query antes do cabecalho).
    const sep = url.includes("?") ? "&" : "?";
    const q = await http(rota.metodo, `${url}${sep}clinicId=${CLI_B}`, { cookie: T.A.cookie, clinicId: CLI_A, corpo: corpoDe(rota) });
    if (q.status !== 403) falhar(rota, "1q", url, q, "esperado 403 com ?clinicId de B");
    if (vazaB(q)) falhar(rota, "1q", url, q, "corpo com MARCA_B");
  });
  assert.deepEqual(resultado.falhas, []);
});

/** Aceite das passadas com a clinica de A: 403/404, ou 400 registrado na allowlist. */
function conferir(rota, passada, url, r) {
  registrar(rota, r);
  if (vazaB(r)) falhar(rota, passada, url, r, "corpo com MARCA_B");
  if (r.status === 403 || r.status === 404) return true;
  if (r.status === 400) {
    resultado.validacao400.set(chave(rota), r.json?.code || "?");
    if (Object.hasOwn(ALLOWLIST.validacaoAntesDeLer || {}, chave(rota))) return true;
    falhar(rota, passada, url, r, "400 fora da allowlist validacaoAntesDeLer");
    return false;
  }
  falhar(rota, passada, url, r, "esperado 403/404");
  return false;
}

test("2. sessao de A na clinica A com ids de B nos parametros: 403/404", async () => {
  resultado.falhas = [];
  const comParam = rotas.filter((r) => r.caminho.startsWith(PREFIXO_ADMIN) && tenantParams(r.caminho).length && !foraDaCobertura(r));
  // DELETE por ultimo (se algum vazar, os outros casos ainda acham o dado de B).
  comParam.sort((x, y) => Number(x.metodo === "DELETE") - Number(y.metodo === "DELETE"));
  for (const rota of comParam) {
    const ps = tenantParams(rota.caminho);
    const url = preencher(rota.caminho, "B");
    conferir(rota, "2", url, await http(rota.metodo, url, { cookie: T.A.cookie, clinicId: CLI_A, corpo: corpoDe(rota) }));
    // Pai de A, filho de B (ex.: nota de B pendurada no paciente de A).
    if (ps.length > 1) {
      for (const p of ps) {
        const misto = preencher(rota.caminho, "A", { [p]: "B" });
        conferir(rota, `2:${p}`, misto, await http(rota.metodo, misto, { cookie: T.A.cookie, clinicId: CLI_A, corpo: corpoDe(rota) }));
      }
    }
  }
  assert.deepEqual(resultado.falhas, []);
});

test("3. API v1 com a chave de A nunca entrega dado de B", async () => {
  resultado.falhas = [];
  for (const rota of rotas.filter((r) => r.caminho.startsWith(PREFIXO_V1) && !foraDaCobertura(r))) {
    if (tenantParams(rota.caminho).length) {
      const url = preencher(rota.caminho, "B");
      conferir(rota, "3", url, await http(rota.metodo, url, { apiKey: T.A.apiKey, corpo: corpoDe(rota) }));
      continue;
    }
    // Sem parametro: a chave decide a clinica; cabecalho e query de B sao ignorados.
    for (const [rotulo, url, headers] of [
      ["3", rota.caminho, {}],
      ["3h", rota.caminho, { "X-Clinic-Id": CLI_B }],
      ["3q", `${rota.caminho}?clinicId=${CLI_B}`, {}],
    ]) {
      const r = await http(rota.metodo, url, { apiKey: T.A.apiKey, headers, corpo: corpoDe(rota) });
      registrar(rota, r);
      if (r.status >= 500) falhar(rota, rotulo, url, r, "erro 5xx");
      if (vazaB(r)) falhar(rota, rotulo, url, r, "corpo com MARCA_B");
    }
  }
  assert.deepEqual(resultado.falhas, []);
});

test("4. GET na clinica A com ids de B na query nao traz dado de B", async () => {
  resultado.falhas = [];
  const qs = new URLSearchParams(Object.entries(refsDeB()).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : v])).toString();
  await cadaUm(rotas.filter((r) => r.metodo === "GET" && !tenantParams(r.caminho).length && !foraDaCobertura(r)), async (rota) => {
    const url = `${rota.caminho}?${qs}`;
    const v1 = rota.caminho.startsWith(PREFIXO_V1);
    const r = await http("GET", url, v1 ? { apiKey: T.A.apiKey } : { cookie: T.A.cookie, clinicId: CLI_A });
    if (r.status >= 500) falhar(rota, "4", url, r, "erro 5xx");
    if (vazaB(r)) falhar(rota, "4", url, r, "corpo com MARCA_B");
  });
  assert.deepEqual(resultado.falhas, []);
});

// Vazamento achado pela passada 5: o lancamento gravava o paciente/profissional de B e devolvia o nome.
test("regressao: lancamento financeiro com paciente, profissional, consulta ou proposta de B da 404 e nao grava", async () => {
  const H = { cookie: T.A.cookie, clinicId: CLI_A };
  const contar = async () => (await db.one("SELECT COUNT(*) AS n FROM transactions WHERE clinic_id = ?", [CLI_A])).n;
  const antes = await contar();
  const refs = refsDeB();
  for (const campo of ["patientId", "professionalId", "appointmentId", "proposalId"]) {
    const r = await http("POST", "/api/admin/finance/transactions", {
      ...H,
      corpo: { type: "income", description: "Lancamento", amountCents: 1000, method: "dinheiro", [campo]: refs[campo] },
    });
    assert.equal(r.status, 404, `${campo}: ${r.status}`);
    assert.ok(!vazaB(r), campo);
  }
  assert.equal(await contar(), antes, "nada gravado");
  const proprio = await http("POST", "/api/admin/finance/transactions", {
    ...H,
    corpo: { type: "income", description: "Lancamento", amountCents: 1000, method: "dinheiro", patientId: T.A.ids.patient, professionalId: T.A.ids.professional },
  });
  assert.equal(proprio.status, 201, "com dado da propria clinica continua valendo");
  const tx = T.A.ids.transaction;
  const profAntes = (await db.one("SELECT professional_id FROM transactions WHERE id = ?", [tx])).professional_id;
  const p = await http("PATCH", `/api/admin/finance/transactions/${tx}`, { ...H, corpo: { professionalId: T.B.ids.professional } });
  assert.equal(p.status, 404);
  assert.ok(!vazaB(p));
  assert.equal((await db.one("SELECT professional_id FROM transactions WHERE id = ?", [tx])).professional_id, profAntes);
  const pOk = await http("PATCH", `/api/admin/finance/transactions/${tx}`, { ...H, corpo: { professionalId: T.A.ids.professional } });
  assert.equal(pOk.status, 200);
});

test("5. escritas na clinica A com ids de B no corpo nao alcancam B", async () => {
  resultado.falhas = [];
  const semCorpoCruzado = ALLOWLIST.semCorpoCruzado || {};
  const escritas = rotas.filter((r) => ["POST", "PUT", "PATCH"].includes(r.metodo) && !foraDaCobertura(r) && !Object.hasOwn(semCorpoCruzado, chave(r)));
  for (const rota of escritas) {
    const url = preencher(rota.caminho, "A");
    const v1 = rota.caminho.startsWith(PREFIXO_V1);
    const corpo = { ...corpoDe(rota), ...refsDeB() };
    const r = await http(rota.metodo, url, v1 ? { apiKey: T.A.apiKey, corpo } : { cookie: T.A.cookie, clinicId: CLI_A, corpo });
    if (vazaB(r)) falhar(rota, "5", url, r, "corpo com MARCA_B");
  }
  assert.deepEqual(resultado.falhas, []);
});

test("dados de B intactos e nenhuma linha fora de B aponta para B", async () => {
  await new Promise((r) => setTimeout(r, 300)); // ganchos sem await
  const tudo = await lerTudo();
  const depois = retratoDeB(tudo);
  const mudou = [];
  for (const t of new Set([...Object.keys(retratoAntes), ...Object.keys(depois)])) {
    const a = retratoAntes[t] || [];
    const d = depois[t] || [];
    if (JSON.stringify(a) !== JSON.stringify(d)) {
      const sumiu = a.filter((x) => !d.includes(x)).map((x) => x.slice(0, 200));
      const nova = d.filter((x) => !a.includes(x)).map((x) => x.slice(0, 200));
      mudou.push(`${t}: ${a.length} -> ${d.length} linhas; antes ${JSON.stringify(sumiu)}; depois ${JSON.stringify(nova)}`);
    }
  }
  assert.deepEqual(mudou, [], "dados de B mudaram");
  // Os marcadores continuam no banco (a contagem acima ja confere linha a linha).
  assert.ok(JSON.stringify(depois).includes(MARCA_B));
  assert.deepEqual(arquivosDeB(), arquivosAntes, "arquivos de B no disco mudaram");
  assert.deepEqual(referenciasCruzadas(tudo, idsDeB(tudo)), [], "linha fora de B cita id ou marcador de B");
});

test("relatorio de cobertura: rota fora so na allowlist, com motivo", (t) => {
  const total = rotas.length;
  const fora = rotas.filter(foraDaCobertura);
  for (const r of fora) assert.ok(String(ALLOWLIST.foraDaCobertura[chave(r)] || "").trim(), `sem motivo: ${chave(r)}`);
  for (const r of rotas) if (!foraDaCobertura(r)) resultado.cobertas.add(chave(r));
  const n = resultado.cobertas.size;
  t.diagnostic(`rotas cobertas ${n} / total ${total}`);
  for (const r of fora) t.diagnostic(`fora da cobertura: ${chave(r)} (${ALLOWLIST.foraDaCobertura[chave(r)]})`);
  for (const [k, code] of resultado.validacao400) t.diagnostic(`400 antes de ler dado: ${k} (${code})`);
  for (const d of desconhecidos) t.diagnostic(`parametro desconhecido (usado o id do paciente de B): ${d}`);
  for (const k of Object.keys(ALLOWLIST.validacaoAntesDeLer || {})) {
    assert.ok(resultado.validacao400.has(k), `allowlist validacaoAntesDeLer desatualizada: ${k} nao deu 400`);
  }
  assert.equal(n + fora.length, total);
  assert.equal(desconhecidos.size, 0, `parametros sem mapa: ${[...desconhecidos]}`);
});
