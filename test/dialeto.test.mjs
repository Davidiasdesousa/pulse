// Consultas reescritas na M2-T3 para rodar igual no SQLite (hoje) e no Postgres (M2-T4).
// Cada caso roda nos dois bancos; o do Postgres e pulado sem PULSO_TEST_DATABASE_URL.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createPgDb } from "../server/data/pg.mjs";
import { wrapSqlite } from "../server/data/db.mjs";
import { addDays, monthRangeSp } from "../server/routes-gestao.mjs";
import { criarBancoDeTeste, PG_SKIP } from "./helpers/pg.mjs";

const DDL = `
  CREATE TABLE wa_agent_status (
    clinic_id TEXT NOT NULL, user_id TEXT NOT NULL, available INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL,
    PRIMARY KEY (clinic_id, user_id)
  );
  CREATE TABLE patients (
    id TEXT PRIMARY KEY, clinic_id TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'lead',
    estimated_value_cents INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  );
  CREATE TABLE wa_messages (
    id TEXT PRIMARY KEY, clinic_id TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE wa_contacts (id TEXT PRIMARY KEY, last_message_at TEXT DEFAULT NULL, patient_id TEXT);
  CREATE TABLE ai_usage (id TEXT PRIMARY KEY, model TEXT NOT NULL, provider TEXT NOT NULL, cost_usd_micros BIGINT NOT NULL DEFAULT 0);
`;

const bancos = [];
const dbs = [];
async function abrirSqlite() {
  const db = wrapSqlite(new DatabaseSync(":memory:"));
  await db.script(DDL);
  dbs.push(db);
  return db;
}
async function abrirPg() {
  const b = await criarBancoDeTeste();
  bancos.push(b);
  const db = createPgDb(b.url, { max: 2 });
  dbs.push(db);
  await db.script(DDL);
  return db;
}
after(async () => {
  for (const d of dbs) await d.close().catch(() => {});
  for (const b of bancos) await b.apagar().catch(() => {});
});

/** Registra o mesmo caso para os dois dialetos. */
function caso(nome, fn) {
  test(`${nome} [sqlite]`, async () => fn(await abrirSqlite()));
  test(`${nome} [postgres]`, { skip: PG_SKIP }, async () => fn(await abrirPg()));
}

// --- Puros (sem banco) ---------------------------------------------------------------------

test("monthRangeSp: o mes civil de Sao Paulo vai de 03:00Z do dia 1 ate 03:00Z do mes seguinte", () => {
  assert.deepEqual(monthRangeSp("2026-03"), ["2026-03-01T03:00:00.000Z", "2026-04-01T03:00:00.000Z"]);
  assert.deepEqual(monthRangeSp("2026-12"), ["2026-12-01T03:00:00.000Z", "2027-01-01T03:00:00.000Z"]);
  assert.deepEqual(monthRangeSp("2026-01"), ["2026-01-01T03:00:00.000Z", "2026-02-01T03:00:00.000Z"]);
});

test("addDays: soma e subtrai dias atravessando mes e ano", () => {
  assert.equal(addDays("2026-03-01", -30), "2026-01-30");
  assert.equal(addDays("2026-01-15", -30), "2025-12-16");
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
});

// --- Nos dois bancos ------------------------------------------------------------------------

const UPSERT = "INSERT INTO wa_agent_status (clinic_id, user_id, available, updated_at) VALUES (?, ?, 0, ?) ON CONFLICT (clinic_id, user_id) DO UPDATE SET available = excluded.available, updated_at = excluded.updated_at";

caso("ON CONFLICT DO UPDATE regrava so as colunas listadas e nao duplica", async (db) => {
  await db.run("INSERT INTO wa_agent_status (clinic_id, user_id, available, updated_at) VALUES ('c1', 'u1', 1, 't0')");
  await db.run(UPSERT, ["c1", "u1", "t1"]);
  await db.run(UPSERT, ["c1", "u2", "t2"]);
  const rows = await db.all("SELECT * FROM wa_agent_status ORDER BY user_id");
  assert.deepEqual(rows.map((r) => [r.user_id, Number(r.available), r.updated_at]), [["u1", 0, "t1"], ["u2", 0, "t2"]]);
});

caso("ON CONFLICT DO NOTHING ignora a repeticao sem erro (nem dentro da tx)", async (db) => {
  await db.tx(async (tx) => {
    await tx.run("INSERT INTO wa_agent_status (clinic_id, user_id, available, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT DO NOTHING", ["c1", "u1", "a"]);
    await tx.run("INSERT INTO wa_agent_status (clinic_id, user_id, available, updated_at) VALUES (?, ?, 0, ?) ON CONFLICT DO NOTHING", ["c1", "u1", "b"]);
  });
  const r = await db.all("SELECT * FROM wa_agent_status");
  assert.equal(r.length, 1);
  assert.equal(r[0].updated_at, "a");
});

const GREATEST = "UPDATE patients SET estimated_value_cents = CASE WHEN estimated_value_cents >= ? THEN estimated_value_cents ELSE ? END WHERE id = ?";

