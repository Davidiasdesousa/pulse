#!/usr/bin/env node
/**
 * Superadmin da plataforma (M6-T6). O primeiro superadmin so nasce por aqui (o /setup fica
 * desligado no SaaS).
 *
 *   node scripts/superadmin.mjs --email voce@pulso.app --role owner [--nome "Davi"] [--senha 'SenhaForte!2026']
 *   node scripts/superadmin.mjs --email voce@pulso.app --reset-totp   (celular perdido: novo cadastro do TOTP)
 *   node scripts/superadmin.mjs --email voce@pulso.app --codigo-ativacao   (novo codigo, se o anterior venceu)
 *   node scripts/superadmin.mjs --email voce@pulso.app --remover
 *
 * O usuario precisa existir (cadastro ou scripts/usuario.mjs) ou ser criado com --senha.
 * Usuario existente so vira superadmin se nao for membro de clinica nem dono de conta (revisao
 * M11): a conta de um cliente nao vira admin da plataforma. Com --senha num usuario existente, a
 * senha e trocada e as sessoes dele caem.
 * No primeiro acesso a /superadmin ele cadastra o TOTP no app autenticador, com o codigo de
 * ativacao que esta CLI imprime (uso unico, 24 h). Sem o codigo, quem tem so a senha nao
 * consegue cadastrar o proprio autenticador.
 * Banco: DATABASE_URL (Postgres, ja migrado pelo app ou por `npm run migrate`).
 */
import { createPgDb } from "../server/data/pg.mjs";
import { hashPassword, makeId } from "../server/db.mjs";
import { ATIVACAO_HORAS, PLATFORM_ROLES, emitirCodigoAtivacao } from "../server/platform/auth.mjs";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}
const tem = (name) => process.argv.includes(`--${name}`);

const USO =
  "Uso: node scripts/superadmin.mjs --email <login> [--role owner|support] [--nome <nome>] [--senha <senha>] [--reset-totp] [--codigo-ativacao] [--remover]";
if (tem("help") || process.argv.includes("-h")) {
  console.log(USO);
  process.exit(0);
}
const email = String(arg("email") || "").trim().toLowerCase();
const role = String(arg("role") || "support");
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error(USO);
  process.exit(1);
}
if (!PLATFORM_ROLES.includes(role)) {
  console.error(`--role precisa ser ${PLATFORM_ROLES.join(" ou ")}.`);
  process.exit(1);
}

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL nao definida (ex.: postgres://pulso:pulso@127.0.0.1:5434/pulso)");
  process.exit(1);
}
const db = createPgDb(process.env.DATABASE_URL, { max: 2 });

async function auditar(action, userId, meta = {}) {
  await db.run(
    `INSERT INTO platform_audit (id, admin_user_id, action, target_type, target_id, reason, meta_json, ip, created_at)
     VALUES (?, NULL, ?, 'admin', ?, 'cli', ?, 'cli', ?)`,
    [makeId("pau"), action, userId, JSON.stringify(meta), new Date().toISOString()],
  );
}

/** Gera o codigo de ativacao e mostra. So sai na tela: o banco guarda o hash. */
async function mostrarCodigo(userId) {
  const codigo = await emitirCodigoAtivacao(db, userId);
  if (!codigo) return false;
  await auditar("admin.activation_code", userId);
  console.log(`Codigo de ativacao do autenticador (uso unico, vale ${ATIVACAO_HORAS} h): ${codigo}`);
  return true;
}

/** Acessos de suporte ainda abertos do admin terminam agora (os que ja venceram, no vencimento). */
async function encerrarImpersonacoes(userId) {
  const agoraIso = new Date().toISOString();
  const r = await db.run(
    "UPDATE impersonations SET ended_at = CASE WHEN expires_at < ? THEN expires_at ELSE ? END WHERE admin_user_id = ? AND ended_at IS NULL",
    [agoraIso, agoraIso, userId],
  );
  if (r.changes) console.log(`${r.changes} acesso(s) de suporte aberto(s) encerrado(s).`);
}

