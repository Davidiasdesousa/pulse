/**
 * Dia de demonstração: quando alguém entra na demo e a clínica demo não tem
 * nada marcado hoje, monta um dia de atendimento com gente em cada etapa
 * (já atendido, na fila, passou pela enfermagem, chega mais tarde). Assim a
 * recepção, a enfermagem e o médico têm o que ver. Só roda na clínica demo,
 * uma vez por dia (os atendimentos do dia demo têm id apt_demo_*).
 */
import { makeId } from "./db.mjs";
import { lockResource } from "./data/locks.mjs";
import { getSaoPauloTodayDateStr, toSaoPauloIso } from "./routes-public.mjs";

const DEMO_CLINIC_ID = "cli_helena";

// minutos em relação a agora · profissional · paciente · situação
const PLAN = [
  [-180, "prof_rafael", "pat_04", "completed", "Dor no peito ao subir escada"],
  [-120, "prof_rafael", "pat_10", "completed", "Retorno de exames"],
  [-40, "prof_rafael", "pat_02", "waiting_escuta", "Pressão alta e dor de cabeça"],
  [-25, "prof_rafael", "pat_06", "waiting", "Cansaço e falta de ar"],
  [-10, "prof_rafael", "pat_13", "waiting", "Palpitação"],
  [45, "prof_rafael", "pat_08", "confirmed", ""],
  [120, "prof_rafael", "pat_12", "scheduled", ""],
  [-60, "prof_helena", "pat_01", "completed", "Check-up anual"],
  [-20, "prof_helena", "pat_05", "waiting_escuta", "Cansaço e queda de cabelo"],
  [30, "prof_helena", "pat_07", "confirmed", ""],
  [90, "prof_helena", "pat_03", "scheduled", ""],
  [-15, "prof_camila", "pat_11", "waiting", "Avaliação nutricional"],
  [60, "prof_camila", "pat_09", "scheduled", ""],
];

const ESCUTA = {
  pat_02: { pa: "158/96", fc: 88, fr: 18, temp: 36.6, peso: 92, altura: 178, glicemia: 112, sat: 97, risk: "amarelo" },
  pat_05: { pa: "112/72", fc: 76, fr: 16, temp: 36.4, peso: 61, altura: 165, glicemia: 89, sat: 98, risk: "verde" },
};

// Problemas com histórico para o médico ver pendente x resolvido.
const DEMO_PROBLEMS = [
  ["pat_02", "I10", "Hipertensão essencial", "pendente", -400, null, "Dr. Rafael Nogueira"],
  ["pat_02", "M545", "Dor lombar baixa", "resolvido", -120, -30, "Dr. Rafael Nogueira"],
  ["pat_02", "", "Cefaleia ao acordar", "pendente", -3, null, "Enf. Lia Martins"],
  ["pat_06", "R060", "Falta de ar aos esforços", "pendente", -20, null, "Dr. Rafael Nogueira"],
  ["pat_06", "J069", "Infecção de vias aéreas superiores", "resolvido", -90, -76, "Dr. Rafael Nogueira"],
  ["pat_13", "R002", "Palpitação", "pendente", -10, null, "Dr. Rafael Nogueira"],
  ["pat_05", "E039", "Hipotireoidismo", "pendente", -300, null, "Dra. Helena Vilar"],
  ["pat_05", "D509", "Anemia por falta de ferro", "resolvido", -200, -60, "Dra. Helena Vilar"],
];

async function ensureDemoProblems(db, now) {
  await db.tx(async (tx) => {
    // Postgres (D20): duas chamadas simultaneas (logins da demo) montam uma vez so.
    await lockResource(tx, "demo-dia", DEMO_CLINIC_ID);
    return inserirDemoProblems(tx, now);
  });
}

