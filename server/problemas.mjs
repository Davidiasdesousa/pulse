/**
 * Lista de problemas do paciente: cada queixa ou CID vira um item que fica
 * "pendente" até o profissional marcar "resolvido". Nada se apaga: cada passo
 * (abriu, resolveu, voltou, anotação) entra no histórico do item.
 */
import express from "express";
import { makeId } from "./db.mjs";
import { audit } from "./security.mjs";
import { forNoKeyUpdate, lockResource } from "./data/locks.mjs";

export function ensureProblemSchema(raw) {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS patient_problems (
      id TEXT PRIMARY KEY,
      clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      cid_code TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pendente',
      history_json TEXT NOT NULL DEFAULT '[]',
      opened_at TEXT NOT NULL,
      resolved_at TEXT DEFAULT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_patient_problems_patient ON patient_problems(clinic_id, patient_id, status);
  `);
}

const parseHistory = (s) => {
  try {
    const v = JSON.parse(s || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

const format = (r) => ({
  id: r.id,
  cidCode: r.cid_code,
  label: r.label,
  status: r.status,
  openedAt: r.opened_at,
  resolvedAt: r.resolved_at,
  history: parseHistory(r.history_json),
});

function push(db, row, entry) {
  const history = [...parseHistory(row.history_json), entry];
  return JSON.stringify(history.slice(-60));
}

/**
 * Evolução com CID: abre o problema (ou reabre, se já estava resolvido).
 * Quem chama passa o nome de quem registrou.
 */
export async function touchProblemFromNote(db, { clinicId, patientId, cidCode, cidLabel, by, at }) {
  const code = String(cidCode || "").trim().toUpperCase();
  if (!code) return;
  // Le o ultimo problema e grava a partir dele: atomico (D20). Chamado de dentro de outra db.tx, vira um savepoint.
  await db.tx(async (tx) => {
    // Postgres (D20): a lista de problemas do paciente e lida e gravada um de cada vez.
    await lockResource(tx, "problemas-paciente", `${clinicId}:${patientId}`);
    const row = await tx.one("SELECT * FROM patient_problems WHERE clinic_id = ? AND patient_id = ? AND cid_code = ? ORDER BY opened_at DESC LIMIT 1", [clinicId, patientId, code]);
    if (!row) {
      await tx.run(
        `INSERT INTO patient_problems (id, clinic_id, patient_id, cid_code, label, status, history_json, opened_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pendente', ?, ?, ?)`,
        [makeId("prb"), clinicId, patientId, code, String(cidLabel || code).slice(0, 200), JSON.stringify([{ at, by, action: "aberto", note: "Registrado na evolução" }]), at, at],
      );
      return;
    }
    if (row.status === "resolvido") {
      await tx.run("UPDATE patient_problems SET status = 'pendente', resolved_at = NULL, history_json = ?, updated_at = ? WHERE id = ?", [
        push(tx, row, { at, by, action: "reaberto", note: "Voltou em nova evolução" }),
        at,
        row.id,
      ]);
    }
  });
}

/** Evoluções antigas com CID que ainda não viraram item da lista. */
async function backfill(db, clinicId, patientId) {
  // Le o que ja existe e insere o que falta: junto, para dois GET simultaneos nao duplicarem (D20).
  await db.tx(async (tx) => {
    // Mesma trava do touchProblemFromNote (D20, Postgres).
    await lockResource(tx, "problemas-paciente", `${clinicId}:${patientId}`);
    const notes = await tx.all(
      `SELECT n.cid_code, n.cid_label, n.created_at, COALESCE(pr.name, n.author_name, '') AS who
       FROM clinical_notes n LEFT JOIN professionals pr ON pr.id = n.professional_id
       WHERE n.clinic_id = ? AND n.patient_id = ? AND n.cid_code != '' ORDER BY n.created_at`,
      [clinicId, patientId],
    );
    const have = new Set((await tx.all("SELECT cid_code FROM patient_problems WHERE clinic_id = ? AND patient_id = ?", [clinicId, patientId])).map((r) => r.cid_code));
    for (const n of notes) {
      const code = String(n.cid_code).trim().toUpperCase();
      if (have.has(code)) continue;
      have.add(code);
      await tx.run(
        `INSERT INTO patient_problems (id, clinic_id, patient_id, cid_code, label, status, history_json, opened_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pendente', ?, ?, ?)`,
        [makeId("prb"), clinicId, patientId, code, String(n.cid_label || code).slice(0, 200), JSON.stringify([{ at: n.created_at, by: n.who, action: "aberto", note: "Registrado na evolução" }]), n.created_at, n.created_at],
      );
    }
  });
}

