// M6-T1 no SQLite (M2-T7: remover junto com o SQLite). Espelha as migracoes
// 20261206T2000_contas_expand / T2001_contas_contract para o schema-diff e para a suite sem
// Postgres. Diferenca esperada: clinics.account_id fica nulo no SQLite (ADD COLUMN nao aceita
// NOT NULL sem default); o app sempre grava a conta.
import crypto from "node:crypto";
import { PLANOS_SEED } from "./billing/catalogo.mjs";

const DDL = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  owner_user_id TEXT DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'trial'
    CHECK (status IN ('trial', 'active', 'overdue', 'read_only', 'suspended', 'cancelled')),
  plan_id TEXT DEFAULT NULL,
  trial_ends_at TEXT DEFAULT NULL,
  grace_until TEXT DEFAULT NULL,
  asaas_customer_id TEXT DEFAULT NULL,
  features_override_json TEXT NOT NULL DEFAULT '{}',
  limits_override_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_accounts_owner ON accounts(owner_user_id);
CREATE TABLE IF NOT EXISTS platform_admins (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'support' CHECK (role IN ('owner', 'support')),
  totp_secret_enc TEXT DEFAULT NULL,
  totp_enabled_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS platform_audit (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT DEFAULT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  ip TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_platform_audit_created ON platform_audit(created_at);
CREATE INDEX IF NOT EXISTS idx_platform_audit_target ON platform_audit(target_type, target_id);
CREATE TABLE IF NOT EXISTS impersonations (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT NOT NULL,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  started_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ended_at TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_impersonations_clinic ON impersonations(clinic_id, started_at);
CREATE TABLE IF NOT EXISTS auth_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('verify_email', 'reset_password')),
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id, kind);
CREATE TABLE IF NOT EXISTS email_outbox (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  template TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT DEFAULT NULL,
  error TEXT DEFAULT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_outbox_status ON email_outbox(status, created_at);
`;

// 20261206T2100_planos (M7-T1). A FK accounts.plan_id -> plans fica so no Postgres (o SQLite
// nao acrescenta FK a coluna que ja existe): diferenca esperada do schema-diff.
const DDL_PLANOS = `
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL DEFAULT 0,
  billing_interval TEXT NOT NULL DEFAULT 'month' CHECK (billing_interval IN ('month', 'year')),
  features_json TEXT NOT NULL DEFAULT '[]',
  limits_json TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  public INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'overdue', 'cancelled')),
  asaas_subscription_id TEXT DEFAULT NULL UNIQUE,
  current_period_end TEXT DEFAULT NULL,
  cancelled_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_account ON subscriptions(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_subscriptions_plan ON subscriptions(plan_id, status);
CREATE TABLE IF NOT EXISTS billing_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'asaas',
  event_id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  account_id TEXT DEFAULT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  event_at TEXT DEFAULT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT DEFAULT NULL,
  error TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_events_account ON billing_events(account_id, received_at);
`;

/** Seed dos planos (mesmos valores da migracao), sem sobrescrever o que o superadmin editou. */
function seedPlanosSqlite(raw) {
  const ins = raw.prepare(
    `INSERT INTO plans (id, code, name, description, price_cents, billing_interval, features_json, limits_json, active, public, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z') ON CONFLICT (id) DO NOTHING`,
  );
  for (const p of PLANOS_SEED) {
    ins.run(p.id, p.code, p.name, p.description, p.price_cents, p.billing_interval, JSON.stringify(p.features), JSON.stringify(p.limits), p.sort_order);
  }
}

/** @param {import("node:sqlite").DatabaseSync} raw */
export function ensureContasSchemaSqlite(raw) {
  raw.exec(DDL);
  const colunas = (t) => raw.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  if (!colunas("users").includes("email_verified_at")) {
    raw.exec("ALTER TABLE users ADD COLUMN email_verified_at TEXT DEFAULT NULL");
    raw.exec("UPDATE users SET email_verified_at = created_at");
  }
  if (!colunas("clinics").includes("account_id")) {
    raw.exec("ALTER TABLE clinics ADD COLUMN account_id TEXT DEFAULT NULL REFERENCES accounts(id)");
  }
  raw.exec("CREATE INDEX IF NOT EXISTS idx_clinics_account ON clinics(account_id)");
  // 20261206T2002_plataforma_sessao (M6-T6/T9)
  if (!colunas("sessions").includes("platform_mfa_at")) raw.exec("ALTER TABLE sessions ADD COLUMN platform_mfa_at TEXT DEFAULT NULL");
  if (!colunas("sessions").includes("impersonation_id")) raw.exec("ALTER TABLE sessions ADD COLUMN impersonation_id TEXT DEFAULT NULL");
  if (!colunas("platform_admins").includes("totp_last_step")) raw.exec("ALTER TABLE platform_admins ADD COLUMN totp_last_step INTEGER DEFAULT NULL");
  // 20261206T2003_plataforma_ativacao (revisao M6b)
  if (!colunas("platform_admins").includes("totp_activation_hash")) raw.exec("ALTER TABLE platform_admins ADD COLUMN totp_activation_hash TEXT DEFAULT NULL");
  if (!colunas("platform_admins").includes("totp_activation_expires_at")) raw.exec("ALTER TABLE platform_admins ADD COLUMN totp_activation_expires_at TEXT DEFAULT NULL");
  // 20261206T2100_planos (M7-T1)
  raw.exec(DDL_PLANOS);
  seedPlanosSqlite(raw);
  raw.exec("UPDATE accounts SET plan_id = NULL WHERE plan_id IS NOT NULL AND plan_id NOT IN (SELECT id FROM plans)");
  backfillContasSqlite(raw);
}

/** Mesmo backfill da migracao expand (uma conta por dono atual), sincrono no SQLite. */
export function backfillContasSqlite(raw) {
  const clinicas = raw.prepare(`
    SELECT c.id, c.name,
           (SELECT m.user_id FROM clinic_members m WHERE m.clinic_id = c.id AND m.role = 'owner'
             ORDER BY m.created_at ASC, m.user_id ASC LIMIT 1) AS dono
      FROM clinics c WHERE c.account_id IS NULL ORDER BY c.created_at ASC, c.id ASC
  `).all();
  const agora = new Date().toISOString();
  for (const c of clinicas) {
    const existente = c.dono
      ? raw.prepare("SELECT id FROM accounts WHERE owner_user_id = ? ORDER BY created_at ASC, id ASC LIMIT 1").get(c.dono)
      : raw.prepare("SELECT id FROM accounts WHERE owner_user_id IS NULL ORDER BY created_at ASC, id ASC LIMIT 1").get();
    let conta = existente?.id;
    if (!conta) {
      conta = `acc_${crypto.randomBytes(10).toString("hex")}`;
      raw.prepare("INSERT INTO accounts (id, name, owner_user_id, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)")
        .run(conta, c.name, c.dono ?? null, agora, agora);
    }
    raw.prepare("UPDATE clinics SET account_id = ? WHERE id = ?").run(conta, c.id);
  }
  return clinicas.length;
}
