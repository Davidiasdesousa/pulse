/**
 * Enche o banco LOCAL com 3 meses de operação da clínica demo (cli_helena), para prints.
 *   node scripts/popular-3-meses.mjs                       (SQLite: PULSO_DB_PATH ou o padrão)
 *   DATABASE_URL=postgres://... node scripts/popular-3-meses.mjs   (Postgres: migra e semeia se preciso)
 * Pode rodar de novo: apaga o que gerou antes (ids op3_*) e gera tudo outra vez, igual.
 * Não mexe no dia de hoje (o "dia demo", ids apt_demo_*, cuida dele).
 */
import crypto from "node:crypto";
import { getDb, openDatabase } from "../server/db.mjs";
import { wrapSqlite } from "../server/data/db.mjs";

let db;
if (process.env.DATABASE_URL) {
  const { createPgDb } = await import("../server/data/pg.mjs");
  const { migrate } = await import("../server/migrate.mjs");
  const { seedDatabase } = await import("../server/seed.mjs");
  const { isDemoEnabled } = await import("../server/security.mjs");
  db = createPgDb(process.env.DATABASE_URL, { max: 2 });
  // Igual ao boot do app: schema pelas migracoes e a clinica de exemplo se o banco esta vazio.
  await migrate(db);
  await seedDatabase(db, { withDemoUser: isDemoEnabled() });
} else {
  // M2-T7: remover ramo sqlite
  db = process.env.PULSO_DB_PATH ? wrapSqlite(openDatabase(process.env.PULSO_DB_PATH)) : getDb();
}
// Horario local de SP (-03:00) -> instante UTC com Z (D4: e assim que o app grava e compara).
const LOCAL_SP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d-03:00$/;
const utc = (v) => (typeof v === "string" && LOCAL_SP.test(v) ? new Date(v).toISOString() : v);
/**
 * Comando reutilizavel sobre a interface Db: stmt(sql).run(...params). Instantes em horario
 * local viram UTC na gravacao; `manterLocal` sao as posicoes da agenda (starts_at/ends_at),
 * que o app compara pela data local e ficam com -03:00.
 */
const stmt = (sql, manterLocal = []) => ({
  run: (...params) => db.run(sql, params.map((v, i) => (manterLocal.includes(i) ? v : utc(v)))),
});
const CLI = "cli_helena";
if (!(await db.one("SELECT 1 FROM clinics WHERE id = ?", [CLI]))) {
  console.error("Clínica demo não encontrada. Rode o servidor uma vez para criar o banco.");
  process.exit(1);
}

// ---------------------------------------------------------------- sorteio fixo
let seed = 20261205;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (a) => a[Math.floor(rnd() * a.length)];
const chance = (p) => rnd() < p;
const peso = (pares) => {
  const total = pares.reduce((s, [, w]) => s + w, 0);
  let r = rnd() * total;
  for (const [v, w] of pares) if ((r -= w) < 0) return v;
  return pares[pares.length - 1][0];
};
const pad = (n) => String(n).padStart(2, "0");
const id = (p) => `op3_${p}_${crypto.randomBytes(5).toString("hex")}`;

