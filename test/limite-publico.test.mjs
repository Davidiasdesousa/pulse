// M10-T5 (P1 do docs/saas/seguranca-asvs.md): limite por IP nas rotas publicas do paciente e teto
// de agendamentos pela internet por clinica, contados no Postgres (rate_limits, M3-T5). O IP vem
// do X-Forwarded-For porque o teste fala pelo loopback (o "trust proxy" padrao confia nele, como
// o Traefik com PULSO_TRUST_PROXY em producao).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_PUBLICO_LEITURAS_POR_MIN = "5";
process.env.PULSO_PUBLICO_ESCRITAS_POR_MIN = "3";
process.env.PULSO_PUBLICO_AGENDAMENTOS_POR_HORA = "2";
process.env.PULSO_PUBLICO_CATALOGO_POR_MIN = "4";

let S;
let ctx;
const B_ID = "cli_limite_b";
const B_SLUG = "limite-publico-b";

before(async () => {
  S = await subirApp("limite-publico", { autoSeed: true });
  const info = (await S.http("GET", "/api/public/clinic/default")).json;
  const service = info.services[0];
  const prof = info.professionals[0];
  const slots = (await S.http("GET", `/api/public/clinic/default/slots?days=7&serviceId=${service.id}&professionalId=${prof.id}`)).json.slots;
  const livres = [];
  let fim = "";
  for (const s of slots) {
    if (s.startsAt >= fim) {
      livres.push(s);
      fim = s.endsAt;
    }
  }
  assert.ok(livres.length >= 3, "o seed precisa de 3 horarios livres");
  // Clinica B (outra conta, sem procedimento): o pedido passa do teto e para no 404 do handler.
  const dono = await S.criarUsuario("dono-limite-b@exemplo.com");
  await S.criarClinicaComDono(B_ID, dono);
  await S.db.run("UPDATE clinics SET slug = ? WHERE id = ?", [B_SLUG, B_ID]);
  ctx = { service, prof, livres };
});

after(async () => {
  await S?.fechar();
  delete process.env.PULSO_PUBLICO_LEITURAS_POR_MIN;
  delete process.env.PULSO_PUBLICO_ESCRITAS_POR_MIN;
  delete process.env.PULSO_PUBLICO_AGENDAMENTOS_POR_HORA;
  delete process.env.PULSO_PUBLICO_CATALOGO_POR_MIN;
});

const deIp = (ip) => ({ "X-Forwarded-For": ip });

