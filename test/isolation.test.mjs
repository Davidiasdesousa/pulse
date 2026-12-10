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
//   4. GET sem parametro de clinica, na clinica A, com ids de B na query: nenhum dado de B.
//   5. Escritas na clinica A (ids de A no caminho), com corpo valido de A e UM id de B por vez
//      (so os campos que o handler, ou funcao exportada que ele chama, le), mais um controle so
//      com ids de A: nenhum dado de B na resposta e nenhuma linha fora de B passa a apontar
//      para B. Escrita que nem com o corpo de A chega a 2xx vai para o relatorio, com o motivo.
// Nenhuma resposta pode trazer dado de B (marcador em qualquer caixa ou telefone de B). No fim,
// os dados de B continuam identicos no banco (linha a linha) e os arquivos de B no storage,
// intactos: pega escrita cruzada que responde 404 mas grava. Uma rota so conta como coberta se
// alguma passada chegou ao handler (2xx ou erro de dominio, nao a negacao de um middleware).
// Rota fora da cobertura so na test/isolation-allowlist.json, com motivo.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/index.mjs";
import { hashPassword } from "../server/db.mjs";
import { storageKey } from "../server/storage/index.mjs";
import { closeSusDatabase } from "../server/datasus.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";
import { createEvolutionClient } from "../server/wa/evolution-client.mjs";
import { criarEvolutionFalsa } from "./helpers/evolution-falso.mjs";
import { exportarConta, linkDoPacote, montarPacote } from "../server/lgpd/exportacao.mjs";
import { lerZip } from "../server/lgpd/zip.mjs";
import { certificadoAutoassinado } from "./helpers/certificado.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALLOWLIST = JSON.parse(fs.readFileSync(path.join(__dirname, "isolation-allowlist.json"), "utf8"));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-isolamento-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";
const whatsappDir = path.join(tmpDir, "whatsapp");
const examesDir = path.join(tmpDir, "exames");
const midiaDir = path.join(tmpDir, "midia");
// Storage local da suite (M4) e base SUS vazia: o sus.sync (fila) falha na hora, sem rede.
const storageDir = path.join(tmpDir, "storage");
const datasusDir = path.join(tmpDir, "datasus-vazio");
const susDbPath = path.join(tmpDir, "sus", "sus.sqlite");
fs.mkdirSync(datasusDir, { recursive: true });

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
/** @type {import("../server/storage/common.mjs").Storage} */
let storage;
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

const FONE_B = "21992220000";
const FONE_A = "11991110000";

/**
 * A resposta (corpo ou cabecalho) traz algum dado de B? O marcador em qualquer caixa (o e-mail
 * de B vai em minusculas) ou o telefone de B, com ou sem mascara.
 */
function vazaB(r) {
  const texto = `${r.buf.toString("latin1")}\n${r.cabecalhos}`;
  return texto.toLowerCase().includes(MARCA_B.toLowerCase()) || texto.replace(/\D/g, "").includes(FONE_B);
}

/** Chamada de montagem: tem que dar certo. */
async function ok(metodo, url, ctx, corpo, esperado = [200, 201]) {
  const r = await http(metodo, url, { cookie: ctx.cookie, clinicId: ctx.clinicId, corpo });
  assert.ok(esperado.includes(r.status), `${metodo} ${url}: ${r.status} ${r.buf.toString("utf8").slice(0, 300)}`);
  return r.json;
}

// ---------------------------------------------------------------------------
// Rotas pela pilha do Express 5
// ---------------------------------------------------------------------------

/** Um caminho que nao e texto (regex) pode atender /api/admin ou /api/v1? */
function alcancaApi(prefixo, p) {
  if (!(p instanceof RegExp)) return true;
  return ["/api/admin/x", "/api/v1/x"].some((u) => u.startsWith(prefixo) && p.test(prefixo ? u.slice(prefixo.length) : u));
}