try {
  const agora = new Date().toISOString();
  let user = await db.one("SELECT id, name FROM users WHERE lower(email) = ?", [email]);

  if (tem("remover")) {
    if (!user) throw new Error("Usuario nao encontrado.");
    await db.run("DELETE FROM platform_admins WHERE user_id = ?", [user.id]);
    await db.run("UPDATE sessions SET platform_mfa_at = NULL WHERE user_id = ?", [user.id]);
    await db.run("DELETE FROM sessions WHERE user_id = ? AND impersonation_id IS NOT NULL", [user.id]);
    await encerrarImpersonacoes(user.id);
    await auditar("admin.remove", user.id);
    console.log(`${email} nao e mais superadmin.`);
  } else if (tem("reset-totp")) {
    if (!user) throw new Error("Usuario nao encontrado.");
    const r = await db.run(
      "UPDATE platform_admins SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE user_id = ?",
      [user.id],
    );
    if (!r.changes) throw new Error(`${email} nao e superadmin.`);
    // Celular perdido ou TOTP comprometido: derruba TODAS as sessoes do usuario e encerra os
    // acessos de suporte abertos por ele (revisao M7a).
    await db.run("DELETE FROM sessions WHERE user_id = ?", [user.id]);
    await encerrarImpersonacoes(user.id);
    await auditar("admin.reset_totp", user.id);
    console.log(`TOTP de ${email} reiniciado e sessoes encerradas: no proximo acesso a /superadmin ele cadastra de novo.`);
    await mostrarCodigo(user.id);
  } else if (tem("codigo-ativacao")) {
    if (!user) throw new Error("Usuario nao encontrado.");
    if (!(await mostrarCodigo(user.id))) throw new Error(`${email} nao e superadmin ou ja tem o autenticador ativo (use --reset-totp).`);
  } else {
    const senha = arg("senha") !== undefined ? String(arg("senha")) : null;
    if (user) {
      const jaAdmin = await db.one("SELECT 1 AS x FROM platform_admins WHERE user_id = ?", [user.id]);
      if (!jaAdmin) {
        // Revisao M11 (verificacao de C1): so promove quem nao tem vinculo com clinica nem e dono
        // de conta (viva). Um cliente promovido continuaria sob a gestao da clinica dele (troca de
        // senha, desativacao) e misturaria o acesso da plataforma com o de uma conta.
        const laco = await db.one(
          `SELECT
             (SELECT COUNT(*) FROM clinic_members WHERE user_id = ?) AS membro,
             (SELECT COUNT(*) FROM accounts WHERE owner_user_id = ? AND purged_at IS NULL) AS dono`,
          [user.id, user.id],
        );
        if (Number(laco?.membro) > 0 || Number(laco?.dono) > 0) {
          throw new Error(
            `${email} e membro de clinica ou dono de conta: nao vira superadmin. Crie um login so para a plataforma (outro e-mail, com --senha).`,
          );
        }
      }
      if (senha !== null) {
        if (senha.length < 10) throw new Error("--senha precisa de 10+ caracteres.");
        // Senha informada: sempre gravada, e as sessoes abertas do usuario caem (quem tinha a
        // senha antiga nao continua logado).
        await db.run("UPDATE users SET password_hash = ? WHERE id = ?", [hashPassword(senha), user.id]);
        await db.run("DELETE FROM sessions WHERE user_id = ?", [user.id]);
        await encerrarImpersonacoes(user.id);
        await auditar("admin.password", user.id);
        console.log(`Senha de ${email} trocada e sessoes encerradas.`);
      }
    }
    if (!user) {
      if (!senha || senha.length < 10) throw new Error("Usuario nao existe: informe --senha (10+ caracteres) para criar.");
      const id = makeId("usr");
      await db.run(
        `INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at, email_verified_at)
         VALUES (?, ?, ?, ?, 'owner', NULL, 1, ?, ?)`,
        [id, String(arg("nome") || email).slice(0, 120), email, hashPassword(senha), agora, agora],
      );
      user = { id, name: email };
      console.log(`Usuario ${email} criado.`);
    }
    const existe = await db.one("SELECT role FROM platform_admins WHERE user_id = ?", [user.id]);
    if (existe) {
      await db.run("UPDATE platform_admins SET role = ? WHERE user_id = ?", [role, user.id]);
    } else {
      await db.run("INSERT INTO platform_admins (user_id, role, created_at) VALUES (?, ?, ?)", [user.id, role, agora]);
    }
    await auditar(existe ? "admin.role" : "admin.create", user.id, { role });
    console.log(`${email} e superadmin (${role}).`);
    if (await mostrarCodigo(user.id)) console.log("Entre em /superadmin e use o codigo acima para cadastrar o TOTP.");
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await db.close?.();
}
