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

test("repasse legado removido", () => {
  const db = novoDb();
  assert.equal(db.prepare, undefined);
  assert.equal(db.exec, undefined);
  assert.ok(db.raw);
});

const comTimeout = async (p, ms = 2000) => {
  let timer;
  try {
    return await Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout (deadlock)")), ms); })]);
  } finally {
    clearTimeout(timer);
  }
};
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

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

test("Promise.all fail-fast: nada vaza depois que a tx de topo desfaz", async () => {
  const db = novoDb();
  let filhoB;
  await comTimeout(assert.rejects(db.tx(async (tx) => {
    await Promise.all([
      tx.tx(async () => { throw new Error("a"); }),
      (filhoB = tx.tx(async (sp) => {
        await ins(sp, "b1");
        await espera(20);
        await ins(sp, "b2");
        await db.run("INSERT INTO t (v) VALUES (?)", ["b-db"]);
      })),
    ]);
  }), /^Error: a$/));
  await filhoB.catch(() => {});
  await espera(40);
  assert.deepEqual(await vals(db), []);
  assert.notEqual(db.raw.isTransaction, true);
  await db.tx(async (tx) => { await ins(tx, "ok"); });
  assert.deepEqual(await vals(db), ["ok"]);
});

test("pai encerra com filho em andamento: filho cancelado, db externo cai no caminho normal", async () => {
  const db = novoDb();
  let filho;
  await assert.rejects(comTimeout(db.tx(async (tx) => {
    filho = tx.tx(async (sp) => {
      await ins(sp, "c1");
      await espera(30);
      await assert.rejects(ins(sp, "c2"), /encerrada/);
      await db.run("INSERT INTO t (v) VALUES (?)", ["c-db"]); // sem tx viva: trava normal, autocommit
    });
    filho.catch(() => {});
    await espera(5);
    throw new Error("p");
  })), /^Error: p$/);
  await assert.rejects(filho, /encerrada/);
  assert.deepEqual(await vals(db), ["c-db"]);
  assert.notEqual(db.raw.isTransaction, true);
});

test("neto aberto depois do fim da tx de topo rejeita sem emitir SQL", async () => {
  const db = novoDb();
  let soltar;
  const portao = new Promise((r) => { soltar = r; });
  let chamou = false;
  let filho;
  await db.tx(async (tx) => {
    filho = tx.tx(async (sp) => {
      await portao;
      await assert.rejects(sp.tx(async () => { chamou = true; }), /encerrada/);
    });
    filho.catch(() => {});
    await espera(5);
  });
  soltar();
  await assert.rejects(filho, /encerrada/);
  assert.equal(chamou, false);
  assert.notEqual(db.raw.isTransaction, true);
  await db.tx(async (tx) => { await ins(tx, "ok"); });
  assert.equal(await count(db), 1);
});

test("escrita do pai durante filho aberto espera e nao e desfeita pelo rollback do filho", async () => {
  const db = novoDb();
  await comTimeout(db.tx(async (tx) => {
    await Promise.all([
      tx.tx(async (sp) => { await ins(sp, "filho"); await espera(20); throw new Error("f"); }).catch(() => {}),
      (async () => { await espera(5); await ins(tx, "parent-concurrent"); })(),
    ]);
  }));
  assert.deepEqual(await vals(db), ["parent-concurrent"]);
});

test("db externo cujo contexto e o pai tambem espera o filho aberto", async () => {
  const db = novoDb();
  await comTimeout(db.tx(async (tx) => {
    await Promise.all([
      tx.tx(async (sp) => { await ins(sp, "filho"); await espera(20); throw new Error("f"); }).catch(() => {}),
      (async () => { await espera(5); await db.run("INSERT INTO t (v) VALUES (?)", ["pai-db"]); })(),
    ]);
  }));
  assert.deepEqual(await vals(db), ["pai-db"]);
});

test("handle do ancestral usado de dentro do filho roda dentro do filho (sem deadlock)", async () => {
  const db = novoDb();
  await comTimeout(db.tx(async (tx) => {
    await ins(tx, "pai");
    await assert.rejects(tx.tx(async () => {
      await ins(tx, "via-ancestral"); // contexto e o filho: roda direto, e e desfeito com ele
      throw new Error("f");
    }), /^Error: f$/);
  }));
  assert.deepEqual(await vals(db), ["pai"]);
});

