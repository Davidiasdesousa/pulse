import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { comLatencia } from "./helpers/com-latencia.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-resched-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let server;
let db;
let base;
let ctx;

before(async () => {
  // Latencia depois de cada leitura: o `row` do reagendamento fica velho quando o cancelamento chega no meio.
  const lento = comLatencia(await dbDeTeste(path.join(tmpDir, "agenda.sqlite")));
  const created = await createApp({
    db: lento,
    autoSeed: true,
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  db = created.db;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const info = await (await fetch(`${base}/api/public/clinic/default`)).json();
  const service = info.services[0];
  const prof = info.professionals[0];
  const slotsRes = await (
    await fetch(`${base}/api/public/clinic/default/slots?days=7&serviceId=${service.id}&professionalId=${prof.id}`)
  ).json();
  const slots = [];
  let fim = "";
  for (const s of slotsRes.slots) {
    if (s.startsAt >= fim) {
      slots.push(s);
      fim = s.endsAt;
    }
  }
  assert.ok(slots.length >= 4);
  ctx = { service, prof, slots };
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const postar = (url, body) =>
  fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function reservar(startsAt, i) {
  const res = await postar("/api/public/clinic/default/book", {
    serviceId: ctx.service.id,
    professionalId: ctx.prof.id,
    startsAt,
    patient: { name: `Paciente R${i}`, phone: `1196${String(3000000 + i).slice(-7)}` },
    pagarNaClinica: true,
  });
  assert.equal(res.status, 201);
  return (await res.json()).appointment.confirmToken;
}

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

test("cancelamento simultâneo ao reagendamento: a consulta cancelada não é revivida", async () => {
  const token = await reservar(ctx.slots[0].startsAt, 1);
  const alvo = ctx.slots[1];
  const reag = postar(`/api/public/confirm/${token}`, { action: "reschedule", startsAt: alvo.startsAt, professionalId: ctx.prof.id });
  await espera(5);
  const canc = postar(`/api/public/confirm/${token}`, { action: "cancel", reason: "imprevisto" });
  const [rReag, rCanc] = await Promise.all([reag, canc]);
  assert.equal(rCanc.status, 200);
  const row = await db.one("SELECT status, starts_at, notes FROM appointments WHERE confirm_token = ?", [token]);
  // O cancelamento sempre vale e nunca e desfeito, quem quer que chegue antes na tx.
  assert.equal(row.status, "cancelled", "o reagendamento nao pode reviver a consulta cancelada");
  assert.ok(row.notes.includes("Cancelado pelo paciente"));
  // A ordem de disparo nao garante a ordem de chegada na tx (I/O de rede): vale qualquer um dos
  // dois desfechos consistentes, conforme quem pegou a trava da consulta primeiro.
  if (rReag.status === 409) {
    // Cancelamento antes: o reagendamento e recusado e a consulta fica onde estava.
    assert.equal((await rReag.json()).code, "ALREADY_CANCELLED");
    assert.equal(row.starts_at, ctx.slots[0].startsAt);
    assert.ok(!row.notes.includes("Reagendado"));
  } else {
    // Reagendamento antes: valeu, e o cancelamento veio depois (o horario novo fica livre).
    assert.equal(rReag.status, 200);
    assert.equal(row.starts_at, alvo.startsAt);
    assert.ok(row.notes.includes("Reagendado"));
    assert.ok(row.notes.indexOf("Reagendado") < row.notes.indexOf("Cancelado pelo paciente"));
  }
});

// Sem corrida (chamadas em sequência). Horário próprio (slots[3]): o slots[1] é disputado pelo
// teste anterior e pode ter ficado ocupado pelo reagendamento que venceu.
test("reagendar depois do cancelamento também é recusado e o horário novo fica livre", async () => {
  const token = await reservar(ctx.slots[2].startsAt, 2);
  assert.equal((await postar(`/api/public/confirm/${token}`, { action: "cancel" })).status, 200);
  const res = await postar(`/api/public/confirm/${token}`, { action: "reschedule", startsAt: ctx.slots[3].startsAt, professionalId: ctx.prof.id });
  assert.equal(res.status, 409);
  const n = await db.one(
    "SELECT COUNT(*) AS n FROM appointments WHERE professional_id = ? AND starts_at = ? AND status NOT IN ('cancelled','no_show')",
    [ctx.prof.id, ctx.slots[3].startsAt],
  );
  assert.equal(n.n, 0);
});