/** Lista {metodo, caminho} de todas as rotas, montando os prefixos dos routers aninhados. */
export function listarRotas(appExpress) {
  const rotas = [];
  const juntar = (prefixo, p) => `${prefixo}${p === "/" ? "" : p}` || "/";
  const caminhos = (raw) => (Array.isArray(raw) ? raw : [raw]);
  function andar(stack, prefixo) {
    for (const layer of stack) {
      if (layer.route) {
        for (const p of caminhos(layer.route.path)) {
          // Rota por regex que alcance /api/admin ou /api/v1: a suite nao sabe preencher; vai para
          // os desconhecidos e o relatorio falha. (O fallback da SPA exclui /api de proposito.)
          if (typeof p !== "string") {
            if (alcancaApi(prefixo, p)) desconhecidos.add(`${prefixo} rota por regex ${String(p)}`);
            continue;
          }
          for (const m of Object.keys(layer.route.methods)) {
            if (m === "_all") continue;
            // Fonte dos handlers: a passada 5 so manda no corpo os campos que a rota le.
            const fonte = layer.route.stack.map((l) => String(l.handle)).join("\n");
            rotas.push({ metodo: m.toUpperCase(), caminho: juntar(prefixo, p).replace(/(.)\/$/, "$1"), fonte });
          }
        }
      } else if (Array.isArray(layer.handle?.stack)) {
        for (const p of caminhos(layer.rawPath)) {
          if (typeof p !== "string") {
            if (alcancaApi(prefixo, p)) desconhecidos.add(`${prefixo} router montado por regex ${String(p)}`);
            continue;
          }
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
  // [upstream-sus] BPA automatico e dados do profissional
  remessas: "bpaRemessa",
  prefeituras: "convenio",
  "bpa-professionals": "professional",
  profissionais: "professional",
};
const RECURSO_DO_PARAM = {
  noteId: "note",
  problemId: "problem",
  txId: "installment",
  userId: "user",
  depId: "department",
  agentId: "agent",
  file: "mediaFile",
  domain: "domain",
  jobId: "susSyncJob",
  // [upstream-pront] lista clinica estruturada e certificado A1.
  allergyId: "allergy",
  medId: "medication",
  certId: "certificate",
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

/**
 * Caminho com os ids de `dono` (ou, por parametro, de outro dono via `trocas`). `recursos` troca o
 * recurso de um parametro (ex.: contrato em rascunho no lugar do ativo).
 */
function preencher(caminho, dono, trocas = {}, recursos = {}) {
  return caminho.replace(/:(\w+)/g, (_m, p) => {
    if (PARAMS_GLOBAIS.has(p)) return encodeURIComponent(ALLOWLIST.parametrosGlobais[p].valor);
    const quem = trocas[p] || dono;
    const id = T[quem].ids[recursos[p] || recursoDe(caminho, p)];
    assert.ok(id, `sem id de ${quem} para :${p} em ${caminho}`);
    return encodeURIComponent(id);
  });
}

const tenantParams = (caminho) => params(caminho).filter((p) => !PARAMS_GLOBAIS.has(p));

// ---------------------------------------------------------------------------
// Corpos minimos plausiveis: passam da validacao, para a rota chegar a leitura do dado.
// Valores-funcao sao gerados a cada chamada (telefone e e-mail novos, sem duplicidade).
// ---------------------------------------------------------------------------

const unico = () => randomBytes(4).toString("hex");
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
  phone: () => `119${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
  email: () => `teste-${unico()}@isolamento.com`,
  password: "senha-nova-bem-forte-123",
  accesses: ["recepcao"],
  startsAt: "2030-03-06T14:00:00-03:00",
  allowOverlap: true,
  queueType: "overdue_return",
  names: ["Hemograma"],
};
const CORPO_POR_ROTA = {
  "POST /api/admin/domains": { domain: () => `iso-${unico()}.com.br` },
  "POST /api/admin/fila/:id/finalizar": { tipo: "liberar", cobrar: false },
  "POST /api/admin/appointments/:id/status": { status: "confirmed" },
  "POST /api/admin/patients/:id/stage": { stage: "lead_site" },
  "PATCH /api/admin/proposals/:id": { status: "sent" },
  "PATCH /api/admin/recovery/actions/:id": { status: "contacted" },
  "POST /api/admin/recovery/actions": { outcome: "contacted" },
  "POST /api/admin/contracts": { kind: "paciente", totalCents: 1000, installments: 1, firstDueDate: "2030-05-01", startsOn: "2030-05-01" },
  "PUT /api/admin/contracts/:id": { title: "Rascunho editado", totalCents: 1000 },
  "POST /api/admin/contracts/:id/status": { status: "cancelado" },
  "POST /api/admin/contracts/:id/bill": { month: "2030-03" },
  "PATCH /api/admin/patients/:id/problemas/:problemId": { status: "resolvido" },
  "POST /api/admin/whatsapp/conversations/:id/ai": { paused: true },
  "POST /api/admin/anexos": { file: { name: "laudo.pdf", mime: "application/pdf", dataBase64: () => PDF("anexo de teste").toString("base64") } },
  "POST /api/admin/sus/sync": { source: "local" },
  // [upstream-sus] CBO obrigatorio no cadastro de profissional.
  "POST /api/admin/studio/professionals": { cboCode: "2251-25" },
  "POST /api/admin/primeiro-acesso/eu-atendo": { cboCode: "2251-25" },
  "PATCH /api/admin/sus/bpa-professionals/:id": { cns: "" },
  "PUT /api/admin/sus/bpa/cnes": { cnes: "1234567" },
  "PUT /api/admin/sus/bpa-settings": { responsibleName: "Clinica A", responsibleAcronym: "CLA", responsibleDocument: "11222333000181", destinationName: "SECRETARIA MUNICIPAL DE SAUDE", destinationIndicator: "M", systemVersion: "BIO1" },
  // M5-T2: WhatsApp gerenciado contra a Evolution falsa (sem rede; nao le id).
  "POST /api/admin/whatsapp/connect": { provider: "evolution_managed" },
  "POST /api/admin/exames/:id/chegou": { file: { name: "resultado.pdf", mime: "application/pdf", dataBase64: () => PDF("resultado de teste").toString("base64") } },
  // [upstream-pront] autoria e a da sessao (o dono da suite nao atende): sem professionalId no corpo valido.
  "POST /api/admin/patients/:id/notes": { professionalId: undefined },
  "POST /api/admin/patients/:id/notes/:noteId/amendments": { professionalId: undefined, reason: "Complemento", content: "Adendo de teste" },
  "POST /api/admin/patients/:id/notes/:noteId/documents": { kind: "receita" },
  "POST /api/admin/patients/:id/allergies": { substance: "Penicilina", severity: "grave" },
  "PATCH /api/admin/patients/:id/allergies/:allergyId": { status: "inativo" },
  "POST /api/admin/patients/:id/medications": { name: "Metformina", dosage: "850 mg" },
  "PATCH /api/admin/patients/:id/medications/:medId": { status: "suspenso" },
  "POST /api/admin/patients/:id/consents": { category: "communication_whatsapp", status: "granted" },
  "POST /api/admin/patients/:id/break-glass": { reason: "Emergencia clinica de teste" },
  "POST /api/admin/certificates/mine": { certPem: () => A1_DA_SUITE().certPem, keyPem: () => A1_DA_SUITE().keyPem },
};
/** Um A1 so para as escritas da suite (gerar RSA a cada chamada e caro). */
let a1DaSuite = null;
const A1_DA_SUITE = () => (a1DaSuite ||= certificadoAutoassinado({ subjectCn: "Dra Suite de Isolamento" }));
/** Recurso do caminho nas escritas de A, quando o padrao nao serve (ex.: so rascunho aceita PUT). */
const RECURSO_A_POR_ROTA = {
  "PUT /api/admin/contracts/:id": { id: "contractDraft" },
  "POST /api/admin/contracts/:id/status": { id: "contractDraft" },
  "POST /api/admin/contracts/:id/bill": { id: "convenio" },
};

/** Ids de referencia que as rotas leem do corpo (e da query), de um lado. */
function refsDe(lado) {
  const x = T[lado].ids;
  return {
    patientId: x.patient,
    appointmentId: x.appointment,
    professionalId: x.professional,
    proposalId: x.proposal,
    serviceId: x.service,
    userId: x.user,
    transactionId: x.transaction,
    departmentId: x.department,
    contractId: x.convenio,
    agentId: x.agent,
    messageId: x.message,
    sourceClinicId: T[lado].clinicId,
    memberIds: [x.user],
    items: [{ serviceId: x.service, name: "Item", qty: 1, unitCents: 1000 }],
  };
}
const CAMPOS_REF = ["patientId", "appointmentId", "professionalId", "proposalId", "serviceId", "userId", "transactionId", "departmentId", "contractId", "agentId", "messageId", "sourceClinicId", "memberIds", "items"];

function avaliar(v) {
  if (typeof v === "function") return v();
  if (Array.isArray(v)) return v.map(avaliar);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, avaliar(x)]));
  return v;
}

/** Corpo valido com os ids de A: base de toda escrita (passadas 2 e 5). */
const corpoDe = (rota) =>
  rota.metodo === "GET" || (rota.metodo === "DELETE" && tenantParams(rota.caminho).length)
    ? undefined
    : avaliar({ ...CORPO_GERAL, ...refsDe("A"), ...(CORPO_POR_ROTA[chave(rota)] || {}) });

// Campos que cada rota le: os nomes no codigo do handler e das funcoes exportadas que ele chama.
// Handler que repassa o corpo inteiro a outra funcao recebe todos os campos.
const MODULOS_SERVIDOR = ["routes-growth", "routes-admin", "routes-gestao", "routes-whatsapp", "routes-public", "routes-sus", "fila", "problemas", "midia", "primeiro-acesso", "atendimento", "whatsapp", "ai", "auth", "sus-clinica", "pix", "webhooks", "security", "prontuario", "identidade-paciente"];
const HELPERS = new Map();
async function carregarHelpers() {
  for (const m of MODULOS_SERVIDOR) {
    const mod = await import(`../server/${m}.mjs`);
    for (const [nome, v] of Object.entries(mod)) {
      const fonte = typeof v === "function" ? String(v) : "";
      if (fonte && fonte.length < 30_000 && !/^create\w*Router$/.test(nome)) HELPERS.set(nome, fonte);
    }
  }
}
function fonteCompleta(rota) {
  let f = rota.fonte;
  for (let nivel = 0; nivel < 2; nivel++) {
    for (const [nome, fonte] of HELPERS) {
      if (!f.includes(fonte) && new RegExp(`\\b${nome}\\s*\\(`).test(f)) f += `\n${fonte}`;
    }
  }
  return f;
}
const REPASSA_CORPO = /\b(?:req\.body|body)\b(?:\s*\|\|\s*\{\s*\})?\s*[),]/;
function camposLidos(rota) {
  const f = fonteCompleta(rota);
  if (REPASSA_CORPO.test(f)) return CAMPOS_REF;
  return CAMPOS_REF.filter((c) => new RegExp(`\\b${c}\\b`).test(f));
}

/** Ids de B para a query (passada 4): os de corpo mais os que so aparecem em filtros. */
function queryDeB() {
  const b = T.B.ids;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...refsDe("B"), contactId: b.contact, examId: b.exam, contractId: b.contract })) {
    if (typeof v === "string") q.set(k, v);
    else if (Array.isArray(v) && v.every((x) => typeof x === "string")) q.set(k, v.join(","));
  }
  q.set("patientIds", b.patient);
  return q.toString();
}

// ---------------------------------------------------------------------------
// Montagem de uma clinica com todos os tipos de dado
// ---------------------------------------------------------------------------

/** PNG de 1x1 (assinatura de PNG de verdade). */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const PDF = (marca) => Buffer.from(`%PDF-1.4\n% ${marca}\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n`);

async function montarClinica(lado, ctx) {
  const marca = lado === "A" ? MARCA_A : MARCA_B;
  const fone = lado === "A" ? FONE_A : FONE_B;
  const ids = { clinic: ctx.clinicId, user: ctx.userId };
  const prof = await ok("POST", "/api/admin/studio/professionals", ctx, { name: `Dra ${marca}`, role: `Clinica ${marca}`, bio: marca, cboCode: "2251-25" });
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
  const nota = await ok("POST", `/api/admin/patients/${ids.patient}/notes`, ctx, { title: `Evolucao ${marca}`, content: marca, subjective: marca, specialtyKey: "odontologia", specialtyData: { obs: marca } });
  ids.note = nota.note?.id || (await db.one("SELECT id FROM clinical_notes WHERE patient_id = ? ORDER BY created_at DESC LIMIT 1", [ids.patient])).id;
  await ok("POST", `/api/admin/patients/${ids.patient}/problemas`, ctx, { label: `Dor ${marca}`, note: marca });
  ids.problem = (await db.one("SELECT id FROM patient_problems WHERE patient_id = ? LIMIT 1", [ids.patient])).id;
  // [upstream-pront] alergia e remedio estruturados, consentimento, quebra de vidro, certificado A1
  // (chave cifrada pelo cofre) e documento assinado da evolucao.
  ids.allergy = (await ok("POST", `/api/admin/patients/${ids.patient}/allergies`, ctx, { substance: `Dipirona ${marca}`, reaction: marca, severity: "grave" })).allergy.id;
  ids.medication = (await ok("POST", `/api/admin/patients/${ids.patient}/medications`, ctx, { name: `Losartana ${marca}`, dosage: "50 mg" })).medication.id;
  await ok("POST", `/api/admin/patients/${ids.patient}/consents`, ctx, { category: "procedure", status: "granted", scopeDetail: `Procedimento ${marca}` });
  await ok("POST", `/api/admin/patients/${ids.patient}/break-glass`, ctx, { reason: `Emergencia clinica ${marca}` });
  ids.certificate = (await ok("POST", "/api/admin/certificates/mine", ctx, { ...certificadoAutoassinado({ subjectCn: `Dra ${marca}` }), label: `A1 ${marca}` })).certificate.id;
  const documento = await ok("POST", `/api/admin/patients/${ids.patient}/notes/${ids.note}/documents`, ctx, { kind: "receita" });
  assert.equal(documento.document.cryptoVerified, true, "documento assinado com o A1");
  ids.verifyCode = documento.document.verifyCode;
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
  // Convenio ativo (quem paga a consulta) e um contrato em rascunho (o unico que aceita PUT).
  const convenio = await ok("POST", "/api/admin/contracts", ctx, {
    kind: "convenio",
    clientType: "prefeitura",
    clientName: `Prefeitura ${marca}`,
    title: `Convenio ${marca}`,
    items: [{ serviceId: ids.service, unitCents: 15000 }],
    monthlyCapCents: 200000,
    billingDay: 10,
    startsOn: "2030-01-01",
    endsOn: "2030-12-31",
  });
  ids.convenio = convenio.contract.id;
  await ok("POST", `/api/admin/contracts/${ids.convenio}/status`, ctx, { status: "ativo" });
  const rascunho = await ok("POST", "/api/admin/contracts", ctx, {
    kind: "paciente",
    title: `Rascunho ${marca}`,
    patientId: ids.patient,
    items: [{ serviceId: ids.service, qty: 1, unitCents: 10000 }],
    totalCents: 10000,
    installments: 1,
    firstDueDate: "2030-04-01",
    startsOn: "2030-04-01",
  });
  ids.contractDraft = rascunho.contract.id;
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
  // Dominio proprio (M8-T2), pendente: so a clinica dona le, verifica e remove.
  ids.domain = `dominio-${lado.toLowerCase()}-${rand}.com.br`;
  await ok("POST", "/api/admin/domains", ctx, { domain: ids.domain });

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
  // Midia do WhatsApp: objeto no storage da clinica (M4-T4) e a mensagem que aponta para ele.
  ids.mediaFile = `wa_iso_${lado}_${rand}.pdf`;
  await storage.put(storageKey(ctx.clinicId, "whatsapp", ids.mediaFile), PDF(marca), { contentType: "application/pdf" });
  // Foto publica do site (/midia/<clinica>/img_*, M4-T3), gravada direto no storage.
  ids.sitePhoto = `img_iso_${lado}_${rand}.png`;
  await storage.put(storageKey(ctx.clinicId, "site", ids.sitePhoto), PNG, { contentType: "image/png" });
  // Sincronizacao DATASUS pedida pela clinica (fila sus.sync): o ticket do job e so dela.
  ids.susSyncJob = (await ok("POST", "/api/admin/sus/sync", ctx, { source: "local" }, [202])).jobId;
  // [upstream-sus] BPA automatico: evolucao com SIGTAP (entra na producao do mes), regra,
  // atendimento fora do lote, configuracao da prefeitura, prefeitura padrao do paciente,
  // autorizacao da consulta e uma remessa com o arquivo no storage da clinica.
  await db.run("UPDATE clinical_notes SET sigtap_code = '0301010072', sigtap_label = ? WHERE id = ?", [`Consulta ${marca}`, ids.note]);
  await db.run("UPDATE patients SET contract_id = ? WHERE id = ?", [ids.convenio, ids.patient]);
  await db.run("UPDATE appointments SET sus_autorizacao = ? WHERE id = ?", [marca, ids.appointment]);
  await db.run("UPDATE clinics SET cnes = ?, cnpj = ?, bpa_responsible_name = ? WHERE id = ?", [lado === "A" ? "1111111" : "2222222", "", `Resp ${marca}`.slice(0, 30), ctx.clinicId]);
  await db.run("INSERT INTO bpa_regras (clinic_id, sigtap_code, carater, servico, classificacao, quantidade, updated_at) VALUES (?, '0301010072', '01', '', '', '', ?)", [ctx.clinicId, agora]);
  await db.run("INSERT INTO bpa_fora (clinic_id, note_id, reason, user_id, created_at) VALUES (?, ?, ?, NULL, ?)", [ctx.clinicId, ids.note, `Fora ${marca}`, agora]);
  await db.run(
    "INSERT INTO bpa_contratos (contract_id, clinic_id, destino_nome, destino_indicador, municipio_ibge, mapeamento_json, updated_at) VALUES (?, ?, ?, 'M', '', ?, ?)",
    [ids.convenio, ctx.clinicId, `SECRETARIA ${marca}`, JSON.stringify({ situacao_rua: { origem: "fixo", valor: "N" } }), agora],
  );
  ids.bpaRemessa = `bpa_iso_${lado}_${rand}`;
  const chaveBpa = storageKey(ctx.clinicId, "bpa", `${ids.bpaRemessa}.txt`);
  await storage.put(chaveBpa, Buffer.from(`01#BPA#203003 ${marca}\r\n`, "latin1"), { contentType: "text/plain" });
  await db.run(
    `INSERT INTO bpa_remessas (id, clinic_id, competencia, versao, contract_id, file_name, storage_key, size_bytes, sha256, record_count, sheet_count, control, value_cents, note_ids_json, created_by, created_at)
     VALUES (?, ?, '203003', 1, ?, ?, ?, 10, 'x', 1, 1, '1111', 0, ?, ?, ?)`,
    [ids.bpaRemessa, ctx.clinicId, ids.convenio, `BPA-203003-${marca}.txt`, chaveBpa, JSON.stringify([ids.note]), ctx.userId, agora],
  );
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
  const rows = await db.all("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'");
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
  // Conta de B (M6-T1) e o que pende dela (assinaturas, eventos de cobranca).
  if (tabela === "accounts" && row.id === `acc_${CLI_B}`) return true;
  if (row.account_id === `acc_${CLI_B}`) return true;
  if (tabela === "users" && row.id === T.B.userId) return true;
  if ((tabela === "sessions" || tabela === "auth_tokens") && row.user_id === T.B.userId) return true;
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
  const re = new RegExp([MARCA_B, FONE_B, ...[...idsB].map(escapar)].join("|"), "i");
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
  for (const raiz of [examesDir, path.join(whatsappDir, "media"), path.join(storageDir, "clinics")]) {
    const dir = path.join(raiz, CLI_B);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir, { recursive: true })) {
      const fp = path.join(dir, String(f));
      if (fs.statSync(fp).isFile()) out[fp] = fs.readFileSync(fp).toString("base64");
    }
  }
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
  chegaram: new Set(), // rotas em que alguma passada chegou ao handler
  escritasSem2xx: new Map(), // rota -> motivo (controle da passada 5)
  camposPorRota: new Map(), // rota -> campos de id que a passada 5 mandou
};

/** Evolution falsa (M5): o POST /whatsapp/connect do gerenciado chega ao handler sem rede. */
let evolucaoFalsa;

before(async () => {
  await carregarHelpers();
  db = await dbDeTeste();
  evolucaoFalsa = await criarEvolutionFalsa();
  const evolution = createEvolutionClient({ baseUrl: evolucaoFalsa.url, apiKey: evolucaoFalsa.apiKey });
  const created = await createApp({ db, autoSeed: false, silent: true, whatsappDir, examesDir, midiaDir, storageDir, datasusDir, susDbPath, evolution });
  db = created.db;
  app = created.app;
  storage = created.storage;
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
  // Cada clinica na conta do proprio dono (M6-T1: clinics.account_id e NOT NULL).
  for (const [id, nome, dono] of [[CLI_A, `Clinica ${MARCA_A}`, userA], [CLI_B, `Clinica ${MARCA_B}`, userB]]) {
    const conta = `acc_${id}`;
    await db.run("INSERT INTO accounts (id, name, owner_user_id, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)", [conta, nome, dono, agora, agora]);
    await db.run(
      "INSERT INTO clinics (id, slug, name, specialty, tagline, pix_key, pix_key_type, created_at, updated_at, account_id) VALUES (?, ?, ?, 'geral', ?, 'financeiro@isolamento.com', 'email', ?, ?, ?)",
      [id, id.replace(/_/g, "-"), nome, nome, agora, agora, conta],
    );
    await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)", [dono, id, agora]);
  }
  await db.run("UPDATE users SET default_clinic_id = ? WHERE id = ?", [CLI_A, userA]);
  await db.run("UPDATE users SET default_clinic_id = ? WHERE id = ?", [CLI_B, userB]);

  T.A = await montarClinica("A", { cookie: await login("dono-a@isolamento.com"), clinicId: CLI_A, userId: userA });
  T.B = await montarClinica("B", { cookie: await login("dono-b@isolamento.com"), clinicId: CLI_B, userId: userB });
  // Segunda pessoa da equipe de A: alvo das rotas /acessos/:userId nas escritas de A (trocar a
  // senha do dono derrubaria a sessao da suite). O dono de B segue como alvo das tentativas.
  const equipe = await ok("POST", "/api/admin/acessos", T.A, { name: `Equipe ${MARCA_A}`, email: "equipe-a@isolamento.com", password: SENHA, accesses: ["recepcao"] }, [201]);
  T.A.ids.user = equipe.id;

  // Sanidade: B enxerga os proprios dados com o marcador (senao a busca por MARCA_B nao prova nada).
  const B = { cookie: T.B.cookie, clinicId: CLI_B };
  const proprio = await http("GET", `/api/admin/patients/${T.B.ids.patient}`, B);
  assert.equal(proprio.status, 200);
  assert.ok(vazaB(proprio), "a ficha de B, vista por B, traz o marcador");
  for (const [rotulo, url] of [
    ["o anexo", `/api/admin/anexos/${T.B.ids.anexo}/arquivo`],
    ["o resultado do exame", `/api/admin/exames/${T.B.ids.exam}/arquivo`],
    ["a midia do WhatsApp", `/api/admin/whatsapp/media/${T.B.ids.mediaFile}`],
  ]) {
    const r = await http("GET", url, B);
    assert.equal(r.status, 200, `${rotulo} de B, baixado por B`);
    assert.ok(vazaB(r), `${rotulo} de B, baixado por B, traz o marcador`);
  }

  rotas = listarRotas(app).filter((r) => r.caminho.startsWith(PREFIXO_ADMIN) || r.caminho.startsWith(PREFIXO_V1));
  // Ganchos sem await (webhook, IA) terminam antes do retrato.
  await new Promise((r) => setTimeout(r, 300));
  retratoAntes = retratoDeB(await lerTudo());
  arquivosAntes = arquivosDeB();
});

after(async () => {
  await evolucaoFalsa?.fechar();
  if (server) await new Promise((r) => server.close(r));
  try {
    await db.close();
  } catch {}
  await apagarDbsDeTeste();
  // A API guarda a conexao de leitura do sus.sqlite em cache (no Windows o arquivo aberto barra o rm).
  closeSusDatabase(susDbPath);
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/**
 * Respostas dos middlewares (sessao, clinica ativa, papel, CSRF, chave, rota inexistente): a
 * requisicao nao chegou ao handler. Pelo codigo E pela mensagem, porque um handler pode reusar o
 * codigo (ex.: DELETE /agency/clinics/:id responde CLINIC_FORBIDDEN com mensagem propria).
 */
const RESPOSTAS_DE_MIDDLEWARE = [
  ["UNAUTHORIZED", "Sessao expirada ou nao autenticada"],
  ["CLINIC_FORBIDDEN", "Voce nao tem acesso a esta clinica."],
  ["CLINIC_NOT_FOUND", "Nenhuma clinica vinculada a sua conta."],
  ["ROLE_FORBIDDEN", "Seu acesso nesta clínica não inclui esta área."],
  ["VISITOR_FORBIDDEN", ""],
  ["VISITOR_READ_ONLY", ""],
  ["CSRF_BLOCKED", ""],
  ["INVALID_JSON", ""],
  ["INVALID_API_KEY", ""],
  ["INSUFFICIENT_SCOPE", ""],
  ["RATE_LIMITED", ""],
  ["NOT_FOUND", "Endpoint nao encontrado."],
  // Direitos do plano (M7-T2, dentro do activeClinic) e sessao de suporte (M6-T9): negacao de
  // middleware, nao conta como handler alcancado (senao um 403/423 daqui cobriria a rota em falso).
  ["FEATURE_NOT_IN_PLAN", ""],
  ["ACCOUNT_READ_ONLY", ""],
  ["ENTITLEMENTS_UNAVAILABLE", ""],
  ["SUPPORT_READ_ONLY", ""],
  ["SUPPORT_FORBIDDEN", ""],
];

/** A resposta veio do handler da rota (2xx/3xx ou erro de dominio), nao de um middleware? */
function chegouNaRota(r) {
  if (r.status < 400) return true;
  const code = r.json?.code;
  const erro = String(r.json?.error || "");
  return !RESPOSTAS_DE_MIDDLEWARE.some(([c, msg]) => c === code && erro.startsWith(msg));
}

function registrar(rota, r) {
  const k = chave(rota);
  if (!resultado.status.has(k)) resultado.status.set(k, new Set());
  resultado.status.get(k).add(r.status);
  if (chegouNaRota(r)) resultado.chegaram.add(k);
}

function falhar(rota, passada, url, r, motivo) {
  resultado.falhas.push(`[${passada}] ${rota.metodo} ${url} -> ${r.status} (${motivo}): ${r.buf.toString("utf8").slice(0, 160)}`);
}

const auth = (rota, lado = "A") =>
  rota.caminho.startsWith(PREFIXO_V1) ? { apiKey: T[lado].apiKey } : { cookie: T[lado].cookie, clinicId: T[lado].clinicId };

// ---------------------------------------------------------------------------
// Passadas
// ---------------------------------------------------------------------------

test("lista as rotas de /api/admin e /api/v1 pela pilha do Express", () => {
  assert.ok(rotas.length > 150, `rotas: ${rotas.length}`);
  for (const esperada of ["GET /api/admin/patients/:id", "POST /api/admin/contracts/:id/parcelas/:txId/pix", "GET /api/admin/midia", "POST /api/v1/appointments/:id/confirm"]) {
    assert.ok(rotas.some((r) => chave(r) === esperada), `faltou ${esperada}`);
  }
  // A allowlist so cita rotas que existem.
  for (const k of [
    ...Object.keys(ALLOWLIST.foraDaCobertura || {}),
    ...Object.keys(ALLOWLIST.validacaoAntesDeLer || {}),
    ...Object.keys(ALLOWLIST.semCorpoCruzado || {}),
  ]) {
    assert.ok(rotas.some((r) => chave(r) === k), `allowlist cita rota que nao existe: ${k}`);
  }
});

/** Roda fn em cada item com ate n em paralelo (passadas so de leitura ou negadas). */
async function cadaUm(lista, fn, n = 6) {
  const fila = [...lista];
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (fila.length) await fn(fila.shift());
    }),
  );
}

const foraDaCobertura = (rota) => Object.hasOwn(ALLOWLIST.foraDaCobertura || {}, chave(rota));

// Inclui as rotas fora da cobertura: a negacao vem do middleware, o handler nao roda.
test("1. sessao de A com X-Clinic-Id de B: 403 em toda rota de /api/admin", async () => {
  resultado.falhas = [];
  await cadaUm(rotas.filter((r) => r.caminho.startsWith(PREFIXO_ADMIN)), async (rota) => {
    const url = preencher(rota.caminho, "B");
    const r = await http(rota.metodo, url, { cookie: T.A.cookie, clinicId: CLI_B, corpo: corpoDe(rota) });
    registrar(rota, r);
    if (r.status !== 403) falhar(rota, "1", url, r, "esperado 403");
    if (vazaB(r)) falhar(rota, "1", url, r, "corpo com dado de B");
    // clinicId pela query (o resolvedor da clinica le query antes do cabecalho).
    const sep = url.includes("?") ? "&" : "?";
    const q = await http(rota.metodo, `${url}${sep}clinicId=${CLI_B}`, { cookie: T.A.cookie, clinicId: CLI_A, corpo: corpoDe(rota) });
    registrar(rota, q);
    if (q.status !== 403) falhar(rota, "1q", url, q, "esperado 403 com ?clinicId de B");
    if (vazaB(q)) falhar(rota, "1q", url, q, "corpo com dado de B");
  });
  assert.deepEqual(resultado.falhas, []);
});

/** Aceite das passadas com a clinica de A: 403/404, ou 400 registrado na allowlist. */
function conferir(rota, passada, url, r) {
  registrar(rota, r);
  if (vazaB(r)) falhar(rota, passada, url, r, "corpo com dado de B");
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
    conferir(rota, "2", url, await http(rota.metodo, url, { ...auth(rota), corpo: corpoDe(rota) }));
    // Pai de A, filho de B (ex.: nota de B pendurada no paciente de A).
    if (ps.length > 1) {
      for (const p of ps) {
        const misto = preencher(rota.caminho, "A", { [p]: "B" });
        conferir(rota, `2:${p}`, misto, await http(rota.metodo, misto, { ...auth(rota), corpo: corpoDe(rota) }));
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
      conferir(rota, "3", url, await http(rota.metodo, url, { ...auth(rota), corpo: corpoDe(rota) }));
      continue;
    }
    // Sem parametro: a chave decide a clinica; cabecalho e query de B sao ignorados.
    for (const [rotulo, url, headers] of [
      ["3", rota.caminho, {}],
      ["3h", rota.caminho, { "X-Clinic-Id": CLI_B }],
      ["3q", `${rota.caminho}?clinicId=${CLI_B}`, {}],
    ]) {
      const r = await http(rota.metodo, url, { ...auth(rota), headers, corpo: corpoDe(rota) });
      registrar(rota, r);
      if (r.status >= 500) falhar(rota, rotulo, url, r, "erro 5xx");
      if (vazaB(r)) falhar(rota, rotulo, url, r, "corpo com dado de B");
    }
  }
  assert.deepEqual(resultado.falhas, []);
});