test("continuacao vazada de savepoint encerrado usa o db externo sem deadlock", async () => {
  const db = novoDb();
  await comTimeout(db.tx(async (tx) => {
    let p;
    await tx.tx(async () => { p = espera(5).then(() => db.run("INSERT INTO t (v) VALUES (?)", ["late"])); });
    await p;
  }));
  assert.deepEqual(await vals(db), ["late"]);
});

test("irmao na fila quando o pai termina nao abre savepoint", async () => {
  const db = novoDb();
  let rodou = false;
  let irmaoB;
  await assert.rejects(comTimeout(db.tx(async (tx) => {
    tx.tx(async () => { await espera(20); }).catch(() => {});
    irmaoB = tx.tx(async (sp) => { rodou = true; await ins(sp, "b"); });
    irmaoB.catch(() => {});
    await espera(5);
    throw new Error("p");
  })), /^Error: p$/);
  await assert.rejects(irmaoB, /encerrada/);
  assert.equal(rodou, false);
  assert.notEqual(db.raw.isTransaction, true);
  assert.equal(await count(db), 0);
});

test("handle de savepoint ativo chamado do contexto do pai aninha sob esse savepoint", async () => {
  const db = novoDb();
  let hA;
  let pronto;
  const aPronto = new Promise((r) => { pronto = r; });
  let soltar;
  const portao = new Promise((r) => { soltar = r; });
  await comTimeout(db.tx(async (tx) => {
    const pA = tx.tx(async (a) => { hA = a; pronto(); await portao; await ins(a, "a"); });
    await aPronto;
    await hA.tx(async (i) => { await ins(i, "i"); }); // store = pai; deve aninhar sob A, nao esperar a fila do pai
    soltar();
    await pA;
  }));
  assert.deepEqual(await vals(db), ["i", "a"]);
});

test("operacao sem await no fim do callback escreve e nao gera rejeicao solta", async () => {
  const db = novoDb();
  const soltas = [];
  const h = (e) => soltas.push(e);
  process.on("unhandledRejection", h);
  try {
    await db.tx(async (tx) => { tx.run("INSERT INTO t (v) VALUES (?)", ["ff"]); });
    await db.tx(async () => { db.run("INSERT INTO t (v) VALUES (?)", ["ff-db"]); });
    await db.tx(async (tx) => {
      await tx.tx(async (sp) => { sp.run("INSERT INTO t (v) VALUES (?)", ["ff-sp"]); });
    });
    await espera(30);
  } finally {
    process.off("unhandledRejection", h);
  }
  assert.deepEqual(soltas, []);
  assert.deepEqual(await vals(db), ["ff", "ff-db", "ff-sp"]);
});

test("filho nunca aguardado e desfeito quando o pai confirma", async () => {
  const db = novoDb();
  let filho;
  await comTimeout(db.tx(async (tx) => {
    await ins(tx, "pai");
    filho = tx.tx(async (sp) => {
      await ins(sp, "c1");
      await espera(30);
      await ins(sp, "c2");
    });
    filho.catch(() => {});
    await espera(5);
  }));
  await assert.rejects(filho, /encerrada/);
  assert.deepEqual(await vals(db), ["pai"]);
  assert.notEqual(db.raw.isTransaction, true);
});

test("neto nunca aguardado: pai de savepoint confirma, neto e filho cancelado somem", async () => {
  const db = novoDb();
  let neto;
  await comTimeout(db.tx(async (tx) => {
    await ins(tx, "topo");
    await tx.tx(async (f) => {
      await ins(f, "f");
      neto = f.tx(async (n) => { await ins(n, "n1"); await espera(30); await ins(n, "n2"); });
      neto.catch(() => {});
      await espera(5);
    });
  }));
  await assert.rejects(neto, /encerrada/);
  assert.deepEqual(await vals(db), ["topo", "f"]);
});

test("filho que lanca depois do pai encerrar rejeita encerrada com a causa original", async () => {
  const db = novoDb();
  let filho;
  await db.tx(async (tx) => {
    filho = tx.tx(async () => { await espera(20); throw new Error("orig"); });
    filho.catch(() => {});
    await espera(5);
  });
  const err = await filho.catch((e) => e);
  assert.match(err.message, /encerrada/);
  assert.match(err.cause.message, /orig/);
});

test("deadlock documentado: promessa com op do pai emitida depois que o filho abriu", async () => {
  const db = novoDb();
  await assert.rejects(comTimeout(db.tx(async (tx) => {
    const p = espera(5).then(() => tx.one("SELECT 1 AS x"));
    await tx.tx(async () => { await p; });
  }), 300), /timeout/);
});