// ---------------------------------------------------------------- datas (São Paulo)
const hojeSP = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
const diaUTC = (ymd) => new Date(`${ymd}T12:00:00Z`);
const somaDias = (ymd, n) => {
  const d = diaUTC(ymd);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const iso = (ymd, h, m = 0) => `${ymd}T${pad(h)}:${pad(m)}:00-03:00`;
const maisMin = (s, min) => {
  const d = new Date(s);
  d.setMinutes(d.getMinutes() + min);
  const sp = new Date(d.getTime() - 3 * 3600_000);
  return `${sp.toISOString().slice(0, 16)}:00-03:00`;
};
const INICIO = somaDias(hojeSP, -91);
const FIM = somaDias(hojeSP, 14);

// ---------------------------------------------------------------- limpeza
await db.tx(async () => {
for (const t of ["wa_messages", "wa_contacts", "recovery_actions", "patient_problems", "clinical_notes", "transactions", "proposals", "appointments", "patients"]) {
  await db.run(`DELETE FROM ${t} WHERE id LIKE 'op3_%'`);
}
await db.run("DELETE FROM wa_messages WHERE contact_id LIKE 'op3_%'");
// O histórico financeiro sintético destes 3 meses sai: agora cada receita vem de um atendimento.
// O histórico sintético de receitas sai inteiro: este script refaz os 12 meses no mesmo ritmo.
await db.run("DELETE FROM transactions WHERE clinic_id = ? AND id LIKE 'tx_hist_%' AND type = 'income'", [CLI]);
});

// ---------------------------------------------------------------- catálogo da clínica
const profs = await db.all("SELECT id, name FROM professionals WHERE clinic_id = ? AND active = 1", [CLI]);
const servicos = await db.all("SELECT id, name, price_cents, deposit_cents, duration_min FROM services WHERE clinic_id = ? AND active = 1", [CLI]);
const srv = Object.fromEntries(servicos.map((s) => [s.id, s]));
// Quem faz o quê (cada um puxa mais o seu).
const SERVICOS_DE = {
  prof_helena: [["srv_consulta_clinica", 5], ["srv_checkup_executivo", 2], ["srv_retorno_exames", 3]],
  prof_rafael: [["srv_cardiologia", 5], ["srv_checkup_executivo", 3], ["srv_retorno_exames", 2]],
  prof_camila: [["srv_protocolo_metabolico", 5], ["srv_bioimpedancia", 3], ["srv_retorno_exames", 2]],
};
const deptos = Object.fromEntries((await db.all("SELECT name, id FROM wa_departments WHERE clinic_id = ?", [CLI])).map((d) => [d.name, d.id]));

// ---------------------------------------------------------------- pacientes
const NOMES_F = ["Ana", "Beatriz", "Camila", "Daniela", "Eduarda", "Fernanda", "Gabriela", "Helena", "Isabela", "Júlia", "Larissa", "Mariana", "Natália", "Patrícia", "Renata", "Sofia", "Tatiane", "Vanessa", "Aline", "Bruna", "Carolina", "Débora", "Elisa", "Flávia", "Giovana", "Lívia", "Luana", "Marina", "Priscila", "Raquel", "Simone", "Thaís", "Vitória", "Yasmin", "Cláudia", "Rosana", "Sandra", "Lúcia", "Márcia", "Regina"];
const NOMES_M = ["André", "Bruno", "Carlos", "Diego", "Eduardo", "Felipe", "Gustavo", "Henrique", "Igor", "João", "Leonardo", "Marcelo", "Nicolas", "Otávio", "Paulo", "Rafael", "Rodrigo", "Thiago", "Vinícius", "Wagner", "Alexandre", "Caio", "Daniel", "Fábio", "Gabriel", "Hugo", "Luiz", "Mateus", "Pedro", "Ricardo", "Sérgio", "Túlio", "Renato", "Roberto", "Antônio", "Jorge"];
const SOBRENOMES = ["Silva", "Santos", "Oliveira", "Souza", "Rodrigues", "Ferreira", "Alves", "Pereira", "Lima", "Gomes", "Costa", "Ribeiro", "Martins", "Carvalho", "Almeida", "Lopes", "Soares", "Fernandes", "Vieira", "Barbosa", "Rocha", "Dias", "Nascimento", "Andrade", "Moreira", "Nunes", "Marques", "Machado", "Mendes", "Freitas", "Cardoso", "Ramos", "Teixeira", "Correia", "Pinto", "Moura", "Cavalcanti", "Araújo", "Campos", "Monteiro"];
const ALERGIAS = ["Dipirona", "Penicilina", "Ibuprofeno", "Sulfa", "Látex", "Frutos do mar", "AAS"];
const REMEDIOS = ["Losartana 50 mg 1x/dia", "Metformina 850 mg 2x/dia", "Levotiroxina 50 mcg em jejum", "Sinvastatina 20 mg à noite", "Escitalopram 10 mg 1x/dia", "Anlodipino 5 mg 1x/dia", "Omeprazol 20 mg em jejum", "Anticoncepcional oral"];
const SANGUE = ["O+", "O+", "O+", "A+", "A+", "B+", "AB+", "O-", "A-"];
const FONTES = [["google", 4], ["instagram", 3], ["indicacao", 3], ["site", 2], ["whatsapp", 2]];

// Queixa, CID e texto clínico por serviço.
const CASOS = {
  srv_consulta_clinica: [
    ["Cansaço há 2 meses e sono ruim", "R53", "Mal-estar e fadiga", "Fadiga sem sinal de alarme. Investigar anemia, tireoide e vitamina D.", "Hemograma, TSH, T4L, ferritina, 25-OH vitamina D. Higiene do sono. Retorno com exames."],
    ["Dor de cabeça frequente no fim do dia", "G44.2", "Cefaleia tensional", "Cefaleia tensional, piora com tela e postura.", "Pausas ativas, hidratação, analgésico simples se necessário (não dipirona se alérgica). Diário de dor por 30 dias."],
    ["Pressão alta na farmácia", "I10", "Hipertensão essencial", "PA elevada em 2 medidas. Provável HAS estágio 1.", "MRPA por 7 dias, dieta com menos sal, caminhada 150 min/semana. Exames de rotina e ECG."],
    ["Dor de garganta e febre há 3 dias", "J02.9", "Faringite aguda", "Faringite, sem placas, sem critérios para antibiótico.", "Sintomáticos, hidratação, sinais de alarme explicados. Retorno se piora em 48 h."],
    ["Check-up anual", "Z00.0", "Exame médico geral", "Assintomático, exame físico sem alterações.", "Rotina laboratorial, vacinas em dia, retorno anual."],
  ],
  srv_checkup_executivo: [
    ["Check-up pedido pela empresa", "Z00.0", "Exame médico geral", "Check-up sem alterações relevantes. IMC 27.", "Laboratório completo, ECG de repouso, ergometria. Meta de perda de 4 kg em 6 meses."],
    ["Check-up e colesterol alto no último exame", "E78.0", "Hipercolesterolemia pura", "LDL 172 mg/dL, risco cardiovascular intermediário.", "Dieta e atividade física por 90 dias, reavaliar LDL. Considerar estatina."],
  ],
  srv_cardiologia: [
    ["Palpitação ao deitar", "R00.2", "Palpitações", "Palpitação benigna provável, ECG normal.", "Holter 24 h, reduzir cafeína e energético. Retorno com Holter."],
    ["Falta de ar ao subir escada", "R06.0", "Dispneia", "Dispneia aos médios esforços, sem edema.", "Ecocardiograma, ergometria, hemograma. Orientado sinais de alarme."],
    ["Acompanhamento de hipertensão", "I10", "Hipertensão essencial", "HAS controlada com losartana, PA 128/82.", "Manter medicação. Retorno em 3 meses com exames."],
    ["Dor no peito ao esforço leve", "R07.4", "Dor torácica", "Dor torácica atípica, ECG sem isquemia.", "Ergometria com prioridade. Ir ao pronto-socorro se dor em repouso."],
  ],
  srv_protocolo_metabolico: [
    ["Quer emagrecer com acompanhamento", "E66.0", "Obesidade por excesso de calorias", "IMC 31, circunferência abdominal 104 cm.", "Plano alimentar, meta de 5% do peso em 90 dias, bioimpedância mensal."],
    ["Glicemia alterada no exame", "R73.0", "Glicemia de jejum alterada", "Pré-diabetes (GJ 112, HbA1c 6,0%).", "Mudança de estilo de vida, reavaliar HbA1c em 3 meses."],
    ["Ferritina baixa e queda de cabelo", "D50.9", "Anemia por deficiência de ferro", "Ferropenia sem anemia importante.", "Reposição oral de ferro por 90 dias, alimentação rica em ferro."],
  ],
  srv_bioimpedancia: [
    ["Bioimpedância de acompanhamento", "Z71.3", "Aconselhamento dietético", "Perda de 1,8 kg de gordura, massa magra preservada.", "Manter plano, ajuste de proteína no café da manhã."],
    ["Primeira bioimpedância", "Z71.3", "Aconselhamento dietético", "Gordura visceral nível 12.", "Plano alimentar e treino de força 3x/semana."],
  ],
  srv_retorno_exames: [
    ["Retorno com exames", "Z09", "Seguimento após tratamento", "Exames dentro da normalidade, vitamina D 22.", "Reposição de vitamina D, retorno em 6 meses."],
    ["Retorno: colesterol", "E78.0", "Hipercolesterolemia pura", "LDL caiu de 172 para 138 com dieta.", "Manter dieta, nova dosagem em 3 meses."],
    ["Retorno: tireoide", "E03.9", "Hipotireoidismo", "TSH 6,8, anti-TPO positivo.", "Levotiroxina 25 mcg em jejum, TSH em 6 semanas."],
  ],
};

const pacientes = [];
function novoPaciente(criadoEm) {
  const f = chance(0.58);
  const nome = `${pick(f ? NOMES_F : NOMES_M)} ${pick(SOBRENOMES)} ${pick(SOBRENOMES)}`;
  const idade = 18 + Math.floor(rnd() * 58);
  const nasc = `${Number(hojeSP.slice(0, 4)) - idade}-${pad(1 + Math.floor(rnd() * 12))}-${pad(1 + Math.floor(rnd() * 28))}`;
  const p = {
    id: id("pat"),
    nome,
    fone: `5511${9}${Math.floor(10000000 + rnd() * 89999999)}`,
    email: `${nome.split(" ")[0].normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()}.${Math.floor(rnd() * 900 + 100)}@exemplo.com`,
    nasc,
    fonte: peso(FONTES),
    alergia: chance(0.22) ? pick(ALERGIAS) : "",
    remedio: idade > 40 && chance(0.45) ? pick(REMEDIOS) : "",
    sangue: pick(SANGUE),
    criadoEm,
    consultas: [],
  };
  pacientes.push(p);
  return p;
}
// Base antiga (já eram pacientes antes da janela) + quem chega ao longo dos 3 meses.
for (let i = 0; i < 90; i++) novoPaciente(iso(somaDias(INICIO, -30 - Math.floor(rnd() * 300)), 10));

// ---------------------------------------------------------------- agenda
const ocupado = new Set(
  (await db.all("SELECT professional_id, starts_at FROM appointments WHERE clinic_id = ?", [CLI])).map((r) => `${r.professional_id}|${r.starts_at.slice(0, 13)}`),
);
const ags = [];
for (let dia = INICIO; dia <= FIM; dia = somaDias(dia, 1)) {
  if (dia === hojeSP) continue;
  const dow = diaUTC(dia).getUTCDay();
  if (dow === 0) continue;
  const passado = dia < hojeSP;
  const dist = (diaUTC(dia) - diaUTC(hojeSP)) / 86400000;
  // Ocupação: sobe ao longo dos 3 meses (a clínica cresce); no futuro, vai rareando.
  const progresso = passado ? (diaUTC(dia) - diaUTC(INICIO)) / (diaUTC(hojeSP) - diaUTC(INICIO)) : 1;
  const ocup = passado ? 0.3 + progresso * 0.2 : Math.max(0.1, 0.5 - dist * 0.03);
  const fim = dow === 6 ? 12 : 18;
  for (const pr of profs) {
    if (dow === 6 && pr.id !== "prof_helena") continue;
    for (let h = 8; h < fim; h++) {
      if (h === 12) continue;
      if (!chance(ocup) || ocupado.has(`${pr.id}|${dia}T${pad(h)}`)) continue;
      ags.push({ dia, h, m: chance(0.25) ? 30 : 0, prof: pr, passado });
    }
  }
}

// Escolhe o paciente: retorno de quem já veio ou alguém novo.
function pacientePara(dia) {
  const conhecidos = pacientes.filter((p) => p.criadoEm.slice(0, 10) <= dia);
  if (conhecidos.length && chance(0.62)) return pick(conhecidos);
  return novoPaciente(iso(somaDias(dia, -Math.floor(rnd() * 10) - 1), 9 + Math.floor(rnd() * 10)));
}

const insAg = stmt(`
  INSERT INTO appointments (id, clinic_id, patient_id, professional_id, service_id, kind, title, starts_at, ends_at, duration_min, status,
    price_cents, deposit_cents, deposit_status, deposit_paid_at, pix_txid, pix_payload, confirm_token, triage_token, triage_completed_at,
    confirmed_at, checked_in_at, called_at, called_room, chief_complaint, channel, notes, created_at, updated_at, risk, escuta_json,
    started_at, finished_at, desfecho_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, NULL, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, '{}')
`, [7, 8]);
const insTx = stmt(`
  INSERT INTO transactions (id, clinic_id, patient_id, appointment_id, professional_id, type, category, description, amount_cents, method, status, pix_txid, pix_payload, due_date, paid_at, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)
`);
const insNota = stmt(`
  INSERT INTO clinical_notes (id, clinic_id, patient_id, appointment_id, professional_id, author_name, note_type, title, subjective, objective, assessment, plan, content, created_at, cid_code, cid_label, sigtap_code, sigtap_label, prescription_json, body_marks_json)
  VALUES (?, ?, ?, ?, ?, ?, 'evolution', ?, ?, ?, ?, ?, '', ?, ?, ?, '', '', '[]', '[]')
`);
const METODOS = [["dinheiro", 26], ["cartao_credito", 30], ["cartao_debito", 16], ["pix", 28]];
const SALAS = { prof_helena: "Consultório 01", prof_rafael: "Consultório 02", prof_camila: "Consultório 03" };

const cont = { ag: 0, tx: 0, notas: 0, noShow: 0, canc: 0 };
// Os pacientes entram depois da agenda (a etapa do funil sai do histórico), mas as chaves
// estrangeiras valem na hora (no Postgres sempre): a agenda, o dinheiro e as evoluções são
// sorteados aqui, na mesma ordem, e gravados depois dos pacientes.
const depoisDosPacientes = [];
const adiar = (cmd) => ({ run: (...params) => { depoisDosPacientes.push([cmd, params]); } });
{
for (const a of ags) {
  const p = pacientePara(a.dia);
  const sid = peso(SERVICOS_DE[a.prof.id] || [[servicos[0].id, 1]]);
  const s = srv[sid];
  if (!s) continue;
  const caso = pick(CASOS[sid] || CASOS.srv_consulta_clinica);
  const ini = iso(a.dia, a.h, a.m);
  const fimAg = maisMin(ini, s.duration_min);
  const canal = peso([["site", 45], ["whatsapp", 30], ["admin", 25]]);
  const comSinal = canal === "site" && chance(0.7);
  let status;
  if (a.passado) status = peso([["completed", 84], ["no_show", 6], ["cancelled", 7], ["completed", 3]]);
  else status = chance(0.55) ? "confirmed" : "scheduled";
  const criado = maisMin(ini, -60 * 24 * (2 + Math.floor(rnd() * 12)));
  const sinalPago = comSinal && (status !== "scheduled" || chance(0.5));
  const depStatus = comSinal ? (sinalPago ? "paid" : "pending") : "none";
  const depPagoEm = sinalPago ? maisMin(criado, 20) : null;
  const atendido = status === "completed";
  const chegou = atendido ? maisMin(ini, -12 + Math.floor(rnd() * 10)) : null;
  const comecou = atendido ? maisMin(ini, Math.floor(rnd() * 15)) : null;
  const terminou = atendido ? maisMin(comecou, s.duration_min - 5 + Math.floor(rnd() * 12)) : null;
  const risco = atendido ? peso([["verde", 6], ["amarelo", 3], ["", 2]]) : "";
  const escuta = atendido
    ? JSON.stringify({
        pa: `${110 + Math.floor(rnd() * 45)}/${70 + Math.floor(rnd() * 25)}`,
        fc: 60 + Math.floor(rnd() * 35),
        fr: 14 + Math.floor(rnd() * 6),
        temp: Math.round((36 + rnd() * 1.2) * 10) / 10,
        peso: 52 + Math.floor(rnd() * 50),
        altura: 152 + Math.floor(rnd() * 38),
        sat: 95 + Math.floor(rnd() * 5),
        queixa: caso[0],
        obs: "",
        por: "Enf. Lia Martins",
        em: chegou,
      })
    : "{}";
  const aid = id("apt");
  const kind = sid === "srv_retorno_exames" ? "return" : canal === "admin" && chance(0.1) ? "fit_in" : "consultation";
  await adiar(insAg).run(
    aid, CLI, p.id, a.prof.id, sid, kind, s.name, ini, fimAg, s.duration_min, status,
    s.price_cents, comSinal ? s.deposit_cents : 0, depStatus, depPagoEm,
    crypto.randomBytes(12).toString("hex"),
    atendido && chance(0.6) ? maisMin(chegou, -60) : null,
    status === "confirmed" || atendido ? maisMin(criado, 60) : null,
    chegou, atendido ? maisMin(comecou, -1) : null, atendido ? SALAS[a.prof.id] || "Consultório 01" : "",
    caso[0], canal, criado, terminou || criado, risco, escuta, comecou, terminou,
  );
  cont.ag++;
  p.consultas.push({ aid, status, dia: a.dia, sid, prof: a.prof.id, caso, terminou });
  if (status === "no_show") cont.noShow++;
  if (status === "cancelled") cont.canc++;

  // Dinheiro: sinal no Pix (se teve) e o resto no dia, na forma que o paciente quis.
  if (comSinal) {
    await adiar(insTx).run(id("tx"), CLI, p.id, aid, a.prof.id, "income", "sinal_pix", `Sinal · ${s.name} (${p.nome})`, s.deposit_cents, "pix", sinalPago ? "paid" : "pending", a.dia, depPagoEm, criado);
    cont.tx++;
  }
  if (atendido) {
    const resto = s.price_cents - (sinalPago ? s.deposit_cents : 0);
    await adiar(insTx).run(id("tx"), CLI, p.id, aid, a.prof.id, "income", "consulta", `${s.name} (${p.nome})`, resto, peso(METODOS), "paid", a.dia, terminou, terminou);
    cont.tx++;
    if (chance(0.82)) {
      const autor = a.prof.name;
      await adiar(insNota).run(
        id("note"), CLI, p.id, aid, a.prof.id, autor, `${s.name}`,
        `${caso[0]}.${p.remedio ? ` Em uso de ${p.remedio}.` : ""}${p.alergia ? ` Alergia a ${p.alergia}.` : ""}`,
        `Bom estado geral, corado, hidratado. Sem outras alterações ao exame.`,
        caso[3], caso[4], terminou, caso[1], caso[2],
      );
      cont.notas++;
    }
  }
}
}

// ---------------------------------------------------------------- pacientes no banco (etapa do funil pelo histórico)
const insPac = stmt(`
  INSERT INTO patients (id, clinic_id, name, phone, email, cpf, birth_date, stage, estimated_value_cents, source, utm_source, utm_campaign,
    allergies, medications, blood_type, chief_complaint, triage_json, tags_json, stage_history_json, notes, last_visit_at, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, '', ?, ?, ?)
`);
// Alguns contatos que ainda não marcaram (leads).
for (let i = 0; i < 22; i++) novoPaciente(iso(somaDias(hojeSP, -Math.floor(rnd() * 25) - 1), 9 + Math.floor(rnd() * 11)));
await db.tx(async () => {
for (const p of pacientes) {
  const feitas = p.consultas.filter((c) => c.status === "completed");
  const futuras = p.consultas.filter((c) => c.status === "scheduled" || c.status === "confirmed");
  let stage = "lead_site";
  if (feitas.length >= 3) stage = "retorno_vip";
  else if (feitas.length === 2) stage = "em_tratamento";
  else if (futuras.some((c) => c.status === "confirmed")) stage = "confirmado";
  else if (futuras.length) stage = "agendado";
  else if (feitas.length === 1) stage = "avaliado";
  if (!p.consultas.length && p.criadoEm < INICIO) continue; // base antiga sem visita nesta janela: fica de fora
  const tags = [];
  if (stage === "retorno_vip") tags.push("VIP");
  if (p.fonte === "indicacao") tags.push("Indicação");
  if (p.fonte === "instagram") tags.push("Instagram");
  const ult = feitas.map((c) => c.terminou).sort().pop() || null;
  const queixa = (p.consultas[p.consultas.length - 1]?.caso || [""])[0];
  const valor = p.consultas.reduce((s, c) => s + (srv[c.sid]?.price_cents || 0), 0) || 42000;
  await insPac.run(
    p.id, CLI, p.nome, p.fone, p.email, p.nasc, stage, valor, p.fonte, p.fonte === "google" ? "google" : p.fonte === "instagram" ? "instagram" : "",
    p.fonte === "google" ? "checkup-dez" : "", p.alergia, p.remedio, p.sangue, queixa,
    JSON.stringify(tags), JSON.stringify([{ stage, at: utc(p.criadoEm), note: "Cadastro inicial no funil" }]), ult, p.criadoEm, ult || p.criadoEm,
  );
}
for (const [cmd, params] of depoisDosPacientes) await cmd.run(...params);
});
const ativos = pacientes.filter((p) => p.consultas.length || p.criadoEm >= INICIO);

// ---------------------------------------------------------------- lista de problemas
const insProb = stmt(`
  INSERT INTO patient_problems (id, clinic_id, patient_id, cid_code, label, status, history_json, opened_at, resolved_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const nomeProf = Object.fromEntries(profs.map((p) => [p.id, p.name]));
let nProb = 0;
await db.tx(async () => {
for (const p of ativos) {
  const vistos = new Set();
  for (const c of p.consultas.filter((x) => x.status === "completed")) {
    const [, cid, rotulo] = c.caso;
    if (cid.startsWith("Z") || vistos.has(cid)) continue;
    vistos.add(cid);
    const agudo = /^J0|^R/.test(cid);
    const resolvido = agudo && chance(0.7);
    const hist = [{ at: c.terminou, by: nomeProf[c.prof], action: "aberto", note: "Registrado na evolução" }];
    const resolvidoEm = resolvido ? maisMin(c.terminou, 60 * 24 * (7 + Math.floor(rnd() * 20))) : null;
    if (resolvido) hist.push({ at: resolvidoEm, by: nomeProf[c.prof], action: "resolvido", note: "Melhora completa no retorno" });
    await insProb.run(id("prob"), CLI, p.id, cid, rotulo, resolvido ? "resolvido" : "pendente", JSON.stringify(hist), c.terminou, resolvidoEm, resolvidoEm || c.terminou);
    nProb++;
  }
}
});

// ---------------------------------------------------------------- propostas (planos de tratamento)
const insProp = stmt(`
  INSERT INTO proposals (id, clinic_id, patient_id, professional_id, token, title, summary, items_json, total_cents, discount_cents, final_cents, deposit_cents,
    installments_label, guarantee_text, status, pix_txid, pix_payload, valid_until, sent_at, viewed_at, accepted_at, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)
`);
const PLANOS = [
  ["Protocolo Metabólico 90 dias", "prof_camila", [["3 consultas de nutrologia", 3, 46000], ["3 bioimpedâncias", 3, 18000], ["Plano alimentar sob medida", 1, 45000]]],
  ["Check-up Cardiológico Completo", "prof_rafael", [["Consulta cardiológica", 1, 49000], ["Ecocardiograma + Holter 24 h", 1, 98000], ["Retorno com laudos", 1, 24000]]],
  ["Programa Longevidade 6 meses", "prof_helena", [["6 consultas clínicas", 6, 42000], ["Check-up executivo + ECG", 1, 68000]]],
];
let nProp = 0;
await db.tx(async () => {
for (const p of ativos.filter((x) => x.consultas.some((c) => c.status === "completed")).slice(0, 26)) {
  const [titulo, prof, itens] = pick(PLANOS);
  const total = itens.reduce((s, [, q, v]) => s + q * v, 0);
  const desconto = Math.round(total * 0.1);
  const fim = total - desconto;
  const st = peso([["accepted", 9], ["viewed", 7], ["sent", 6]]);
  const criado = maisMin(p.consultas.find((c) => c.status === "completed").terminou, 30);
  const visto = st !== "sent" ? maisMin(criado, 60 * (2 + Math.floor(rnd() * 40))) : null;
  const aceito = st === "accepted" ? maisMin(visto, 60 * (1 + Math.floor(rnd() * 72))) : null;
  await insProp.run(
    id("prop"), CLI, p.id, prof, crypto.randomBytes(16).toString("hex"), titulo, `Plano pensado para ${p.nome.split(" ")[0]} depois da consulta.`,
    JSON.stringify(itens.map(([name, qty, unit_cents]) => ({ name, description: "", qty, unit_cents }))), total, desconto, fim, Math.round(fim * 0.2),
    `Até 6x de R$ ${(fim / 600).toFixed(2).replace(".", ",")} sem juros ou 10% à vista no Pix`, "Retorno extra sem custo se a meta não for atingida em 90 dias.",
    st, maisMin(criado, 60 * 24 * 15), criado, visto, aceito, criado, aceito || visto || criado,
  );
  if (aceito) {
    await insTx.run(id("tx"), CLI, p.id, null, prof, "income", "plano", `${titulo} (${p.nome}) · entrada`, Math.round(fim * 0.2), "pix", "paid", aceito.slice(0, 10), aceito, aceito);
  }
  nProp++;
}
});

// ---------------------------------------------------------------- despesas que faltam (dezembro até hoje)
await db.tx(async () => {
const mesAtual = hojeSP.slice(0, 7);
const jaTemAluguel = await db.one("SELECT 1 FROM transactions WHERE clinic_id = ? AND type = 'expense' AND category = 'aluguel' AND created_at LIKE ?", [CLI, `${mesAtual}%`]);
if (!jaTemAluguel && Number(hojeSP.slice(8, 10)) >= 5) {
  const at = iso(`${mesAtual}-05`, 9);
  await insTx.run(id("tx"), CLI, null, null, null, "expense", "aluguel", "Aluguel e Condomínio · Conj. 82 Jardins", 420000, "transferencia", "paid", at.slice(0, 10), at, at);
}
for (const [cat, desc, valor, met, dia] of [["insumos", "Insumos clínicos e esterilização", 38000, "pix", 2], ["software", "Sistemas, internet e telefone", 38000, "cartao_credito", 3]]) {
  if (Number(hojeSP.slice(8, 10)) < dia) continue;
  const at = iso(`${mesAtual}-${pad(dia)}`, 10);
  await insTx.run(id("tx"), CLI, null, null, null, "expense", cat, desc, valor, met, "paid", at.slice(0, 10), at, at);
}
// Contas a pagar do mês (pendentes).
for (const [cat, desc, valor, met, dia] of [["folha", "Folha da recepção e enfermagem", 310000, "transferencia", 25], ["marketing", "Google Ads · Campanha Check-up", 110000, "cartao_credito", 15]]) {
  const due = `${mesAtual}-${pad(dia)}`;
  if (due <= hojeSP) continue;
  await insTx.run(id("tx"), CLI, null, null, null, "expense", cat, desc, valor, met, "pending", due, null, iso(`${mesAtual}-01`, 9));
}
});

// ---------------------------------------------------------------- meses antes da janela
// Receita dos 9 meses anteriores, subindo devagar até o ritmo atual (o gráfico de 12 meses fica contínuo).
{
  const porMes = await db.one("SELECT COUNT(*) n, AVG(amount_cents) m FROM transactions WHERE clinic_id = ? AND id LIKE 'op3_tx%' AND category = 'consulta' AND created_at >= ? AND created_at < ?",
    [CLI, utc(iso(somaDias(INICIO, 0), 0)), utc(iso(somaDias(INICIO, 30), 0))]);
  const ritmo = Math.round((porMes.n || 150) * 1.4);
  const valores = servicos.map((x) => x.price_cents);
  const primeiroDia = `${INICIO.slice(0, 7)}-01`;
  await db.tx(async () => {
  for (let k = 9; k >= 1; k--) {
    const d = diaUTC(primeiroDia);
    d.setUTCMonth(d.getUTCMonth() - k);
    const ym = d.toISOString().slice(0, 7);
    const fator = (0.55 + (9 - k) * 0.045) * (ym.endsWith("-07") ? 0.85 : 1);
    const n = Math.round(ritmo * fator);
    for (let i = 0; i < n; i++) {
      const p = pick(pacientes);
      const dia = `${ym}-${pad(1 + Math.floor(rnd() * 28))}`;
      const at = iso(dia, 8 + Math.floor(rnd() * 10), Math.floor(rnd() * 59));
      const sv = pick(servicos);
      await insTx.run(id("tx"), CLI, null, null, pick(profs).id, "income", "consulta", `${sv.name} (${p.nome})`, pick(valores), peso(METODOS), "paid", dia, at, at);
    }
  }
  // Até o início da janela (o mês "quebrado").
  for (let dia = primeiroDia; dia < INICIO; dia = somaDias(dia, 1)) {
    if (diaUTC(dia).getUTCDay() === 0) continue;
    for (let i = 0; i < Math.round(ritmo / 25); i++) {
      const sv = pick(servicos);
      const at = iso(dia, 8 + Math.floor(rnd() * 10), Math.floor(rnd() * 59));
      await insTx.run(id("tx"), CLI, null, null, pick(profs).id, "income", "consulta", `${sv.name} (${pick(pacientes).nome})`, sv.price_cents, peso(METODOS), "paid", dia, at, at);
    }
  }
  });
}

// Repasse aos profissionais (40% do que entrou de consulta), pago no dia 10 do mês seguinte.
{
  await db.tx(async () => {
  const meses = await db.all(`SELECT substr(created_at,1,7) ym, SUM(amount_cents) c FROM transactions
    WHERE clinic_id = ? AND type = 'income' AND status = 'paid' AND category IN ('consulta','sinal_pix') GROUP BY 1 ORDER BY 1`, [CLI]);
  for (const { ym, c } of meses) {
    if (ym > hojeSP.slice(0, 7)) continue;
    const d = diaUTC(`${ym}-10`);
    d.setUTCMonth(d.getUTCMonth() + 1);
    const venc = d.toISOString().slice(0, 10);
    const pago = venc <= hojeSP;
    const at = iso(venc, 9);
    await insTx.run(id("tx"), CLI, null, null, null, "expense", "repasse", `Repasse aos profissionais · ${ym.slice(5)}/${ym.slice(0, 4)}`, Math.round(c * 0.4),
      "transferencia", pago ? "paid" : "pending", venc, pago ? at : null, pago ? at : iso(`${ym}-28`, 9));
  }
  });
}

// ---------------------------------------------------------------- recuperação (radar)
const insRec = stmt(`
  INSERT INTO recovery_actions (id, clinic_id, patient_id, appointment_id, proposal_id, queue_type, status, potential_cents, recovered_cents, script_used, channel, notes, created_at, resolved_at)
  VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, '', 'whatsapp', ?, ?, ?)
`);
let nRec = 0;
await db.tx(async () => {
for (const p of ativos) {
  for (const c of p.consultas.filter((x) => x.status === "no_show" || x.status === "cancelled")) {
    if (!chance(0.75)) continue;
    const st = peso([["recovered", 5], ["contacted", 3], ["dismissed", 2]]);
    const valor = srv[c.sid]?.price_cents || 42000;
    const quando = iso(somaDias(c.dia, 1), 10);
    await insRec.run(id("rec"), CLI, p.id, c.aid, c.status === "no_show" ? "anti_noshow" : "overdue_return", st, valor, st === "recovered" ? valor : 0,
      st === "recovered" ? "Remarcou para a semana seguinte" : st === "dismissed" ? "Mudou de cidade" : "Mensagem enviada, aguardando", quando, st === "contacted" ? null : maisMin(quando, 60 * 26));
    nRec++;
  }
}
});

// ---------------------------------------------------------------- conversas do WhatsApp
const insCt = stmt(`
  INSERT INTO wa_contacts (id, clinic_id, phone, name, jid, patient_id, unread_count, last_message_at, last_preview, created_at, ai_paused_until, needs_human, ai_error,
    assigned_user_id, department_id, conv_status, resolved_at, assigned_agent_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, NULL)
`);
const insMsg = stmt(`
  INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, wa_id, status, error, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)