test("4. GET na clinica A com ids de B na query nao traz dado de B", async () => {
  resultado.falhas = [];
  const qs = queryDeB();
  await cadaUm(rotas.filter((r) => r.metodo === "GET" && !tenantParams(r.caminho).length && !foraDaCobertura(r)), async (rota) => {
    const url = `${preencher(rota.caminho, "A")}?${qs}`;
    const r = await http("GET", url, auth(rota));
    registrar(rota, r);
    if (r.status >= 500) falhar(rota, "4", url, r, "erro 5xx");
    if (vazaB(r)) falhar(rota, "4", url, r, "corpo com dado de B");
  });
  assert.deepEqual(resultado.falhas, []);
});

// Vazamentos achados pela passada 5: a escrita gravava a referencia de B (e devolvia o nome).
// Um campo de B por vez, com o resto valido de A: 404 e nada gravado.
const LANCAMENTO = { type: "income", description: "Lancamento", amountCents: 1000, method: "dinheiro" };
const contarEmA = async (tabela) => (await db.one(`SELECT COUNT(*) AS n FROM ${tabela} WHERE clinic_id = ?`, [CLI_A])).n;

async function regressaoPorCampo({ metodo = "POST", url, base, campos, tabela, comChave = false }) {
  const H = comChave ? { apiKey: T.A.apiKey } : { cookie: T.A.cookie, clinicId: CLI_A };
  const refsB = refsDe("B");
  const antes = await contarEmA(tabela);
  for (const campo of campos) {
    const r = await http(metodo, url, { ...H, corpo: { ...base, [campo]: refsB[campo] } });
    assert.equal(r.status, 404, `${url} com ${campo} de B: ${r.status} ${r.buf.toString("utf8").slice(0, 200)}`);
    assert.ok(!vazaB(r), `${url} com ${campo} de B devolveu dado de B`);
  }
  assert.equal(await contarEmA(tabela), antes, `${url}: nada gravado com id de B`);
  // Com os ids da propria clinica a rota continua valendo.
  const refsA = refsDe("A");
  const proprio = await http(metodo, url, { ...H, corpo: { ...base, ...Object.fromEntries(campos.map((c) => [c, refsA[c]])) } });
  assert.ok(proprio.status === 200 || proprio.status === 201, `${url} com ids de A: ${proprio.status} ${proprio.buf.toString("utf8").slice(0, 200)}`);
}

