#!/usr/bin/env node
/**
 * Cria ou atualiza um usuario do painel direto no banco (resetar senha, conta de teste).
 *
 *   node scripts/usuario.mjs --email voce@clinica.com --senha 'SenhaForte!2026' [--nome "Dra. Ana"]
 *
 * Banco: DATABASE_URL (Postgres, ja migrado pelo app ou por `npm run migrate`).
 *
 * O usuario vira dono de TODAS as clinicas da instalacao (use --clinica <id> para uma so).
 * Com PULSO_SAAS=1 o --clinica e obrigatorio.
 * Senhas com menos de 10 caracteres so sao aceitas fora de producao (conta de teste local).
 */
import { createPgDb } from "../server/data/pg.mjs";
import { backfillClinicMembers, hashPassword, makeId } from "../server/db.mjs";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const email = String(arg("email") || "").trim().toLowerCase();
const password = String(arg("senha") || "");
const name = String(arg("nome") || email);
const onlyClinic = arg("clinica");

const USO = "Uso: node scripts/usuario.mjs --email <login> --senha <senha> [--nome <nome>] [--clinica <id>]";
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(USO);
  console.log("Banco: DATABASE_URL (Postgres).");
  process.exit(0);
}
if (!email || !password) {
  console.error(USO);
  process.exit(1);
}
// No SaaS cada conta e de um dono: virar dono de TODAS as clinicas da plataforma seria tomar
// as contas dos clientes. Ali so com --clinica.
if (process.env.PULSO_SAAS === "1" && !onlyClinic) {
  console.error("Recusado: com PULSO_SAAS=1 informe --clinica <id ou slug> (o dono de todas as clinicas so existe na instalacao propria).");
  process.exit(1);
}
if (password.length < 10) {
  if (process.env.NODE_ENV === "production") {
    console.error("Recusado: em producao a senha precisa ter pelo menos 10 caracteres.");
    process.exit(1);
  }
  console.warn("AVISO: senha fraca. Use so para teste local, nunca num servidor publicado.");
}

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL nao definida (ex.: postgres://pulso:pulso@127.0.0.1:5434/pulso)");
  process.exit(1);
}
const db = createPgDb(process.env.DATABASE_URL, { max: 2 });
await backfillClinicMembers(db);

const clinics = onlyClinic
  ? await db.all("SELECT id FROM clinics WHERE id = ? OR slug = ?", [onlyClinic, onlyClinic])
  : await db.all("SELECT id FROM clinics ORDER BY created_at ASC");
if (!clinics.length) {
  console.error("Nenhuma clinica encontrada. Rode o servidor uma vez (npm start) para criar a base.");
  process.exit(1);
}

const now = new Date().toISOString();
const existing = await db.one("SELECT id FROM users WHERE lower(email) = ?", [email]);
let userId = existing?.id;
if (existing) {
  await db.run("UPDATE users SET password_hash = ?, active = 1, name = ? WHERE id = ?", [
    hashPassword(password),
    name,
    userId,
  ]);
  await db.run("DELETE FROM sessions WHERE user_id = ?", [userId]);
  // Revisao M11 (contas menor 4): o link de redefinicao pendente nao vale depois da troca.
  await db.run("UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND kind = 'reset_password' AND used_at IS NULL", [now, userId]);
} else {
  userId = makeId("usr");
  await db.run(`
    INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at)
    VALUES (?, ?, ?, ?, 'owner', ?, 1, ?)
  `, [userId, name, email, hashPassword(password), clinics[0].id, now]);
}

for (const c of clinics) {
  await db.run(
    "INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?) ON CONFLICT DO NOTHING",
    [userId, c.id, now],
  );
  // M6-T1: como no /setup, a conta sem dono dessa clinica (ex.: a de exemplo) passa a ser dele.
  await db.run(
    "UPDATE accounts SET owner_user_id = ?, updated_at = ? WHERE owner_user_id IS NULL AND id = (SELECT account_id FROM clinics WHERE id = ?)",
    [userId, now, c.id],
  );
}

console.log(`${existing ? "Atualizado" : "Criado"}: ${email} (dono de ${clinics.length} clinica(s)).`);
await db.close();
