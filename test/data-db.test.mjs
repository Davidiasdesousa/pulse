import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { wrapSqlite } from "../server/data/db.mjs";

function novoDb() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  return wrapSqlite(raw);
}

const count = async (db) => (await db.one("SELECT COUNT(*) AS n FROM t")).n;

test("one devolve undefined sem linha", async () => {
  const db = novoDb();
  assert.equal(await db.one("SELECT * FROM t WHERE id = ?", [1]), undefined);
});

test("all devolve array vazio", async () => {
  const db = novoDb();
  assert.deepEqual(await db.all("SELECT * FROM t"), []);
});

test("run devolve changes", async () => {
  const db = novoDb();
  assert.equal((await db.run("INSERT INTO t (v) VALUES (?)", ["a"])).changes, 1);
});

test("tx confirma", async () => {
  const db = novoDb();
  await db.tx(async (tx) => {
    await tx.run("INSERT INTO t (v) VALUES (?)", ["a"]);
    await tx.run("INSERT INTO t (v) VALUES (?)", ["b"]);
  });
  assert.equal(await count(db), 2);
});

test("tx desfaz ao lancar", async () => {
  const db = novoDb();
  await assert.rejects(
    db.tx(async (tx) => {
      await tx.run("INSERT INTO t (v) VALUES (?)", ["a"]);
      throw new Error("x");
    }),
    /^Error: x$/,
  );
  assert.equal(await count(db), 0);
});

test("consulta de fora espera a tx", async () => {
  const db = novoDb();
  let liberar;
  const portao = new Promise((r) => { liberar = r; });
  const txP = db.tx(async (tx) => {
    await tx.run("INSERT INTO t (v) VALUES (?)", ["dentro"]);
    await portao;
    throw new Error("falha");
  });
  const foraP = db.run("INSERT INTO t (v) VALUES (?)", ["fora"]);
  await new Promise((r) => setTimeout(r, 50));
  liberar();
  await assert.rejects(txP, /falha/);
  await foraP;
  const rows = await db.all("SELECT v FROM t ORDER BY id");
  assert.deepEqual(rows.map((r) => r.v), ["fora"]);
});

test("tx aninhada lanca", async () => {
  const db = novoDb();
  await assert.rejects(db.tx((tx) => tx.tx(async () => {})), /aninhada/);
  assert.equal(await count(db), 0);
});

test("repasse legado funciona", () => {
  const db = novoDb();
  assert.equal(db.prepare("SELECT 1 AS x").get().x, 1);
});
