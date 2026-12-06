// Casos de semantica da interface Db (spec §4.1) compartilhados pelos dois adaptadores.
// Cada adaptador chama `registrarCasosDb` com:
// - nome: prefixo do teste ("sqlite" | "postgres");
// - novoDb(): Db novo e isolado, com a tabela `t (id inteiro autoincremento, v TEXT)` vazia;
// - semTxAberta(db): confere que nenhuma transacao ficou aberta no banco;
// - skip: false ou o motivo (string) para pular todos os casos.
import test from "node:test";
import assert from "node:assert/strict";

export const espera = (ms) => new Promise((r) => setTimeout(r, ms));
// Guarda contra deadlock (um deadlock nunca termina): folga grande porque a suite inteira roda
// em paralelo contra o mesmo Postgres e um caso lento sob carga nao e deadlock.
export const comTimeout = async (p, ms = 10_000) => {
  let timer;
  try {
    return await Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout (deadlock)")), ms); })]);
  } finally {
    clearTimeout(timer);
  }
};
/** Sinal manual: `s.ok()` resolve `s.p`. Sincroniza os casos sem depender de tempo. */
export const sinal = () => {
  let ok;
  const p = new Promise((r) => { ok = r; });
  return { p, ok: () => ok() };
};
export const count = async (db) => (await db.one("SELECT COUNT(*) AS n FROM t")).n;
export const ins = (h, v) => h.run("INSERT INTO t (v) VALUES (?)", [v]);
export const vals = async (db) => (await db.all("SELECT v FROM t ORDER BY id")).map((r) => r.v);

/**
 * @param {{nome: string, novoDb: () => Promise<any>, semTxAberta: (db: any) => Promise<void>, skip?: false|string}} a
 */