`);
const ROTEIROS = [
  ["Agendamento", [["in", "Oi, boa tarde! Queria marcar uma consulta com a Dra. Helena"], ["out", "Oi! Tudo bem? Tenho quinta às 10h ou sexta às 15h. Qual fica melhor?"], ["in", "Quinta às 10h"], ["out", "Fechado! Mandei o link para confirmar. Qualquer coisa é só chamar 💙"], ["in", "Confirmado, obrigada!"]]],
  ["Agendamento", [["in", "Vocês atendem sábado?"], ["out", "Atendemos sim, das 8h às 12h, com a Dra. Helena. Quer que eu veja um horário?"], ["in", "Quero sim, de manhã cedo"], ["out", "Sábado às 8h30 está livre. Posso reservar?"]]],
  ["Financeiro", [["in", "Boa tarde, preciso da nota fiscal da consulta para o reembolso"], ["out", "Claro! Me passa o nome completo e o CPF do titular do plano, por favor"], ["in", "Mandei no e-mail também"], ["out", "Recebido. A nota sai até amanhã às 18h ✅"]]],
  ["Financeiro", [["in", "Paguei o sinal no Pix, chegou aí?"], ["out", "Chegou sim! Seu horário está garantido. Até lá 😊"]]],
  ["Pós-consulta", [["out", "Oi! Aqui é da clínica. Como você está depois da consulta de ontem?"], ["in", "Bem melhor, a dor de cabeça quase sumiu"], ["out", "Que ótimo! Não esqueça dos exames antes do retorno 💙"]]],
  ["Pós-consulta", [["in", "A doutora pediu exame de sangue, preciso de jejum?"], ["out", "Precisa de 8 horas de jejum. Pode beber água à vontade."], ["in", "Obrigado!"]]],
  ["Recepção", [["in", "Qual o endereço de vocês?"], ["out", "Rua Oscar Freire, 1200, conj. 82, Jardins. Tem estacionamento conveniado no prédio ao lado."]]],
  ["Recepção", [["in", "Vou me atrasar uns 15 minutos, tudo bem?"], ["out", "Tudo bem! Já avisei a equipe. Venha com calma."]]],
];
let nConv = 0;
// A recepcionista da demo (usr_demo_recepcao) so existe depois do primeiro login da equipe demo;
// sem ela as conversas abertas ficam na fila (a chave estrangeira vale na hora).
const recepcao = (await db.one("SELECT id FROM users WHERE id = ?", ["usr_demo_recepcao"]))?.id || null;
await db.tx(async () => {
const comConversa = ativos.filter((p) => p.consultas.length).sort(() => rnd() - 0.5).slice(0, 34);
for (const [i, p] of comConversa.entries()) {
  const [setor, roteiro] = pick(ROTEIROS);
  const recente = i < 9;
  const baseDia = recente ? somaDias(hojeSP, -Math.floor(rnd() * 2)) : somaDias(hojeSP, -2 - Math.floor(rnd() * 80));
  let t = iso(baseDia, baseDia === hojeSP ? 8 + Math.floor(rnd() * 3) : 9 + Math.floor(rnd() * 9), Math.floor(rnd() * 50));
  const cid = id("wac");
  const msgs = [];
  for (const [dir, texto] of roteiro) {
    t = maisMin(t, 1 + Math.floor(rnd() * 6));
    msgs.push([dir, texto, t]);
  }
  // As recentes ficam abertas, algumas sem resposta ainda.
  const aberta = recente;
  const semResposta = aberta && i < 4;
  // Quem ainda espera resposta escreveu há poucos minutos (relógio de verdade).
  const agoraMenos = (min) => {
    const d = new Date(Date.now() - min * 60_000 - 3 * 3600_000);
    return `${d.toISOString().slice(0, 16)}:00-03:00`;
  };
  const lista = semResposta ? [["in", msgs.find((m) => m[0] === "in")[1], agoraMenos(3 + i * 7)]] : msgs;
  const ultima = lista[lista.length - 1];
  await insCt.run(cid, CLI, p.fone, p.nome, `${p.fone}@s.whatsapp.net`, p.id, semResposta ? 1 + (i % 2) : 0, ultima[2], ultima[1].slice(0, 120), lista[0][2],
    0, aberta && !semResposta ? recepcao : null, deptos[setor] || null, aberta ? "open" : "resolved", aberta ? null : maisMin(ultima[2], 30));
  for (const [dir, texto, quando] of lista) {
    await insMsg.run(id("wam"), CLI, cid, dir, dir === "out" ? "Rita Souza" : "", texto, "{}", dir === "out" ? "read" : "received", quando);
  }
  nConv++;
}
});

// Sem PRAGMA foreign_keys OFF/ON nem foreign_key_check: os pacientes sao gravados antes da
// agenda (ver depoisDosPacientes), entao as chaves valem a cada INSERT nos dois bancos.

const resumo = await db.all(`
  SELECT substr(created_at,1,7) mes,
         SUM(CASE WHEN type='income' AND status='paid' THEN amount_cents ELSE 0 END)/100 receita,
         SUM(CASE WHEN type='expense' AND status='paid' THEN amount_cents ELSE 0 END)/100 despesa
  FROM transactions WHERE clinic_id = ? AND created_at >= ? GROUP BY 1 ORDER BY 1
`, [CLI, somaDias(INICIO, -31)]);
console.log(`Janela ${INICIO} → ${FIM} (hoje ${hojeSP} fica com o dia demo)`);
console.log(`pacientes: ${ativos.length} · agendamentos: ${cont.ag} (faltas ${cont.noShow}, cancelados ${cont.canc}) · lançamentos: ${cont.tx} · evoluções: ${cont.notas}`);
console.log(`problemas: ${nProb} · propostas: ${nProp} · recuperação: ${nRec} · conversas: ${nConv}`);
console.table(resumo);
await db.close();