function confere429(r, onde) {
  assert.equal(r.status, 429, `${onde}: ${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
  assert.equal(r.json.code, "RATE_LIMITED", onde);
  const ra = Number(r.headers.get("retry-after"));
  assert.ok(Number.isInteger(ra) && ra >= 1 && ra <= 60 * 60, `${onde}: Retry-After ${r.headers.get("retry-after")}`);
}

function agendar(slug, ip, startsAt, i, extra = {}) {
  return S.http("POST", `/api/public/clinic/${slug}/book`, {
    headers: deIp(ip),
    body: {
      serviceId: ctx.service.id,
      professionalId: ctx.prof.id,
      startsAt,
      patient: { name: `Paciente Limite ${i}`, phone: `1197${String(1000000 + i).slice(-7)}` },
      pagarNaClinica: true,
      ...extra,
    },
  });
}

test("leitura por token: 60/min por IP (aqui 5); o 6o da 429 com Retry-After; outro IP e as escritas nao sao afetados", async () => {
  const ip = "198.51.100.1";
  const rotas = ["/api/public/confirm/cfm_naoexiste1", "/api/public/triage/trg_naoexiste1", "/api/public/proposal/prop_naoexiste1", "/api/public/appointment/cfm_naoexiste1/ics", "/api/public/confirm/cfm_naoexiste2"];
  for (const url of rotas) {
    const r = await S.http("GET", url, { headers: deIp(ip) });
    assert.equal(r.status, 404, `${url}: ${r.status}`);
  }
  confere429(await S.http("GET", "/api/public/confirm/cfm_naoexiste3", { headers: deIp(ip) }), "6a leitura");
  confere429(await S.http("GET", "/api/public/proposal/prop_naoexiste3", { headers: deIp(ip) }), "7a leitura (outra rota)");
  assert.equal((await S.http("GET", "/api/public/confirm/cfm_naoexiste3", { headers: deIp("198.51.100.2") })).status, 404, "outro IP nao herda o limite");
  assert.equal((await S.http("POST", "/api/public/confirm/cfm_naoexiste3", { headers: deIp(ip), body: { action: "confirm" } })).status, 404, "as escritas tem contador proprio");
});

test("escrita (confirmar, triagem, proposta, agendar): 10/min por IP (aqui 3) somando todas as clinicas", async () => {
  const ip = "198.51.100.3";
  assert.equal((await S.http("POST", "/api/public/confirm/cfm_x1", { headers: deIp(ip), body: { action: "cancel" } })).status, 404);
  assert.equal((await S.http("POST", "/api/public/triage/trg_x1", { headers: deIp(ip), body: {} })).status, 404);
  assert.equal((await S.http("POST", `/api/public/clinic/${B_SLUG}/book`, { headers: deIp(ip), body: {} })).status, 400, "pedido invalido em B conta para o IP");
  confere429(await S.http("POST", "/api/public/proposal/prop_x1", { headers: deIp(ip), body: {} }), "4a escrita");
  confere429(await agendar("default", ip, ctx.livres[0].startsAt, 1), "agendar em outra clinica com o mesmo IP");
  assert.equal(await contarAgendados(), 0, "o 429 nao cria consulta");
  assert.equal((await S.http("POST", "/api/public/triage/trg_x1", { headers: deIp("198.51.100.4"), body: {} })).status, 404, "outro IP segue");
});

async function contarAgendados() {
  return Number((await S.db.one("SELECT COUNT(*) AS n FROM patients WHERE name LIKE 'Paciente Limite %'")).n);
}

async function vagasUsadas(clinicId) {
  const row = await S.db.one("SELECT count FROM rate_limits WHERE key = ?", [`publico-agenda-clinica|${clinicId}`]);
  return Number(row?.count || 0);
}

test("agendamento publico: teto por clinica por hora (aqui 2); recusado devolve a vaga; a clinica B nao e afetada", async () => {
  const [s1, s2, s3] = ctx.livres;
  // Pedido que nao agenda (nome curto) nao gasta o teto: a vaga volta no fim da resposta.
  const invalido = await agendar("default", "203.0.113.1", s1.startsAt, 10, { patient: { name: "X", phone: "11970000010" } });
  assert.equal(invalido.status, 400);
  for (let i = 0; i < 50 && (await vagasUsadas("default")) !== 0; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(await vagasUsadas("default"), 0, "a vaga do pedido recusado voltou");

  // IPs diferentes: so o teto da clinica pesa.
  assert.equal((await agendar("default", "203.0.113.2", s1.startsAt, 11)).status, 201);
  assert.equal((await agendar("default", "203.0.113.3", s2.startsAt, 12)).status, 201);
  const barrado = await agendar("default", "203.0.113.4", s3.startsAt, 13);
  confere429(barrado, "3o agendamento na hora");
  assert.match(barrado.json.error, /clínica/);
  assert.equal(await contarAgendados(), 2, "o barrado nao criou paciente nem consulta");

  // B tem o proprio teto: o pedido chega ao handler (404 sem procedimento), sem 429.
  const emB = await agendar(B_SLUG, "203.0.113.5", s3.startsAt, 14);
  assert.equal(emB.status, 404, `B: ${emB.status} ${JSON.stringify(emB.json).slice(0, 120)}`);
  assert.equal(emB.json.code, "SERVICE_NOT_FOUND");
});

// Revisao M11 (publico menor 5): as leituras sem token (landing, horarios, site, TV) tambem tem
// teto por IP. Contador proprio (catalogo, 300/min; aqui 4): o painel da TV consulta a cada 3 s e
// nao pode gastar as leituras por token nem ser barrado por elas.
test("catalogo publico (clinica, horarios, site, TV): teto por IP com contador proprio", async () => {
  const ip = "198.51.100.9";
  const slots = `/api/public/clinic/default/slots?days=7&serviceId=${ctx.service.id}&professionalId=${ctx.prof.id}`;
  const rotas = ["/api/public/clinic/default", slots, "/api/public/site", "/api/public/clinic"];
  for (const url of rotas) {
    const r = await S.http("GET", url, { headers: deIp(ip) });
    assert.equal(r.status, 200, `${url}: ${r.status}`);
  }
  confere429(await S.http("GET", slots, { headers: deIp(ip) }), "5o pedido de horarios");
  confere429(await S.http("GET", "/api/public/tv/default?k=x", { headers: deIp(ip) }), "TV no mesmo IP");
  confere429(await S.http("GET", "/api/public/clinics", { headers: deIp(ip) }), "lista de clinicas");
  assert.equal((await S.http("GET", slots, { headers: deIp("198.51.100.10") })).status, 200, "outro IP segue");
  assert.equal((await S.http("GET", "/api/public/confirm/cfm_naoexiste9", { headers: deIp(ip) })).status, 404, "as leituras por token tem contador proprio");
});