export function registrarCasosDb({ nome, novoDb, semTxAberta, skip = false }) {
  const caso = (titulo, fn) => test(`[${nome}] ${titulo}`, { skip }, fn);

  caso("one devolve undefined sem linha", async () => {
    const db = await novoDb();
    assert.equal(await db.one("SELECT * FROM t WHERE id = ?", [1]), undefined);
  });

  caso("all devolve array vazio", async () => {
    const db = await novoDb();
    assert.deepEqual(await db.all("SELECT * FROM t"), []);
  });

  caso("run devolve changes", async () => {
    const db = await novoDb();
    assert.equal((await db.run("INSERT INTO t (v) VALUES (?)", ["a"])).changes, 1);
    await ins(db, "b");
    assert.equal((await db.run("UPDATE t SET v = ? WHERE v IN (?, ?)", ["z", "a", "b"])).changes, 2);
  });

  caso("script roda varios comandos", async () => {
    const db = await novoDb();
    await db.script("INSERT INTO t (v) VALUES ('s1'); INSERT INTO t (v) VALUES ('s2');");
    assert.deepEqual(await vals(db), ["s1", "s2"]);
  });

  caso("COUNT vem como number", async () => {
    const db = await novoDb();
    await ins(db, "a");
    await ins(db, "b");
    const r = await db.one("SELECT COUNT(*) AS n, SUM(id) AS s, CAST(2.5 AS NUMERIC) AS d FROM t");
    assert.equal(typeof r.n, "number");
    assert.equal(r.n, 2);
    assert.equal(typeof r.s, "number");
    assert.equal(r.s, 3);
    assert.equal(r.d, 2.5);
  });

  caso("? dentro de string nao e parametro", async () => {
    const db = await novoDb();
    await db.run("INSERT INTO t (v) VALUES ('it''s ?')");
    await ins(db, "x?");
    assert.deepEqual((await db.all("SELECT v FROM t WHERE v = '?' OR v = ? OR v = 'it''s ?' ORDER BY id", ["x?"])).map((r) => r.v), ["it's ?", "x?"]);
  });

  caso("tx confirma", async () => {
    const db = await novoDb();
    await db.tx(async (tx) => {
      await tx.run("INSERT INTO t (v) VALUES (?)", ["a"]);
      await tx.run("INSERT INTO t (v) VALUES (?)", ["b"]);
    });
    assert.equal(await count(db), 2);
    await semTxAberta(db);
  });

  caso("tx desfaz ao lancar", async () => {
    const db = await novoDb();
    await assert.rejects(
      db.tx(async (tx) => {
        await tx.run("INSERT INTO t (v) VALUES (?)", ["a"]);
        throw new Error("x");
      }),
      /^Error: x$/,
    );
    assert.equal(await count(db), 0);
    await semTxAberta(db);
  });

  caso("db externo dentro da tx entra na tx (sem deadlock)", async () => {
    const db = await novoDb();
    await comTimeout(assert.rejects(
      db.tx(async () => {
        await db.run("INSERT INTO t (v) VALUES (?)", ["a"]);
        throw new Error("x");
      }),
      /^Error: x$/,
    ));
    assert.equal(await count(db), 0);
  });

  caso("helper que recebe db funciona dentro da tx", async () => {
    const db = await novoDb();
    const helper = async (d) => d.one("SELECT COUNT(*) AS n FROM t");
    const n = await comTimeout(db.tx(async (tx) => {
      await tx.run("INSERT INTO t (v) VALUES (?)", ["a"]);
      return (await helper(db)).n;
    }));
    assert.equal(n, 1);
  });

  caso("savepoint que resolve: pai e filho confirmam juntos", async () => {
    const db = await novoDb();
    const r = await comTimeout(db.tx(async (tx) => {
      await ins(tx, "pai");
      return tx.tx(async (sp) => { await ins(sp, "filho"); return 7; });
    }));
    assert.equal(r, 7);
    assert.deepEqual(await vals(db), ["pai", "filho"]);
  });

  caso("filho lanca e pai captura: so o filho some", async () => {
    const db = await novoDb();
    await comTimeout(db.tx(async (tx) => {
      await ins(tx, "pai");
      await assert.rejects(tx.tx(async (sp) => { await ins(sp, "filho"); throw new Error("f"); }), /^Error: f$/);
      await ins(tx, "pai2");
    }));
    assert.deepEqual(await vals(db), ["pai", "pai2"]);
  });

  caso("filho resolve e depois o pai lanca: tudo desfeito", async () => {
    const db = await novoDb();
    await assert.rejects(comTimeout(db.tx(async (tx) => {
      await ins(tx, "pai");
      await tx.tx(async (sp) => { await ins(sp, "filho"); });
      throw new Error("p");
    })), /^Error: p$/);
    assert.equal(await count(db), 0);
  });

  caso("db.tx externo dentro de tx vira savepoint (ALS)", async () => {
    const db = await novoDb();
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

  caso("tres niveis: falha no do meio desfaz meio e interno, preserva o topo", async () => {
    const db = await novoDb();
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

  caso("irmaos concorrentes: um lanca, outro resolve, sem deadlock", async () => {
    const db = await novoDb();
    await comTimeout(db.tx(async (tx) => {
      const [a, b] = await Promise.allSettled([
        tx.tx(async (sp) => { await ins(sp, "a"); await espera(10); throw new Error("a"); }),
        tx.tx(async (sp) => { await ins(sp, "b"); return "b"; }),
      ]);
      assert.equal(a.status, "rejected");
      assert.equal(b.value, "b");
    }));
    assert.deepEqual(await vals(db), ["b"]);
  });

  caso("handle do ancestral chamado de dentro de filho ativo nao trava", async () => {
    const db = await novoDb();
    await comTimeout(db.tx(async (tx) => {
      await tx.tx(async (sp) => {
        await ins(sp, "f");
        await tx.tx(async (neto) => { await ins(neto, "n"); });
      });
    }));
    assert.deepEqual(await vals(db), ["f", "n"]);
  });

  caso("handle do savepoint encerrado rejeita; o do pai segue valido", async () => {
    const db = await novoDb();
    await db.tx(async (tx) => {
      let h;
      await tx.tx(async (sp) => { h = sp; });
      await assert.rejects(ins(h, "x"), /encerrada/);
      await assert.rejects(h.tx(async () => {}), /encerrada/);
      await ins(tx, "pai");
    });
    assert.deepEqual(await vals(db), ["pai"]);
  });

  caso("handlePai.tx depois do fim da tx de topo rejeita", async () => {
    const db = await novoDb();
    let h;
    await db.tx(async (tx) => { h = tx; });
    let chamou = false;
    await assert.rejects(h.tx(async () => { chamou = true; }), /encerrada/);
    assert.equal(chamou, false);
  });

  caso("handle da tx encerrada lanca", async () => {
    const db = await novoDb();
    let h;
    await db.tx(async (tx) => { h = tx; });
    await assert.rejects(h.run("INSERT INTO t (v) VALUES (?)", ["x"]), /ja encerrada/);
    await assert.rejects(h.one("SELECT 1"), /ja encerrada/);
    assert.equal(await count(db), 0);
  });

  caso("tx terminada nao e reaproveitada pela continuacao (db externo)", async () => {
    const db = await novoDb();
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
    await espera(20);
    soltar();
    await assert.rejects(tx2, /falha2/);
    await comTimeout(tardio);
    assert.deepEqual(await vals(db), ["late-db"]);
  });

  caso("handle vazado solto durante outra tx que desfaz nao escreve nela", async () => {
    const db = await novoDb();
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

  caso("Promise.all fail-fast: nada vaza depois que a tx de topo desfaz", async () => {
    const db = await novoDb();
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
    await semTxAberta(db);
    await db.tx(async (tx) => { await ins(tx, "ok"); });
    assert.deepEqual(await vals(db), ["ok"]);
  });

  caso("pai encerra com filho em andamento: filho cancelado, db externo cai no caminho normal", async () => {
    const db = await novoDb();
    let filho;
    const iniciou = sinal();
    const portao = sinal();
    await assert.rejects(comTimeout(db.tx(async (tx) => {
      filho = tx.tx(async (sp) => {
        await ins(sp, "c1");
        iniciou.ok();
        await portao.p; // solto so depois que a tx de topo terminou
        await assert.rejects(ins(sp, "c2"), /encerrada/);
        await db.run("INSERT INTO t (v) VALUES (?)", ["c-db"]); // sem tx viva: caminho normal, autocommit
      });
      filho.catch(() => {});
      await iniciou.p;
      throw new Error("p");
    })), /^Error: p$/);
    portao.ok();
    await assert.rejects(filho, /encerrada/);
    assert.deepEqual(await vals(db), ["c-db"]);
    await semTxAberta(db);
  });

  caso("neto aberto depois do fim da tx de topo rejeita sem emitir SQL", async () => {
    const db = await novoDb();
    const iniciou = sinal();
    const portao = sinal();
    let chamou = false;
    let filho;
    await db.tx(async (tx) => {
      filho = tx.tx(async (sp) => {
        iniciou.ok();
        await portao.p;
        await assert.rejects(sp.tx(async () => { chamou = true; }), /encerrada/);
      });
      filho.catch(() => {});
      await iniciou.p;
    });
    portao.ok();
    await assert.rejects(filho, /encerrada/);
    assert.equal(chamou, false);
    await semTxAberta(db);
    await db.tx(async (tx) => { await ins(tx, "ok"); });
    assert.equal(await count(db), 1);
  });

  caso("escrita do pai durante filho aberto espera e nao e desfeita pelo rollback do filho", async () => {
    const db = await novoDb();
    const iniciou = sinal();
    const portao = sinal();
    await comTimeout(db.tx(async (tx) => {
      await Promise.all([
        tx.tx(async (sp) => { await ins(sp, "filho"); iniciou.ok(); await portao.p; throw new Error("f"); }).catch(() => {}),
        (async () => {
          await iniciou.p; // filho aberto e com escrita
          const op = (async () => { await ins(tx, "parent-concurrent"); })(); // espera o filho na fila do pai
          portao.ok();
          await op;
        })(),
      ]);
    }));
    assert.deepEqual(await vals(db), ["parent-concurrent"]);
  });

  caso("db externo cujo contexto e o pai tambem espera o filho aberto", async () => {
    const db = await novoDb();
    const iniciou = sinal();
    const portao = sinal();
    await comTimeout(db.tx(async (tx) => {
      await Promise.all([
        tx.tx(async (sp) => { await ins(sp, "filho"); iniciou.ok(); await portao.p; throw new Error("f"); }).catch(() => {}),
        (async () => {
          await iniciou.p; // filho aberto e com escrita
          const op = (async () => { await db.run("INSERT INTO t (v) VALUES (?)", ["pai-db"]); })(); // espera o filho na fila do pai
          portao.ok();
          await op;
        })(),
      ]);
    }));
    assert.deepEqual(await vals(db), ["pai-db"]);
  });

  caso("handle do ancestral usado de dentro do filho roda dentro do filho (sem deadlock)", async () => {
    const db = await novoDb();
    await comTimeout(db.tx(async (tx) => {
      await ins(tx, "pai");
      await assert.rejects(tx.tx(async () => {
        await ins(tx, "via-ancestral"); // contexto e o filho: roda direto, e e desfeito com ele
        throw new Error("f");
      }), /^Error: f$/);
    }));
    assert.deepEqual(await vals(db), ["pai"]);
  });

  caso("continuacao vazada de savepoint encerrado usa o db externo sem deadlock", async () => {
    const db = await novoDb();
    await comTimeout(db.tx(async (tx) => {
      let p;
      await tx.tx(async () => { p = espera(5).then(() => db.run("INSERT INTO t (v) VALUES (?)", ["late"])); });
      await p;
    }));
    assert.deepEqual(await vals(db), ["late"]);
  });

  caso("irmao na fila quando o pai termina nao abre savepoint", async () => {
    const db = await novoDb();
    let rodou = false;
    let irmaoB;
    const iniciouA = sinal();
    const portaoA = sinal();
    await assert.rejects(comTimeout(db.tx(async (tx) => {
      tx.tx(async () => { iniciouA.ok(); await portaoA.p; }).catch(() => {});
      irmaoB = tx.tx(async (sp) => { rodou = true; await ins(sp, "b"); });
      irmaoB.catch(() => {});
      await iniciouA.p; // A aberto, B na fila
      throw new Error("p");
    })), /^Error: p$/);
    portaoA.ok();
    await assert.rejects(irmaoB, /encerrada/);
    assert.equal(rodou, false);
    await semTxAberta(db);
    assert.equal(await count(db), 0);
  });

  caso("handle de savepoint ativo chamado do contexto do pai aninha sob esse savepoint", async () => {
    const db = await novoDb();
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

  caso("operacao sem await no fim do callback escreve e nao gera rejeicao solta", async () => {
    const db = await novoDb();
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

  caso("filho nunca aguardado e desfeito quando o pai confirma", async () => {
    const db = await novoDb();
    let filho;
    const iniciou = sinal();
    const portao = sinal();
    await comTimeout(db.tx(async (tx) => {
      await ins(tx, "pai");
      filho = tx.tx(async (sp) => {
        await ins(sp, "c1");
        iniciou.ok();
        await portao.p;
        await ins(sp, "c2");
      });
      filho.catch(() => {});
      await iniciou.p; // c1 gravado no savepoint; o pai confirma sem aguardar o filho
    }));
    portao.ok();
    await assert.rejects(filho, /encerrada/);
    assert.deepEqual(await vals(db), ["pai"]);
    await semTxAberta(db);
  });

  caso("neto nunca aguardado: pai de savepoint confirma, neto e filho cancelado somem", async () => {
    const db = await novoDb();
    let neto;
    const iniciou = sinal();
    const portao = sinal();
    await comTimeout(db.tx(async (tx) => {
      await ins(tx, "topo");
      await tx.tx(async (f) => {
        await ins(f, "f");
        neto = f.tx(async (n) => { await ins(n, "n1"); iniciou.ok(); await portao.p; await ins(n, "n2"); });
        neto.catch(() => {});
        await iniciou.p;
      });
    }));
    portao.ok();
    await assert.rejects(neto, /encerrada/);
    assert.deepEqual(await vals(db), ["topo", "f"]);
  });

  caso("db externo de neto cancelado com o topo vivo grava no ancestral vivo", async () => {
    const db = await novoDb();
    let neto;
    const iniciou = sinal();
    const portao = sinal();
    const gravou = sinal();
    await assert.rejects(comTimeout(db.tx(async (tx) => {
      await tx.tx(async (f) => {
        neto = f.tx(async (n) => {
          await ins(n, "n1");
          iniciou.ok();
          await portao.p; // solto depois que o filho f terminou (e cancelou o neto)
          await db.run("INSERT INTO t (v) VALUES (?)", ["n-db"]); // neto e filho encerrados: cai no topo
          gravou.ok();
        });
        neto.catch(() => {});
        await iniciou.p;
      });
      portao.ok();
      await gravou.p; // o topo segue vivo ate o neto gravar
      await ins(tx, "topo");
      assert.deepEqual(await vals(tx), ["n-db", "topo"]); // dentro da tx do topo
      throw new Error("p"); // e desfeita com ela (nao foi autocommit)
    })), /^Error: p$/);
    await assert.rejects(neto, /encerrada/);
    assert.deepEqual(await vals(db), []);
  });

  caso("filho que lanca depois do pai encerrar rejeita encerrada com a causa original", async () => {
    const db = await novoDb();
    let filho;
    const iniciou = sinal();
    const portao = sinal();
    await db.tx(async (tx) => {
      filho = tx.tx(async () => { iniciou.ok(); await portao.p; throw new Error("orig"); });
      filho.catch(() => {});
      await iniciou.p;
    });
    portao.ok();
    const err = await filho.catch((e) => e);
    assert.match(err.message, /encerrada/);
    assert.match(err.cause.message, /orig/);
  });

  caso("tx de topo termina com op do pai na fila atras de filho ativo: a op rejeita sem gravar", async () => {
    const db = await novoDb();
    let filho;
    let opPai;
    const iniciou = sinal();
    const portao = sinal();
    await comTimeout(db.tx(async (tx) => {
      filho = tx.tx(async () => { iniciou.ok(); await portao.p; });
      filho.catch(() => {});
      await iniciou.p;
      opPai = ins(tx, "pai-na-fila"); // espera o filho (fila do pai), que nunca e aguardado
      opPai.catch(() => {});
    }));
    portao.ok(); // o filho cancelado termina e solta a fila do pai, ja encerrado
    await assert.rejects(opPai, /^Error: tx ja encerrada$/);
    await assert.rejects(filho, /encerrada/);
    assert.deepEqual(await vals(db), []);
    await semTxAberta(db);
  });

  // Os savepoints sao numerados por adaptador: no Db novo, o primeiro e sp_1. Soltar o
  // savepoint por fora faz o RELEASE/ROLLBACK TO do adaptador falhar.
  caso("falha no RELEASE do savepoint marca o topo: COMMIT vira ROLLBACK", async () => {
    const db = await novoDb();
    let erroFilho;
    const err = await comTimeout(db.tx(async (tx) => {
      await ins(tx, "pai");
      erroFilho = await tx.tx(async (sp) => { await sp.script("RELEASE SAVEPOINT sp_1"); }).then(() => null, (e) => e);
      await ins(tx, "depois").catch(() => {}); // no Postgres a tx ja esta abortada
    })).then(() => null, (e) => e);
    assert.ok(erroFilho, "o filho rejeita quando o RELEASE falha");
    assert.ok(err, "a tx de topo rejeita");
    assert.match(err.message, /savepoint/);
    assert.equal(await count(db), 0);
    await semTxAberta(db);
  });

  caso("falha no ROLLBACK TO do savepoint marca o topo: COMMIT vira ROLLBACK", async () => {
    const db = await novoDb();
    let erroFilho;
    const err = await comTimeout(db.tx(async (tx) => {
      await ins(tx, "pai");
      erroFilho = await tx.tx(async (sp) => {
        await sp.script("RELEASE SAVEPOINT sp_1");
        throw new Error("f");
      }).then(() => null, (e) => e);
      await ins(tx, "depois").catch(() => {});
    })).then(() => null, (e) => e);
    assert.match(erroFilho?.message ?? "", /falha ao desfazer o savepoint/);
    assert.ok(erroFilho.cause);
    assert.ok(err, "a tx de topo rejeita");
    assert.match(err.message, /savepoint/);
    assert.equal(await count(db), 0);
    await semTxAberta(db);
  });

  caso("deadlock documentado: promessa com op do pai emitida depois que o filho abriu", async () => {
    const db = await novoDb();
    await assert.rejects(comTimeout(db.tx(async (tx) => {
      const p = espera(5).then(() => tx.one("SELECT 1 AS x"));
      await tx.tx(async () => { await p; });
    }), 300), /timeout/);
  });
}
