// Revisao M11 (dados menor 1): o backfill de vinculos do Pulso antigo (usuario sem vinculo vira
// membro de toda clinica) nao roda no SaaS e nunca faz de um admin da plataforma dono de clinica.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { backfillClinicMembers, hashPassword } from "../server/db.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";
import { inserirClinica } from "./helpers/contas.mjs";

const antes = process.env.PULSO_SAAS;
after(async () => {
  if (antes === undefined) delete process.env.PULSO_SAAS;
  else process.env.PULSO_SAAS = antes;
  await apagarDbsDeTeste();
});

async function banco(nome) {
  const db = await dbDeTeste(nome);
  await inserirClinica(db, { id: "cli_exemplo" });
  const agora = new Date().toISOString();
  for (const id of ["usr_admin", "usr_antigo"]) {
    await db.run("INSERT INTO users (id, name, email, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, 'owner', 1, ?)", [id, id, `${id}@backfill.test`, hashPassword("senha-bem-forte-123"), agora]);
  }
  await db.run("INSERT INTO platform_admins (user_id, role, created_at) VALUES ('usr_admin', 'owner', ?)", [agora]);
  return db;
}
const vinculos = async (db) => (await db.all("SELECT user_id FROM clinic_members ORDER BY user_id")).map((r) => r.user_id);

test("fora do SaaS: o usuario antigo ganha o vinculo; o admin da plataforma nao", async () => {
  delete process.env.PULSO_SAAS;
  const db = await banco("backfill-proprio");
  assert.equal(await backfillClinicMembers(db), 1);
  assert.deepEqual(await vinculos(db), ["usr_antigo"]);
  await db.close();
});

test("no SaaS: o backfill nao roda", async () => {
  process.env.PULSO_SAAS = "1";
  const db = await banco("backfill-saas");
  assert.equal(await backfillClinicMembers(db), 0);
  assert.deepEqual(await vinculos(db), []);
  await db.close();
});
