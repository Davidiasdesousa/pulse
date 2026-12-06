-- M6-T1 (expand): contas, plataforma, tokens de autenticacao, fila de e-mail e clinics.account_id.
-- Idempotente (IF NOT EXISTS e backfill so do que esta nulo): rodar o arquivo de novo nao muda nada.
-- Tipos seguem o mapa D4 (ids e datas TEXT, JSON em TEXT). plan_id fica sem FK ate a tabela plans (M7).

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

-- Sem FK no admin: a trilha de auditoria sobrevive a remocao do usuario.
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

-- "to" e palavra reservada no SQL: a coluna do destinatario e to_email.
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

-- Verificacao de e-mail (M6-T4). Quem ja existia foi criado pela equipe ou pelo dono: conta
-- como verificado (so na primeira aplicacao, quando a coluna nasce).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email_verified_at') THEN
    ALTER TABLE users ADD COLUMN email_verified_at TEXT DEFAULT NULL;
    UPDATE users SET email_verified_at = created_at;
  END IF;
END $$;

ALTER TABLE clinics ADD COLUMN IF NOT EXISTS account_id TEXT DEFAULT NULL;
CREATE INDEX IF NOT EXISTS idx_clinics_account ON clinics(account_id);

-- Backfill: uma conta por dono atual. Dono = clinic_members.role = 'owner' mais antigo da
-- clinica; clinicas do mesmo dono ficam na mesma conta (reaproveita a conta que ele ja tem).
-- Clinicas sem dono (ex.: as de exemplo antes do /setup) dividem uma conta sem dono.
-- Contas do backfill: status 'active', sem plano (o M7 trata). A contract repete a chamada
-- para pegar clinicas criadas por uma versao antiga da API entre as duas migracoes.
CREATE OR REPLACE FUNCTION pulso_backfill_accounts() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  r record;
  conta text;
  agora text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  n integer := 0;
BEGIN
  FOR r IN
    SELECT c.id, c.name,
           (SELECT m.user_id FROM clinic_members m
             WHERE m.clinic_id = c.id AND m.role = 'owner'
             ORDER BY m.created_at ASC, m.user_id ASC LIMIT 1) AS dono
      FROM clinics c
     WHERE c.account_id IS NULL
     ORDER BY c.created_at ASC, c.id ASC
  LOOP
    IF r.dono IS NULL THEN
      SELECT a.id INTO conta FROM accounts a WHERE a.owner_user_id IS NULL ORDER BY a.created_at ASC, a.id ASC LIMIT 1;
    ELSE
      SELECT a.id INTO conta FROM accounts a WHERE a.owner_user_id = r.dono ORDER BY a.created_at ASC, a.id ASC LIMIT 1;
    END IF;
    IF conta IS NULL THEN
      conta := 'acc_' || substr(md5(random()::text || clock_timestamp()::text || r.id), 1, 20);
      INSERT INTO accounts (id, name, owner_user_id, status, created_at, updated_at)
      VALUES (conta, r.name, r.dono, 'active', agora, agora);
    END IF;
    UPDATE clinics SET account_id = conta WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

SELECT pulso_backfill_accounts();