export function createProblemasRouter(db) {
  if (db.dialect === "sqlite") ensureProblemSchema(db.raw); // M2-T7: remover ramo sqlite (Postgres: migracoes)
  const router = express.Router();

  const whoIs = async (req) => (await db.one("SELECT name FROM users WHERE id = ?", [req.user?.id]))?.name || "Equipe";
  const patientOf = (req) => db.one("SELECT id FROM patients WHERE id = ? AND clinic_id = ?", [req.params.id, req.clinic.id]);
  const list = async (req) =>
    (await db.all("SELECT * FROM patient_problems WHERE clinic_id = ? AND patient_id = ? ORDER BY CASE status WHEN 'pendente' THEN 0 ELSE 1 END, COALESCE(resolved_at, opened_at) DESC", [req.clinic.id, req.params.id]))
      .map(format);

  router.get("/patients/:id/problemas", async (req, res) => {
    if (!(await patientOf(req))) return res.status(404).json({ error: "Paciente não encontrado.", code: "NOT_FOUND" });
    await backfill(db, req.clinic.id, req.params.id);
    return res.json({ problems: await list(req) });
  });

  router.post("/patients/:id/problemas", async (req, res) => {
    if (!(await patientOf(req))) return res.status(404).json({ error: "Paciente não encontrado.", code: "NOT_FOUND" });
    const label = String(req.body?.label || "").trim().slice(0, 200);
    const cidCode = String(req.body?.cidCode || "").trim().toUpperCase().slice(0, 8);
    if (label.length < 2) return res.status(400).json({ error: "Escreva o problema (ex.: dor lombar).", code: "INVALID_LABEL" });
    const at = new Date().toISOString();
    await db.run(
      `INSERT INTO patient_problems (id, clinic_id, patient_id, cid_code, label, status, history_json, opened_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pendente', ?, ?, ?)`,
      [makeId("prb"), req.clinic.id, req.params.id, cidCode, label, JSON.stringify([{ at, by: await whoIs(req), action: "aberto", note: String(req.body?.note || "").trim().slice(0, 400) }]), at, at],
    );
    await audit(db, req, "patient.problem_opened", { meta: { patientId: req.params.id } });
    return res.status(201).json({ problems: await list(req) });
  });

  /** status: resolvido | pendente; ou só uma anotação no histórico. */
  router.patch("/patients/:id/problemas/:problemId", async (req, res) => {
    const status = req.body?.status;
    const note = String(req.body?.note || "").trim().slice(0, 400);
    const at = new Date().toISOString();
    const by = await whoIs(req);
    // Le o historico e grava a partir dele: atomico, senao duas anotacoes simultaneas perdem uma (D20).
    const out = await db.tx(async (tx) => {
      const row = await tx.one(`SELECT * FROM patient_problems WHERE id = ? AND clinic_id = ? AND patient_id = ?${forNoKeyUpdate(tx)}`, [req.params.problemId, req.clinic.id, req.params.id]);
      if (!row) return { status: 404, body: { error: "Problema não encontrado.", code: "NOT_FOUND" } };
      if (status !== undefined && status !== "resolvido" && status !== "pendente") return { status: 400, body: { error: "Situação inválida.", code: "INVALID_STATUS" } };
      if (status === undefined && !note) return { status: 400, body: { error: "Nada para registrar.", code: "EMPTY" } };
      let action = "nota";
      let next = row.status;
      if (status && status !== row.status) {
        action = status === "resolvido" ? "resolvido" : "reaberto";
        next = status;
      }
      await tx.run("UPDATE patient_problems SET status = ?, resolved_at = ?, history_json = ?, updated_at = ? WHERE id = ?", [
        next,
        next === "resolvido" ? (row.status === "resolvido" ? row.resolved_at : at) : null,
        push(tx, row, { at, by, action, note }),
        at,
        row.id,
      ]);
      return { status: 200, action, rowId: row.id };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    const action = out.action;
    await audit(db, req, `patient.problem_${action}`, { meta: { patientId: req.params.id, problemId: out.rowId } });
    return res.json({ problems: await list(req) });
  });

  return router;
}
