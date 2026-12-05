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

test("repasse legado funciona", () => {
  const db = novoDb();
  assert.equal(db.prepare("SELECT 1 AS x").get().x, 1);
});

const comTimeout = (p, ms = 2000) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout (deadlock)")), ms))]);

test("db externo dentro da tx entra na tx (sem deadlock)", async () => {
  const db = novoDb();
  await comTimeout(assert.rejects(
    db.tx(async () => {
      await db.run("INSERT INTO t (v) VALUES (?)", ["a"]);
      throw new Error("x");
    }),
    /^Error: x$/,
  ));
  assert.equal(await count(db), 0);
});

test("helper que recebe db funciona dentro da tx", async () => {
  const db = novoDb();
  const helper = async (d) => d.one("SELECT COUNT(*) AS n FROM t");
  const n = await comTimeout(db.tx(async (tx) => {
    await tx.run("INSERT INTO t (v) VALUES (?)", ["a"]);
    return (await helper(db)).n;
  }));
  assert.equal(n, 1);
});

const ins = (h, v) => h.run("INSERT INTO t (v) VALUES (?)", [v]);
const vals = async (db) => (await db.all("SELECT v FROM t ORDER BY id")).map((r) => r.v);

test("savepoint que resolve: pai e filho confirmam juntos", async () => {
  const db = novoDb();
  const r = await comTimeout(db.tx(async (tx) => {
    await ins(tx, "pai");
    return tx.tx(async (sp) => { await ins(sp, "filho"); return 7; });
  }));
  assert.equal(r, 7);
  assert.deepEqual(await vals(db), ["pai", "filho"]);
});

test("filho lanca e pai captura: so o filho some", async () => {
  const db = novoDb();
  await comTimeout(db.tx(async (tx) => {
    await ins(tx, "pai");
    await assert.rejects(tx.tx(async (sp) => { await ins(sp, "filho"); throw new Error("f"); }), /^Error: f$/);
    await ins(tx, "pai2");
  }));
  assert.deepEqual(await vals(db), ["pai", "pai2"]);
});

test("filho resolve e depois o pai lanca: tudo desfeito", async () => {
  const db = novoDb();
  await assert.rejects(comTimeout(db.tx(async (tx) => {
    await ins(tx, "pai");
    await tx.tx(async (sp) => { await ins(sp, "filho"); });
    throw new Error("p");
  })), /^Error: p$/);
  assert.equal(await count(db), 0);
});

test("db.tx externo dentro de tx vira savepoint (ALS)", async () => {
  const db = novoDb();
  await comTimeout(db.tx(async (tx) => {
    await ins(tx, "pai");
    await db.tx(async () => { await ins(db, "ok"); });
    await assert.rejects(db.tx(async () => { await ins(db, "ruim"); throw new Error("f"); }), /^Error: f$/);
  }));
  assert.deepEqual(await vals(db), ["pai", "ok"]);
  await assert.rejects(comTimeout(db.tx(async () => {
    await db.tx(async () => { await ins(db, "x"); });
    throw new Error("p");
  })), /^Error: p$/);
  assert.deepEqual(await vals(db), ["pai", "ok"]);
});

test("tres niveis: falha no do meio desfaz meio e interno, preserva o topo", async () => {
  const db = novoDb();
  await comTimeout(db.tx(async (tx) => {
    await ins(tx, "topo");
    await assert.rejects(tx.tx(async (m) => {
      await ins(m, "meio");
      await m.tx(async (i) => { await ins(i, "interno"); });
      throw new Error("m");
    }), /^Error: m$/);
  }));
  assert.deepEqual(await vals(db), ["topo"]);
});

