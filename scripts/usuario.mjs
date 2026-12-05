#!/usr/bin/env node
/**
 * Cria ou atualiza um usuario do painel direto no banco (resetar senha, conta de teste).
 *
 *   node scripts/usuario.mjs --email voce@clinica.com --senha 'SenhaForte!2026' [--nome "Dra. Ana"]
 *
 * O usuario vira dono de TODAS as clinicas da instalacao (use --clinica <id> para uma so).
 * Senhas com menos de 10 caracteres so sao aceitas fora de producao (conta de teste local).
 */
import { backfillClinicMembers, getDb, hashPassword, makeId, openDatabase } from "../server/db.mjs";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const email = String(arg("email") || "").trim().toLowerCase();
const password = String(arg("senha") || "");
const name = String(arg("nome") || email);
const onlyClinic = arg("clinica");

if (!email || !password) {
  console.error("Uso: node scripts/usuario.mjs --email <login> --senha <senha> [--nome <nome>] [--clinica <id>]");
  process.exit(1);
}
if (password.length < 10) {
  if (process.env.NODE_ENV === "production") {
    console.error("Recusado: em producao a senha precisa ter pelo menos 10 caracteres.");
    process.exit(1);
  }
  console.warn("AVISO: senha fraca. Use so para teste local, nunca num servidor publicado.");
}

// getDb() ja respeita PULSO_DB_PATH e devolve o Db embrulhado (os helpers sao assincronos).
const db = getDb();
await backfillClinicMembers(db);

const clinics = onlyClinic
  ? db.prepare("SELECT id FROM clinics WHERE id = ? OR slug = ?").all(onlyClinic, onlyClinic)
  : db.prepare("SELECT id FROM clinics ORDER BY created_at ASC").all();
if (!clinics.length) {
  console.error("Nenhuma clinica encontrada. Rode o servidor uma vez (npm start) para criar a base.");
  process.exit(1);
}

const now = new Date().toISOString();
const existing = db.prepare("SELECT id FROM users WHERE lower(email) = ?").get(email);
let userId = existing?.id;
if (existing) {
  db.prepare("UPDATE users SET password_hash = ?, active = 1, name = ? WHERE id = ?").run(
    hashPassword(password),
    name,
    userId,
  );
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
} else {
  userId = makeId("usr");
  db.prepare(`
    INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at)
    VALUES (?, ?, ?, ?, 'owner', ?, 1, ?)
  `).run(userId, name, email, hashPassword(password), clinics[0].id, now);
}

const member = db.prepare(
  "INSERT OR IGNORE INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)",
);
for (const c of clinics) member.run(userId, c.id, now);

console.log(`${existing ? "Atualizado" : "Criado"}: ${email} (dono de ${clinics.length} clinica(s)).`);