caso("MAX escalar vira CASE: fica com o maior valor", async (db) => {
  await db.run("INSERT INTO patients (id, clinic_id, estimated_value_cents, created_at) VALUES ('p1', 'c', 5000, 'x'), ('p2', 'c', 100, 'x')");
  await db.run(GREATEST, [3000, 3000, "p1"]);
  await db.run(GREATEST, [3000, 3000, "p2"]);
  const v = Object.fromEntries((await db.all("SELECT id, estimated_value_cents AS v FROM patients")).map((r) => [r.id, Number(r.v)]));
  assert.deepEqual(v, { p1: 5000, p2: 3000 });
});

caso("novos pacientes do mes de Sao Paulo: faixa de created_at em vez de datetime(-3 hours)", async (db) => {
  const ins = "INSERT INTO patients (id, clinic_id, created_at) VALUES (?, 'c', ?)";
  await db.run(ins, ["fev-fim", "2026-03-01T02:59:59.999Z"]); // 23:59:59 de 28/02 em SP
  await db.run(ins, ["mar-ini", "2026-03-01T03:00:00.000Z"]); // 00:00 de 01/03 em SP
  await db.run(ins, ["mar-fim", "2026-04-01T02:59:59.999Z"]); // 23:59:59 de 31/03 em SP
  await db.run(ins, ["abr-ini", "2026-04-01T03:00:00.000Z"]);
  const conta = async (mes) => {
    const [ini, fim] = monthRangeSp(mes);
    return Number((await db.one("SELECT COUNT(*) AS n FROM patients WHERE clinic_id = ? AND created_at >= ? AND created_at < ?", ["c", ini, fim])).n);
  };
  assert.equal(await conta("2026-02"), 1);
  assert.equal(await conta("2026-03"), 2);
  assert.equal(await conta("2026-04"), 1);
});

caso('alias camelCase entre aspas duplas volta com a caixa certa', async (db) => {
  await db.run("INSERT INTO patients (id, clinic_id, created_at) VALUES ('p', 'c', 'x')");
  const r = await db.one('SELECT COUNT(CASE WHEN id = \'p\' THEN 1 END) AS "nReceber", COALESCE(SUM(estimated_value_cents), 0) AS "receberMes" FROM patients');
  assert.deepEqual(Object.keys(r), ["nReceber", "receberMes"]);
});

caso("ORDER BY ... DESC NULLS LAST deixa quem nunca teve mensagem por ultimo", async (db) => {
  await db.run("INSERT INTO wa_contacts (id, last_message_at, patient_id) VALUES ('a', NULL, 'p'), ('b', '2026-01-02', 'p'), ('c', '2026-01-03', 'p')");
  const r = await db.one("SELECT w.id FROM wa_contacts w WHERE w.patient_id = ? ORDER BY w.last_message_at DESC NULLS LAST LIMIT 1", ["p"]);
  assert.equal(r.id, "c");
  const todos = await db.all("SELECT id FROM wa_contacts ORDER BY last_message_at DESC NULLS LAST");
  assert.deepEqual(todos.map((x) => x.id), ["c", "b", "a"]);
});

caso("GROUP BY com MAX(coluna) devolve uma linha por modelo", async (db) => {
  await db.run("INSERT INTO ai_usage (id, model, provider, cost_usd_micros) VALUES ('1', 'm1', 'anthropic', 5), ('2', 'm1', 'anthropic', 7), ('3', 'm2', 'openai', 1)");
  const r = await db.all("SELECT model, MAX(provider) AS provider, COUNT(*) AS n, SUM(cost_usd_micros) AS u FROM ai_usage GROUP BY model ORDER BY u DESC");
  assert.deepEqual(r.map((x) => [x.model, x.provider, Number(x.n), Number(x.u)]), [["m1", "anthropic", 2, 12], ["m2", "openai", 1, 1]]);
});

// Mesma busca da rota GET /whatsapp/media/:file: LIKE largo no texto do JSON + confirmacao no JS.
async function arquivoDaConversa(db, file) {
  const likeFile = `%"file":${JSON.stringify(file).replace(/[\\%_]/g, "\\$&")}%`;
  const candidatos = await db.all("SELECT m.meta_json FROM wa_messages m WHERE m.clinic_id = ? AND m.meta_json LIKE ? ESCAPE '\\'", ["c", likeFile]);
  return candidatos.some((r) => JSON.parse(r.meta_json)?.media?.file === file);
}

caso("json_extract trocado por LIKE + confirmacao: acha o arquivo certo e nao confunde parecidos", async (db) => {
  const ins = "INSERT INTO wa_messages (id, clinic_id, meta_json) VALUES (?, 'c', ?)";
  await db.run(ins, ["1", JSON.stringify({ media: { kind: "audio", file: "a_b%c.ogg" } })]);
  await db.run(ins, ["2", JSON.stringify({ media: { kind: "image", file: "outro.png" } })]);
  await db.run(ins, ["3", JSON.stringify({ pix: { file: "pix.png" } })]); // "file" fora de media
  assert.equal(await arquivoDaConversa(db, "a_b%c.ogg"), true);
  assert.equal(await arquivoDaConversa(db, "outro.png"), true);
  assert.equal(await arquivoDaConversa(db, "a_bXc.ogg"), false); // _ e % valem como literais
  assert.equal(await arquivoDaConversa(db, "pix.png"), false); // achado pelo LIKE, barrado pela confirmacao
  assert.equal(await arquivoDaConversa(db, "nao-existe.ogg"), false);
});