test("regressao: lancamento financeiro so vincula dado da propria clinica (POST e PATCH)", async () => {
  await regressaoPorCampo({
    url: "/api/admin/finance/transactions",
    base: LANCAMENTO,
    campos: ["patientId", "professionalId", "appointmentId", "proposalId"],
    tabela: "transactions",
  });
  const H = { cookie: T.A.cookie, clinicId: CLI_A };
  const tx = T.A.ids.transaction;
  const profAntes = (await db.one("SELECT professional_id FROM transactions WHERE id = ?", [tx])).professional_id;
  const p = await http("PATCH", `/api/admin/finance/transactions/${tx}`, { ...H, corpo: { professionalId: T.B.ids.professional } });
  assert.equal(p.status, 404);
  assert.ok(!vazaB(p));
  assert.equal((await db.one("SELECT professional_id FROM transactions WHERE id = ?", [tx])).professional_id, profAntes);
  const pOk = await http("PATCH", `/api/admin/finance/transactions/${tx}`, { ...H, corpo: { professionalId: T.A.ids.professional } });
  assert.equal(pOk.status, 200);
});

test("regressao: cobranca Pix avulsa (painel e API v1) so vincula dado da propria clinica", async () => {
  const campos = ["patientId", "professionalId", "appointmentId", "proposalId"];
  await regressaoPorCampo({ url: "/api/admin/finance/pix-charge", base: { amountCents: 1000, description: "Pix" }, campos, tabela: "transactions" });
  await regressaoPorCampo({ url: "/api/v1/pix/charge", base: { amountCents: 1000, description: "Pix" }, campos, tabela: "transactions", comChave: true });
});

