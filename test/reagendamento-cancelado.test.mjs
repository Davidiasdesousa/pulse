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
process.env.PULSO_PUBLICO_ESCRITAS_POR_MIN = "100000";

let server;
let db;
let base;
let ctx;
// Gatilho: logo DEPOIS de uma leitura (inclusive dentro da tx) que case com `re` e com o 1o
// parametro `id`, roda `fn` (uma vez) antes de devolver o resultado.
const gatilhos = [];
const aposLeitura = (re, id, fn) => gatilhos.push({ re, id, fn });
const comGatilho = (h) => ({
  ...h,
  one: async (s, p) => {
    const r = await h.one(s, p);
    const i = gatilhos.findIndex((g) => g.re.test(s) && p && p[0] === g.id);
    if (i >= 0) await gatilhos.splice(i, 1)[0].fn();
    return r;
  },
  tx: (fn) => h.tx((t) => fn(comGatilho(t))),
});

before(async () => {
  // Latencia depois de cada leitura: o `row` do reagendamento fica velho quando o cancelamento chega no meio.
  const lento = comGatilho(comLatencia(await dbDeTeste()));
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
  assert.ok(slots.length >= 6);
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


const idDoToken = async (token) => (await db.one("SELECT id FROM appointments WHERE confirm_token = ?", [token])).id;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// Intercalacao forcada: o cancelamento entra logo depois de o reagendamento reler a consulta
// dentro da tx. Com a trava (FOR NO KEY UPDATE na releitura), o cancelamento espera o
// reagendamento terminar e vem depois; sem ela, o cancelamento grava no meio e o reagendamento
// sobrescreve com 'confirmed' (a consulta cancelada e revivida).
test("cancelamento no meio do reagendamento: espera a vez e a consulta termina cancelada", async () => {
  const token = await reservar(ctx.slots[0].startsAt, 1);
  const alvo = ctx.slots[1];
  let canc;
  aposLeitura(/SELECT status, notes FROM appointments WHERE id/, await idDoToken(token), async () => {
    canc = postar(`/api/public/confirm/${token}`, { action: "cancel", reason: "imprevisto" });
    await espera(300);
  });
  const rReag = await postar(`/api/public/confirm/${token}`, { action: "reschedule", startsAt: alvo.startsAt, professionalId: ctx.prof.id });
  const rCanc = await canc;
  assert.equal(rReag.status, 200);
  assert.equal(rCanc.status, 200);
  const row = await db.one("SELECT status, starts_at, notes FROM appointments WHERE confirm_token = ?", [token]);
  assert.equal(row.status, "cancelled", "o reagendamento nao pode reviver a consulta cancelada");
  assert.equal(row.starts_at, alvo.startsAt);
  assert.ok(row.notes.includes("Reagendado"));
  assert.ok(row.notes.indexOf("Reagendado") < row.notes.indexOf("Cancelado pelo paciente"), row.notes);
});

// O inverso: o reagendamento entra logo depois de o cancelamento reler as notas dentro da tx. Com
// a trava, o reagendamento espera, ve a consulta cancelada e e recusado; sem ela, ele grava no
// meio e o cancelamento por cima apaga a nota do reagendamento.
test("reagendamento no meio do cancelamento: espera a vez e é recusado", async () => {
  const token = await reservar(ctx.slots[4].startsAt, 3);
  let reag;
  aposLeitura(/SELECT notes FROM appointments WHERE id/, await idDoToken(token), async () => {
    reag = postar(`/api/public/confirm/${token}`, { action: "reschedule", startsAt: ctx.slots[5].startsAt, professionalId: ctx.prof.id });
    await espera(300);
  });
  const rCanc = await postar(`/api/public/confirm/${token}`, { action: "cancel", reason: "imprevisto" });
  const rReag = await reag;
  assert.equal(rCanc.status, 200);
  assert.equal(rReag.status, 409, "o reagendamento nao pode reviver a consulta cancelada");
  assert.equal((await rReag.json()).code, "ALREADY_CANCELLED");
  const row = await db.one("SELECT status, starts_at, notes FROM appointments WHERE confirm_token = ?", [token]);
  assert.equal(row.status, "cancelled");
  assert.equal(row.starts_at, ctx.slots[4].startsAt);
  assert.ok(row.notes.includes("Cancelado pelo paciente"));
  assert.ok(!row.notes.includes("Reagendado"));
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

// Revisao M11 (publico menor 4): o link antigo do paciente nao cancela nem remarca consulta que ja
// andou na recepcao ou terminou (atendida, faltou, chamada, na espera, em atendimento), nem cancela
// de novo a cancelada. A consulta fica como esta.
test("link do paciente: consulta encerrada ou em atendimento nao e cancelada nem remarcada (409)", async () => {
  const token = await reservar(ctx.slots.at(-1).startsAt, 9);
  const id = await idDoToken(token);
  for (const status of ["completed", "no_show", "called", "waiting", "in_progress"]) {
    await db.run("UPDATE appointments SET status = ? WHERE id = ?", [status, id]);
    const canc = await postar(`/api/public/confirm/${token}`, { action: "cancel" });
    assert.equal(canc.status, 409, status);
    assert.equal((await canc.json()).code, "INVALID_STATE");
    const reag = await postar(`/api/public/confirm/${token}`, { action: "reschedule", startsAt: ctx.slots.at(-2).startsAt, professionalId: ctx.prof.id });
    assert.equal(reag.status, 409, status);
    const conf = await postar(`/api/public/confirm/${token}`, { action: "confirm" });
    assert.equal((await conf.json()).status, status, "confirmar nao tira a consulta da recepcao nem desfaz a falta");
    const row = await db.one("SELECT status, starts_at FROM appointments WHERE id = ?", [id]);
    assert.deepEqual([row.status, row.starts_at], [status, ctx.slots.at(-1).startsAt]);
  }
  await db.run("UPDATE appointments SET status = 'cancelled' WHERE id = ?", [id]);
  const deNovo = await postar(`/api/public/confirm/${token}`, { action: "cancel" });
  assert.equal(deNovo.status, 409);
  assert.equal((await deNovo.json()).code, "ALREADY_CANCELLED");
});
