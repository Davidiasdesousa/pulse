// M6-T1: migracao de contas (expand + contract) com backfill de uma conta por dono atual.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPgDb } from "../server/data/pg.mjs";
import { MIGRATIONS_DIR, migrate } from "../server/migrate.mjs";
import { criarBancoDeTeste, PG_SKIP } from "./helpers/pg.mjs";

const opts = PG_SKIP ? { skip: PG_SKIP } : {};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-contas-mig-"));
const limpeza = [];
after(async () => {
  for (const f of limpeza.reverse()) await f().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});

const EXPAND = "20261206T2000_contas_expand";
const CONTRACT = "20261206T2001_contas_contract";
const todas = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
const antesDasContas = todas.filter((f) => f < `${EXPAND}.sql`);

async function bancoAntesDasContas() {
  const b = await criarBancoDeTeste();
  const db = createPgDb(b.url, { max: 3 });
  limpeza.push(b.apagar, () => db.close());
  const dir = fs.mkdtempSync(path.join(tmp, "m-"));
  for (const f of antesDasContas) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
  await migrate(db, dir);
  return { db, dir };
}

const ts = (min) => new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString();

async function cenario(db) {
  for (const [id, min] of [["u1", 1], ["u2", 2], ["u3", 3]]) {
    await db.run("INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, 'x', ?)", [id, id, `${id}@t.com`, ts(min)]);
  }
  for (const [id, min] of [["c1", 10], ["c2", 11], ["c3", 12], ["c4", 13], ["c5", 14]]) {
    await db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES (?, ?, ?, 'geral', ?, ?)", [id, id, `Clinica ${id}`, ts(min), ts(min)]);
  }
  const membro = (u, c, role, min) =>
    db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, ?, ?)", [u, c, role, ts(min)]);
  await membro("u1", "c1", "owner", 20); // dono mais antigo de c1
  await membro("u2", "c1", "owner", 25); // segundo dono de c1: nao vira dono da conta
  await membro("u1", "c2", "owner", 21); // u1 tem duas clinicas: mesma conta
  await membro("u2", "c3", "owner", 22);
  await membro("u3", "c4", "admin", 23); // c4 sem owner; c5 sem membro nenhum
}

test("backfill: uma conta por dono atual, clinicas do mesmo dono juntas, sem dono numa conta so", opts, async () => {
  const { db, dir } = await bancoAntesDasContas();
  await cenario(db);
  for (const f of todas) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
  const r = await migrate(db, dir);
  assert.deepEqual(r.applied, todas.filter((f) => !antesDasContas.includes(f)).map((f) => f.replace(/\.sql$/, "")));

  const conta = async (c) => (await db.one("SELECT account_id FROM clinics WHERE id = ?", [c])).account_id;
  const [a1, a2, a3, a4, a5] = await Promise.all(["c1", "c2", "c3", "c4", "c5"].map(conta));
  assert.ok(a1 && a3 && a4);
  assert.equal(a1, a2, "c1 e c2 sao do u1: mesma conta");
  assert.notEqual(a1, a3);
  assert.equal(a4, a5, "clinicas sem dono dividem uma conta");
  assert.notEqual(a4, a1);

  const contas = await db.all("SELECT * FROM accounts ORDER BY created_at, id");
  assert.equal(contas.length, 3);
  const porId = Object.fromEntries(contas.map((c) => [c.id, c]));
  assert.equal(porId[a1].owner_user_id, "u1");
  assert.equal(porId[a3].owner_user_id, "u2");
  assert.equal(porId[a4].owner_user_id, null);
  for (const c of contas) {
    assert.equal(c.status, "active");
    assert.equal(c.plan_id, null);
    assert.equal(c.trial_ends_at, null);
  }
  assert.equal(porId[a1].name, "Clinica c1", "nome da conta = clinica mais antiga do dono");

  // Usuarios que ja existiam contam como verificados.
  const u = await db.one("SELECT email_verified_at, created_at FROM users WHERE id = 'u1'");
  assert.equal(u.email_verified_at, u.created_at);

  // Contract: NOT NULL + FK.
  await assert.rejects(
    db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES ('x', 'x', 'x', 'g', ?, ?)", [ts(1), ts(1)]),
    /null value in column "account_id"/,
  );
  await assert.rejects(
    db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at, account_id) VALUES ('x', 'x', 'x', 'g', ?, ?, 'acc_nao_existe')", [ts(1), ts(1)]),
    /foreign key/,
  );
  assert.equal(await db.one("SELECT 1 AS x FROM pg_proc WHERE proname = 'pulso_backfill_accounts'"), undefined, "funcao auxiliar removida");
});

test("migracao idempotente: rodar expand e contract de novo nao muda nada", opts, async () => {
  const { db, dir } = await bancoAntesDasContas();
  await cenario(db);
  for (const f of todas) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
  await migrate(db, dir);
  const antes = {
    contas: await db.all("SELECT * FROM accounts ORDER BY id"),
    clinicas: await db.all("SELECT id, account_id FROM clinics ORDER BY id"),
    users: await db.all("SELECT id, email_verified_at FROM users ORDER BY id"),
  };
  for (const f of [EXPAND, CONTRACT]) {
    await db.tx((tx) => tx.script(fs.readFileSync(path.join(MIGRATIONS_DIR, `${f}.sql`), "utf8")));
    await db.tx((tx) => tx.script(fs.readFileSync(path.join(MIGRATIONS_DIR, `${f}.sql`), "utf8")));
  }
  assert.deepEqual(await db.all("SELECT * FROM accounts ORDER BY id"), antes.contas);
  assert.deepEqual(await db.all("SELECT id, account_id FROM clinics ORDER BY id"), antes.clinicas);
  assert.deepEqual(await db.all("SELECT id, email_verified_at FROM users ORDER BY id"), antes.users);
  assert.equal((await migrate(db, dir)).applied.length, 0);
});

test("contract pega clinica criada sem conta depois da expand (API antiga)", opts, async () => {
  const { db, dir } = await bancoAntesDasContas();
  fs.copyFileSync(path.join(MIGRATIONS_DIR, `${EXPAND}.sql`), path.join(dir, `${EXPAND}.sql`));
  for (const f of todas.filter((f) => f > `${EXPAND}.sql` && f < `${CONTRACT}.sql`)) {
    fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
  }
  await migrate(db, dir);
  await db.run("INSERT INTO users (id, name, email, password_hash, created_at) VALUES ('u9', 'u9', 'u9@t.com', 'x', ?)", [ts(1)]);
  await db.run("INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES ('tardia', 'tardia', 'Tardia', 'g', ?, ?)", [ts(5), ts(5)]);
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES ('u9', 'tardia', 'owner', ?)", [ts(6)]);
  for (const f of todas) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
  await migrate(db, dir);
  const c = await db.one("SELECT a.owner_user_id FROM clinics c JOIN accounts a ON a.id = c.account_id WHERE c.id = 'tardia'");
  assert.equal(c.owner_user_id, "u9");
});