test("regressao: acao do Radar (tela e envio pelo WhatsApp) so vincula dado da propria clinica", async () => {
  const base = { patientId: T.A.ids.patient, queueType: "overdue_return", outcome: "contacted" };
  await regressaoPorCampo({ url: "/api/admin/recovery/actions", base, campos: ["patientId", "appointmentId", "proposalId"], tabela: "recovery_actions" });
  // O envio recusa antes de mandar a mensagem (sem WhatsApp conectado, o caminho valido da 502).
  for (const campo of ["appointmentId", "proposalId"]) {
    const r = await http("POST", "/api/admin/whatsapp/recovery-send", {
      cookie: T.A.cookie,
      clinicId: CLI_A,
      corpo: { ...base, text: "Oi", [campo]: refsDe("B")[campo] },
    });
    assert.equal(r.status, 404, `recovery-send com ${campo} de B: ${r.status}`);
    assert.ok(!vazaB(r));
  }
});

test("5. escritas na clinica A: um id de B por vez no corpo, o resto valido de A", async () => {
  resultado.falhas = [];
  const semCorpoCruzado = ALLOWLIST.semCorpoCruzado || {};
  const escritas = rotas.filter(
    (r) =>
      (["POST", "PUT", "PATCH"].includes(r.metodo) || (r.metodo === "DELETE" && !tenantParams(r.caminho).length)) &&
      !foraDaCobertura(r) &&
      !Object.hasOwn(semCorpoCruzado, chave(r)),
  );
  // Rotas sem corpo cruzado (efeito externo): uma chamada que para na validacao do handler.
  for (const [k, { corpo }] of Object.entries(semCorpoCruzado)) {
    const rota = rotas.find((r) => chave(r) === k);
    const r = await http(rota.metodo, preencher(rota.caminho, "A"), { ...auth(rota), corpo });
    registrar(rota, r);
    if (vazaB(r)) falhar(rota, "5:sonda", rota.caminho, r, "corpo com dado de B");
  }
  const refsB = refsDe("B");
  for (const rota of escritas) {
    const url = preencher(rota.caminho, "A", {}, RECURSO_A_POR_ROTA[chave(rota)] || {});
    const campos = camposLidos(rota);
    resultado.camposPorRota.set(chave(rota), campos);
    for (const campo of campos) {
      const r = await http(rota.metodo, url, { ...auth(rota), corpo: { ...corpoDe(rota), [campo]: refsB[campo] } });
      registrar(rota, r);
      if (vazaB(r)) falhar(rota, `5:${campo}`, url, r, "corpo com dado de B");
    }
    // Controle: o mesmo corpo so com ids de A precisa passar da validacao (senao a rota nao leu nada).
    const c = await http(rota.metodo, url, { ...auth(rota), corpo: corpoDe(rota) });
    registrar(rota, c);
    if (vazaB(c)) falhar(rota, "5:controle", url, c, "corpo com dado de B");
    if (c.status >= 300) resultado.escritasSem2xx.set(chave(rota), `${c.status} ${c.json?.code || ""} ${String(c.json?.error || "").slice(0, 90)}`.trim());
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

// Leituras por chave estrangeira (proposta, contrato) filtram a clinica: uma linha de A que aponte
// para B (dado antigo, de antes das correcoes) nao mexe no fluxo de B. Roda depois do retrato,
// porque B aceita a propria proposta aqui; as linhas plantadas saem no fim.
test("regressao: linha de A apontando para proposta/contrato de B nao muda o fluxo de B", async () => {
  const B = { cookie: T.B.cookie, clinicId: CLI_B };
  const agora = new Date().toISOString();
  const plantadas = [`tx_iso_prop_${rand}`, `tx_iso_ct_${rand}`];
  await db.run(
    "INSERT INTO transactions (id, clinic_id, proposal_id, type, category, description, amount_cents, method, status, due_date, created_at) VALUES (?, ?, ?, 'income', 'proposta', 'Plantada', 100, 'pix', 'pending', ?, ?)",
    [plantadas[0], CLI_A, T.B.ids.proposal, agora.slice(0, 10), agora],
  );
  await db.run(
    "INSERT INTO transactions (id, clinic_id, contract_id, type, category, description, amount_cents, method, status, due_date, created_at) VALUES (?, ?, ?, 'income', 'contrato', 'Plantada', 100, 'pix', 'pending', ?, ?)",
    [plantadas[1], CLI_A, T.B.ids.contract, agora.slice(0, 10), agora],
  );
  try {
    // Contrato de B: as parcelas listadas sao so as de B.
    const ct = await http("GET", `/api/admin/contracts/${T.B.ids.contract}`, B);
    assert.equal(ct.status, 200);
    const ids = (ct.json.contract.schedule || []).map((t) => t.id);
    assert.ok(!ids.includes(plantadas[1]), "parcela de A aparece no contrato de B");
    // Proposta de B aceita: o recebivel de B nasce mesmo com a linha de A apontando para ela.
    const ac = await http("PATCH", `/api/admin/proposals/${T.B.ids.proposal}`, { ...B, corpo: { status: "accepted" } });
    assert.equal(ac.status, 200, ac.buf.toString("utf8").slice(0, 200));
    const deB = await db.one("SELECT COUNT(*) AS n FROM transactions WHERE clinic_id = ? AND proposal_id = ?", [CLI_B, T.B.ids.proposal]);
    assert.ok(deB.n >= 1, "o recebivel da proposta de B nao nasceu");
    // Cancelar o contrato de B nao cancela a linha de A.
    const cc = await http("POST", `/api/admin/contracts/${T.B.ids.contract}/status`, { ...B, corpo: { status: "cancelado" } });
    assert.equal(cc.status, 200, cc.buf.toString("utf8").slice(0, 200));
    assert.equal((await db.one("SELECT status FROM transactions WHERE id = ?", [plantadas[1]])).status, "pending");
  } finally {
    for (const id of plantadas) await db.run("DELETE FROM transactions WHERE id = ?", [id]);
  }
});

test("regressao: o ticket do sus.sync de B nao abre o andamento na clinica A (nem o id cru do job)", async () => {
  const A = { cookie: T.A.cookie, clinicId: CLI_A };
  const B = { cookie: T.B.cookie, clinicId: CLI_B };
  const url = (ticket) => `/api/admin/sus/sync/${encodeURIComponent(ticket)}`;
  // Cada clinica le o proprio ticket.
  assert.equal((await http("GET", url(T.A.ids.susSyncJob), A)).status, 200);
  assert.equal((await http("GET", url(T.B.ids.susSyncJob), B)).status, 200);
  // Ticket de B na sessao de A (clinica A): 404 sem status nem resultado.
  const cruzado = await http("GET", url(T.B.ids.susSyncJob), A);
  assert.equal(cruzado.status, 404);
  assert.equal(cruzado.json?.code, "SUS_SYNC_NOT_FOUND");
  assert.equal(cruzado.json?.status, undefined);
  // O id cru do job (sem a assinatura) e uma assinatura forjada tambem nao abrem.
  const idCru = T.B.ids.susSyncJob.slice(0, T.B.ids.susSyncJob.lastIndexOf("."));
  assert.equal((await http("GET", url(idCru), A)).status, 404);
  assert.equal((await http("GET", url(`${idCru}.${"x".repeat(32)}`), A)).status, 404);
  assert.equal((await http("GET", url(idCru), B)).status, 404, "nem a propria clinica abre o id sem assinatura");
});

test("regressao: /midia publica so serve a foto do site; nada de outra area do storage de B", async () => {
  const get = (u) => fetch(`${base}${u}`);
  const foto = await get(`/midia/${CLI_B}/${T.B.ids.sitePhoto}`);
  assert.equal(foto.status, 200, "foto do site e publica por desenho (o site de B a mostra)");
  assert.equal(foto.headers.get("content-type"), "image/png");
  // Arquivos de B fora de site/ (midia do WhatsApp, exame, anexo) nao saem por /midia.
  const exame = (await db.one("SELECT file_path FROM exames WHERE id = ?", [T.B.ids.exam])).file_path;
  const anexo = (await db.one("SELECT file_path FROM anexos WHERE id = ?", [T.B.ids.anexo])).file_path;
  for (const u of [
    `/midia/${CLI_B}/${T.B.ids.mediaFile}`,
    `/midia/${CLI_B}/${path.posix.basename(exame)}`,
    `/midia/${CLI_B}/${path.posix.basename(anexo)}`,
    `/midia/${CLI_B}/..%2Fwhatsapp%2F${T.B.ids.mediaFile}`,
    `/midia/${CLI_B}/%2e%2e/whatsapp/${T.B.ids.mediaFile}`,
    `/midia/${encodeURIComponent(`${CLI_B}/whatsapp`)}/${T.B.ids.mediaFile}`,
    `/midia/clinics/${CLI_B}/site/${T.B.ids.sitePhoto}`,
  ]) {
    const r = await get(u);
    const corpo = Buffer.from(await r.arrayBuffer()).toString("latin1");
    assert.notEqual(r.status, 200, `${u} nao pode servir`);
    assert.ok(!corpo.includes(MARCA_B), `${u} vazou conteudo de B`);
  }
  // Midia do WhatsApp de B pela rota autenticada, na sessao de A: 404 (o storage e por clinica).
  const A = { cookie: T.A.cookie, clinicId: CLI_A };
  const r = await http("GET", `/api/admin/whatsapp/media/${T.B.ids.mediaFile}`, A);
  assert.equal(r.status, 404);
  assert.ok(!vazaB(r));
});

// M10-T3: a exportacao total de A (montada com os dados da suite) nao leva nada de B, e o link
// assinado de A nao abre o pacote de B. Roda depois do retrato de B (gera pacotes de B aqui).
test("regressao: o pacote da exportacao de A nao tem MARCA_B_ nem arquivo de B; o link de A nao abre o de B", async () => {
  const { buf } = await montarPacote(db, storage, { clinicId: CLI_A, exportId: "exp_iso" });
  const zip = lerZip(buf);
  const tudo = [...zip.entries()].map(([nome, c]) => `${nome}\n${c.toString("latin1")}`).join("\n");
  assert.ok(!tudo.toLowerCase().includes(MARCA_B.toLowerCase()), "MARCA_B_ no pacote de A");
  assert.ok(!tudo.replace(/\D/g, "").includes(FONE_B), "telefone de B no pacote de A");
  assert.ok(tudo.includes(MARCA_A), "o pacote de A tem os dados de A");
  assert.ok([...zip.keys()].some((k) => k.startsWith("arquivos/")), "com os arquivos de A");
  const contaDe = async (c) => (await db.one("SELECT account_id FROM clinics WHERE id = ?", [c])).account_id;
  const pacoteDe = async (c) => {
    const r = await exportarConta(db, { storage, log: {} }, { accountId: await contaDe(c), origem: "platform" });
    // O job tambem gera os pedidos pendentes da conta (revisao M10y, I-3): o desta clinica, o mais novo.
    const ids = r.exportIds.filter(Boolean);
    return db.one(`SELECT * FROM tenant_exports WHERE clinic_id = ? AND id IN (${ids.map(() => "?").join(", ")}) ORDER BY created_at DESC LIMIT 1`, [c, ...ids]);
  };
  const a = await pacoteDe(CLI_A);
  const b = await pacoteDe(CLI_B);
  assert.equal(a.status, "ready");
  assert.equal(b.status, "ready");
  const la = new URL(linkDoPacote(base, a));
  const ok = await fetch(`${base}${la.pathname}${la.search}`);
  assert.equal(ok.status, 200);
  assert.ok(!Buffer.from(await ok.arrayBuffer()).toString("latin1").includes(MARCA_B));
  const cruzado = await fetch(`${base}/api/public/exportacao/${b.id}${la.search}`);
  assert.equal(cruzado.status, 403, "link de A com o id do pacote de B");
  assert.ok(!Buffer.from(await cruzado.arrayBuffer()).toString("latin1").includes(MARCA_B));
});

test("relatorio de cobertura: rota coberta so se alguma passada chegou ao handler", (t) => {
  const total = rotas.length;
  const fora = rotas.filter(foraDaCobertura);
  for (const r of fora) assert.ok(String(ALLOWLIST.foraDaCobertura[chave(r)] || "").trim(), `sem motivo: ${chave(r)}`);
  for (const [k, v] of Object.entries(ALLOWLIST.semCorpoCruzado || {})) assert.ok(String(v?.motivo || "").trim(), `sem motivo: ${k}`);
  const naoChegaram = rotas.filter((r) => !foraDaCobertura(r) && !resultado.chegaram.has(chave(r))).map(chave);
  for (const r of rotas) if (!foraDaCobertura(r) && resultado.chegaram.has(chave(r))) resultado.cobertas.add(chave(r));
  const n = resultado.cobertas.size;
  t.diagnostic(`rotas cobertas ${n} / total ${total}`);
  for (const r of fora) t.diagnostic(`fora da cobertura: ${chave(r)} (${ALLOWLIST.foraDaCobertura[chave(r)]})`);
  for (const k of naoChegaram) t.diagnostic(`nenhuma passada chegou ao handler: ${k}`);
  for (const [k, code] of resultado.validacao400) t.diagnostic(`400 antes de ler dado: ${k} (${code})`);
  for (const [k, motivo] of resultado.escritasSem2xx) t.diagnostic(`escrita sem 2xx com corpo valido de A: ${k} -> ${motivo}`);
  const semCampo = [...resultado.camposPorRota].filter(([, c]) => !c.length).map(([k]) => k);
  t.diagnostic(`escritas que nao leem id do corpo (so o controle): ${semCampo.length}`);
  for (const d of desconhecidos) t.diagnostic(`parametro/rota desconhecido: ${d}`);
  for (const k of Object.keys(ALLOWLIST.validacaoAntesDeLer || {})) {
    assert.ok(resultado.validacao400.has(k), `allowlist validacaoAntesDeLer desatualizada: ${k} nao deu 400`);
  }
  assert.deepEqual(naoChegaram, [], "rotas que nenhuma passada fez chegar ao handler");
  assert.equal(n + fora.length, total);
  assert.equal(desconhecidos.size, 0, `parametros/rotas sem mapa: ${[...desconhecidos]}`);
});
