// Revisao M11 (dados I-1 e menor 5): no SaaS as clinicas de exemplo e a chave de API demo (valor
// publico no repositorio) so existem com PULSO_DEMO=1; com o demo desligado, o boot desativa a
// chave demo de um banco ja populado; e o seed nao repopula quando as clinicas acabam.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { seedDatabase } from "../server/seed.mjs";
import { DEMO_API_KEY } from "../server/security.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-demo-saas-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
const ENV = ["PULSO_SAAS", "PULSO_PUBLIC_URL", "PULSO_DEMO", "PULSO_DISABLE_DEMO_LOGIN"];
const antes = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const abertos = [];

after(async () => {
  for (const a of abertos) {
    await new Promise((r) => a.server.close(r));
    try { await a.db.close(); } catch {}
  }
  await apagarDbsDeTeste();
  for (const [k, v] of Object.entries(antes)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function ambiente({ saas, demo }) {
  delete process.env.PULSO_DISABLE_DEMO_LOGIN;
  if (saas) {
    process.env.PULSO_SAAS = "1";
    process.env.PULSO_PUBLIC_URL = "http://app.pulso.test";
  } else {
    delete process.env.PULSO_SAAS;
  }
  if (demo === undefined) delete process.env.PULSO_DEMO;
  else process.env.PULSO_DEMO = demo;
}

async function subir(nome, db) {
  const created = await createApp({ db: db || (await dbDeTeste(path.join(tmpDir, `${nome}.sqlite`))), silent: true, whatsappDir: tmpDir, storageDir: path.join(tmpDir, "storage") });
  const server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const a = { server, db: created.db, base: `http://127.0.0.1:${server.address().port}` };
  abertos.push(a);
  return a;
}

const comChave = (a) => fetch(`${a.base}/api/v1/patients`, { headers: { Authorization: `Bearer ${DEMO_API_KEY}` } });
const contar = async (db, tabela) => Number((await db.one(`SELECT COUNT(*) AS n FROM ${tabela}`)).n);

test("SaaS sem PULSO_DEMO=1: o boot nao cria clinicas de exemplo nem a chave demo", async () => {
  ambiente({ saas: true, demo: undefined });
  const a = await subir("saas-sem-demo");
  assert.equal(await contar(a.db, "clinics"), 0);
  assert.equal(await contar(a.db, "api_keys"), 0);
  assert.equal((await comChave(a)).status, 401);
});

test("SaaS com PULSO_DEMO=1: exemplos e chave demo existem (demonstracao explicita)", async () => {
  ambiente({ saas: true, demo: "1" });
  const a = await subir("saas-com-demo");
  assert.ok((await contar(a.db, "clinics")) > 0);
  assert.equal((await comChave(a)).status, 200);
});

test("banco ja populado com a chave demo: com o demo desligado, o boot desativa a chave", async () => {
  ambiente({ saas: false, demo: "0" });
  const db = await dbDeTeste(path.join(tmpDir, "populado.sqlite"));
  // Estado de antes da correcao: o seed criava a chave mesmo sem o demo.
  process.env.PULSO_DEMO = "1";
  await seedDatabase(db, { withDemoUser: true });
  assert.equal(Number((await db.one("SELECT active FROM api_keys WHERE id = 'key_demo_01'")).active), 1);
  process.env.PULSO_DEMO = "0";
  const a = await subir("populado", db);
  assert.equal(Number((await a.db.one("SELECT active FROM api_keys WHERE id = 'key_demo_01'")).active), 0);
  assert.equal((await comChave(a)).status, 401);
});

test("fora do demo o seed nao cria a chave demo (instalacao propria em producao)", async () => {
  ambiente({ saas: false, demo: "0" });
  const db = await dbDeTeste(path.join(tmpDir, "sem-chave.sqlite"));
  await seedDatabase(db, { withDemoUser: false });
  assert.ok((await contar(db, "clinics")) > 0);
  assert.equal(await contar(db, "api_keys"), 0);
  await db.close();
});

test("SaaS: com contas no banco e nenhuma clinica (todas purgadas), o seed nao repopula, nem com PULSO_DEMO=1", async () => {
  ambiente({ saas: true, demo: "1" });
  const db = await dbDeTeste(path.join(tmpDir, "purgado.sqlite"));
  const agora = new Date().toISOString();
  await db.run("INSERT INTO accounts (id, name, status, created_at, updated_at, purged_at) VALUES ('acc_x', 'X', 'cancelled', ?, ?, ?)", [agora, agora, agora]);
  const r = await seedDatabase(db, { withDemoUser: true });
  assert.equal(r.seeded, false);
  assert.equal(await contar(db, "clinics"), 0);
  await db.close();
});
