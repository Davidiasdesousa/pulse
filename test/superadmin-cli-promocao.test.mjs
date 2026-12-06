// Revisao M11 (verificacao adversarial de C1): scripts/superadmin.mjs so promove usuario existente
// que nao e membro de clinica nem dono de conta (senao a conta de um cliente viraria admin da
// plataforma, e o dono dela continuaria trocando a senha e derrubando sessoes pelo painel). Com
// --senha num usuario existente, a senha e sempre trocada e as sessoes dele caem.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { inserirClinica } from "./helpers/contas.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";
import { hashPassword, verifyPassword } from "../server/db.mjs";

const run = promisify(execFile);
const script = path.resolve("scripts/superadmin.mjs");
let t;
let env;
const agora = () => new Date().toISOString();

before(async () => {
  t = await criarDbDeTeste({ max: 2 });
  env = { ...process.env, DATABASE_URL: t.url };
});
after(async () => {
  await t?.drop?.();
});

async function usuario(id, email, senha = "senha-antiga-forte-1") {
  await t.db.run(
    "INSERT INTO users (id, name, email, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, 'owner', 1, ?)",
    [id, id, email, hashPassword(senha), agora()],
  );
}
async function sessao(id, userId) {
  await t.db.run(
    "INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
    [id, userId, `hash_${id}`, agora(), new Date(Date.now() + 3_600_000).toISOString(), agora()],
  );
}
const ehAdmin = async (userId) => Boolean(await t.db.one("SELECT 1 AS x FROM platform_admins WHERE user_id = ?", [userId]));
const recusa = (args) =>
  run(process.execPath, [script, ...args], { env }).then(
    () => assert.fail("devia recusar"),
    (e) => e,
  );

test("membro de clinica nao vira superadmin (nem com --senha); senha e sessoes ficam", async () => {
  await usuario("usr_membro", "membro@cliente.test");
  await inserirClinica(t.db, { id: "cli_m" });
  await t.db.run("INSERT INTO clinic_members (clinic_id, user_id, role, created_at) VALUES ('cli_m', 'usr_membro', 'atendente', ?)", [agora()]);
  await sessao("ses_membro", "usr_membro");
  const e = await recusa(["--email", "membro@cliente.test", "--role", "owner", "--senha", "senha-nova-forte-22"]);
  assert.equal(e.code, 1);
  assert.match(e.stderr, /membro de clinica|dono de conta/i);
  assert.equal(await ehAdmin("usr_membro"), false);
  const u = await t.db.one("SELECT password_hash FROM users WHERE id = 'usr_membro'");
  assert.ok(verifyPassword("senha-antiga-forte-1", u.password_hash), "a senha do cliente nao muda");
  assert.ok(await t.db.one("SELECT 1 AS x FROM sessions WHERE id = 'ses_membro'"));
});

test("dono de conta (sem vinculo) nao vira superadmin", async () => {
  await usuario("usr_dono", "dono@cliente.test");
  await t.db.run("INSERT INTO accounts (id, name, owner_user_id, status, created_at, updated_at) VALUES ('acc_d', 'D', 'usr_dono', 'active', ?, ?)", [agora(), agora()]);
  const e = await recusa(["--email", "dono@cliente.test", "--role", "support"]);
  assert.match(e.stderr, /membro de clinica|dono de conta/i);
  assert.equal(await ehAdmin("usr_dono"), false);
});

test("usuario sem clinica nem conta vira superadmin; com --senha a senha e trocada e as sessoes caem", async () => {
  await usuario("usr_livre", "livre@pulso.test");
  await sessao("ses_livre", "usr_livre");
  const r = await run(process.execPath, [script, "--email", "livre@pulso.test", "--role", "support", "--senha", "senha-nova-forte-33"], { env });
  assert.match(r.stdout, /superadmin \(support\)/);
  assert.equal(await ehAdmin("usr_livre"), true);
  const u = await t.db.one("SELECT password_hash FROM users WHERE id = 'usr_livre'");
  assert.ok(verifyPassword("senha-nova-forte-33", u.password_hash));
  assert.ok(!(await t.db.one("SELECT 1 AS x FROM sessions WHERE user_id = 'usr_livre'")));

  // Ja admin: rodar de novo com --senha troca a senha e derruba as sessoes de novo.
  await sessao("ses_livre2", "usr_livre");
  await run(process.execPath, [script, "--email", "livre@pulso.test", "--role", "owner", "--senha", "senha-nova-forte-44"], { env });
  assert.ok(verifyPassword("senha-nova-forte-44", (await t.db.one("SELECT password_hash FROM users WHERE id = 'usr_livre'")).password_hash));
  assert.ok(!(await t.db.one("SELECT 1 AS x FROM sessions WHERE user_id = 'usr_livre'")));
  assert.equal((await t.db.one("SELECT role FROM platform_admins WHERE user_id = 'usr_livre'")).role, "owner");
});

test("--senha curta para usuario existente e recusada", async () => {
  await usuario("usr_curta", "curta@pulso.test");
  const e = await recusa(["--email", "curta@pulso.test", "--senha", "curta"]);
  assert.match(e.stderr, /10/);
  assert.equal(await ehAdmin("usr_curta"), false);
});