async function inserirDemoProblems(db, now) {
  const day = (d) => new Date(now.getTime() + d * 86400000).toISOString();
  const has = "SELECT 1 FROM patient_problems WHERE clinic_id = ? AND patient_id = ? LIMIT 1";
  const ins =
    `INSERT INTO patient_problems (id, clinic_id, patient_id, cid_code, label, status, history_json, opened_at, resolved_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const seen = new Set();
  for (const [pat, cid, label, status, opened, resolved, by] of DEMO_PROBLEMS) {
    if (!seen.has(pat) && await db.one(has, [DEMO_CLINIC_ID, pat])) seen.add(`skip:${pat}`);
    seen.add(pat);
    if (seen.has(`skip:${pat}`)) continue;
    if (!(await db.one("SELECT 1 FROM patients WHERE id = ? AND clinic_id = ?", [pat, DEMO_CLINIC_ID]))) continue;
    const history = [{ at: day(opened), by, action: "aberto", note: "Registrado na evolução" }];
    if (status === "resolvido") {
      history.push({ at: day(Math.round((opened + resolved) / 2)), by, action: "nota", note: "Melhorando com o tratamento" });
      history.push({ at: day(resolved), by, action: "resolvido", note: "" });
    }
    await db.run(ins, [makeId("prb"), DEMO_CLINIC_ID, pat, cid, label, status, JSON.stringify(history), day(opened), status === "resolvido" ? day(resolved) : null, day(resolved ?? opened)]);
  }
}

export async function ensureDemoDay(db, now = new Date()) {
  if (!(await db.one("SELECT 1 FROM clinics WHERE id = ?", [DEMO_CLINIC_ID]))) return 0;
  try {
    await ensureDemoProblems(db, now);
  } catch {
    /* extra da demo */
  }
  // Checagem de "ja montado hoje" e insercoes na mesma transacao (D20): chamadas simultaneas nao duplicam o dia.
  return db.tx(async (tx) => {
    await lockResource(tx, "demo-dia", DEMO_CLINIC_ID);
    return montarDiaDemo(tx, now);
  });
}

async function montarDiaDemo(db, now) {
  const today = getSaoPauloTodayDateStr(now);
  const has = (await db.one("SELECT COUNT(*) AS n FROM appointments WHERE clinic_id = ? AND id LIKE 'apt_demo_%' AND substr(starts_at, 1, 10) = ?", [DEMO_CLINIC_ID, today])).n;
  if (has > 0) return 0;

  const services = await db.all("SELECT * FROM services WHERE clinic_id = ? AND active = 1 ORDER BY sort_order", [DEMO_CLINIC_ID]);
  const profs = new Map((await db.all("SELECT id, room_name FROM professionals WHERE clinic_id = ?", [DEMO_CLINIC_ID])).map((p) => [p.id, p]));
  const patients = new Set((await db.all("SELECT id FROM patients WHERE clinic_id = ?", [DEMO_CLINIC_ID])).map((p) => p.id));
  if (!services.length) return 0;

  // Começa no início do dia se for muito cedo: o dia demo fica dentro de hoje.
  const startOfDay = new Date(`${today}T06:30:00-03:00`).getTime();
  const endOfDay = new Date(`${today}T20:30:00-03:00`).getTime();
  // Hora real: o que já passou fica concluído, quem está na fila chegou agora. Nada antes das 6h30.
  const base = Math.min(now.getTime(), endOfDay - 120 * 60000);

  const insert = `
    INSERT INTO appointments (id, clinic_id, patient_id, professional_id, service_id, kind, title, starts_at, ends_at, duration_min,
      status, price_cents, deposit_cents, deposit_status, deposit_paid_at, confirmed_at, checked_in_at, started_at, finished_at,
      chief_complaint, escuta_json, risk, channel, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'consultation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'site', ?, ?)
  `;
  let n = 0;
  for (const [i, [offset, profId, patId, kind, complaint]] of PLAN.entries()) {
    if (!profs.has(profId) || !patients.has(patId)) continue;
    const svc = services[i % services.length];
    const start = new Date(base + offset * 60000);
    if (start.getTime() < startOfDay) continue;
    start.setSeconds(0, 0);
    start.setMinutes(Math.round(start.getMinutes() / 5) * 5);
    const end = new Date(start.getTime() + svc.duration_min * 60000);
    const iso = (d) => d.toISOString();
    const arrived = kind === "completed" || kind.startsWith("waiting") ? iso(new Date(start.getTime() - 8 * 60000)) : null;
    const status = kind === "waiting_escuta" ? "waiting" : kind;
    const esc = kind === "waiting_escuta" && ESCUTA[patId] ? ESCUTA[patId] : null;
    const escuta = esc
      ? { ...esc, queixa: complaint, obs: "", por: "Enf. Lia Martins", em: iso(new Date(start.getTime() - 3 * 60000)) }
      : {};
    delete escuta.risk;
    const paid = svc.deposit_cents > 0 && status !== "scheduled";
    await db.run(insert, [
      makeId("apt_demo"),
      DEMO_CLINIC_ID,
      patId,
      profId,
      svc.id,
      svc.name,
      toSaoPauloIso(start),
      toSaoPauloIso(end),
      svc.duration_min,
      status,
      svc.price_cents,
      svc.deposit_cents,
      paid ? "paid" : svc.deposit_cents > 0 ? "pending" : "waived",
      paid ? iso(new Date(start.getTime() - 86400000)) : null,
      status === "scheduled" ? null : iso(new Date(start.getTime() - 86400000)),
      arrived,
      kind === "completed" ? iso(start) : null,
      kind === "completed" ? iso(end) : null,
      complaint,
      JSON.stringify(escuta),
      esc ? esc.risk : "",
      iso(now),
      iso(now),
    ]);
    n += 1;
  }
  // Com escuta da enfermagem ligada, a enfermagem tem fila para ver.
  if (n > 0) await db.run("UPDATE clinics SET escuta_inicial = 1 WHERE id = ?", [DEMO_CLINIC_ID]);
  return n;
}