test("irmaos concorrentes: um lanca, outro resolve, sem deadlock", async () => {
  const db = novoDb();
  await comTimeout(db.tx(async (tx) => {
    const [a, b] = await Promise.allSettled([
      tx.tx(async (sp) => { await ins(sp, "a"); await new Promise((r) => setTimeout(r, 10)); throw new Error("a"); }),
      tx.tx(async (sp) => { await ins(sp, "b"); return "b"; }),
    ]);
    assert.equal(a.status, "rejected");
    assert.equal(b.value, "b");
  }));
  assert.deepEqual(await vals(db), ["b"]);
});

test("handle do ancestral chamado de dentro de filho ativo nao trava", async () => {
  const db = novoDb();
  await comTimeout(db.tx(async (tx) => {
    await tx.tx(async (sp) => {
      await ins(sp, "f");
      await tx.tx(async (neto) => { await ins(neto, "n"); });
    });
  }));
  assert.deepEqual(await vals(db), ["f", "n"]);
});

test("handle do savepoint encerrado rejeita; o do pai segue valido", async () => {
  const db = novoDb();
  await db.tx(async (tx) => {
    let h;
    await tx.tx(async (sp) => { h = sp; });
    await assert.rejects(ins(h, "x"), /encerrada/);
    await assert.rejects(h.tx(async () => {}), /encerrada/);
    await ins(tx, "pai");
  });
  assert.deepEqual(await vals(db), ["pai"]);
});

test("handlePai.tx depois do fim da tx de topo rejeita", async () => {
  const db = novoDb();
  let h;
  await db.tx(async (tx) => { h = tx; });
  let chamou = false;
  await assert.rejects(h.tx(async () => { chamou = true; }), /encerrada/);
  assert.equal(chamou, false);
});

test("handle da tx encerrada lanca", async () => {
  const db = novoDb();
  let h;
  await db.tx(async (tx) => { h = tx; });
  await assert.rejects(h.run("INSERT INTO t (v) VALUES (?)", ["x"]), /ja encerrada/);
  await assert.rejects(h.one("SELECT 1"), /ja encerrada/);
  assert.equal(await count(db), 0);
});

test("tx terminada nao e reaproveitada pela continuacao (db externo)", async () => {
  const db = novoDb();
  let liberar;
  const portao = new Promise((r) => { liberar = r; });
  let tardio;
  await db.tx(async () => {
    tardio = portao.then(() => db.run("INSERT INTO t (v) VALUES (?)", ["late-db"]));
  });
  let abriu;
  const aberta = new Promise((r) => { abriu = r; });
  let soltar;
  const segura = new Promise((r) => { soltar = r; });
  const tx2 = db.tx(async (tx) => {
    await tx.run("INSERT INTO t (v) VALUES (?)", ["dentro2"]);
    abriu();
    await segura;
    throw new Error("falha2");
  });
  await aberta;
  liberar(); // a chamada tardia sai enquanto a 2a tx esta aberta
  await new Promise((r) => setTimeout(r, 20));
  soltar();
  await assert.rejects(tx2, /falha2/);
  await comTimeout(tardio);
  const rows = await db.all("SELECT v FROM t ORDER BY id");
  assert.deepEqual(rows.map((r) => r.v), ["late-db"]);
});

test("handle vazado solto durante outra tx que desfaz nao escreve nela", async () => {
  const db = novoDb();
  let liberar;
  const portao = new Promise((r) => { liberar = r; });
  let vazado;
  await db.tx(async (tx) => {
    vazado = portao.then(() => tx.run("INSERT INTO t (v) VALUES (?)", ["vazado"]));
    vazado.catch(() => {});
  });
  let abriu;
  const aberta = new Promise((r) => { abriu = r; });
  let soltar;
  const segura = new Promise((r) => { soltar = r; });
  const tx2 = db.tx(async (tx) => {
    await tx.run("INSERT INTO t (v) VALUES (?)", ["dentro2"]);
    abriu();
    await segura;
    throw new Error("falha2");
  });
  await aberta;
  liberar();
  await assert.rejects(vazado, /ja encerrada/);
  soltar();
  await assert.rejects(tx2, /falha2/);
  assert.equal(await count(db), 0);
});
