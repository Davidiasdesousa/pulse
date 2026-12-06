-- M7-T1: catalogo de planos, assinaturas e eventos de cobranca (spec §5), seed dos 3 planos
-- placeholder (DUVIDAS Q6, mesmos valores de server/billing/catalogo.mjs) e FK de
-- accounts.plan_id. Idempotente. Tipos no mapa D4 (ids e datas TEXT, JSON em TEXT, flags INTEGER).
-- "interval" e palavra-chave no Postgres: a coluna e billing_interval.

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

-- Webhooks do provedor: event_id unico (evento repetido nao tem efeito, M7-T6). event_at e a
-- data do evento no provedor (ordem da maquina de estados); account_id e nulo se a conta nao
-- foi encontrada.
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

INSERT INTO plans (id, code, name, description, price_cents, billing_interval, features_json, limits_json, active, public, sort_order, created_at, updated_at)
VALUES
  ('essencial', 'essencial', 'Essencial', 'Consultório com uma clínica', 0, 'month',
   '["site","agenda","recepcao","prontuario","whatsapp","financeiro"]',
   '{"clinics":1,"professionals":2,"members":3,"whatsapp_numbers":1,"storage_mb":1024}',
   1, 1, 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
  ('profissional', 'profissional', 'Profissional', 'Clínica com equipe e WhatsApp', 0, 'month',
   '["site","agenda","recepcao","prontuario","whatsapp","ia","crm","financeiro","relatorios","contratos","sus","api"]',
   '{"clinics":1,"professionals":10,"members":15,"whatsapp_numbers":1,"storage_mb":10240}',
   1, 1, 2, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
  ('agencia', 'agencia', 'Agência', 'Várias clínicas na mesma conta', 0, 'month',
   '["site","agenda","recepcao","prontuario","whatsapp","ia","crm","financeiro","relatorios","contratos","sus","agencia","api"]',
   '{"clinics":10,"professionals":50,"members":100,"whatsapp_numbers":10,"storage_mb":51200}',
   1, 1, 3, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')
ON CONFLICT (id) DO NOTHING;

-- accounts.plan_id ganha a FK (M6 deixou sem). Id que nao existe no catalogo (o superadmin da
-- M6 aceitava qualquer id) volta para "sem plano" antes.
UPDATE accounts SET plan_id = NULL WHERE plan_id IS NOT NULL AND plan_id NOT IN (SELECT id FROM plans);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounts_plan_id_fkey') THEN
    ALTER TABLE accounts ADD CONSTRAINT accounts_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES plans(id);
  END IF;
END $$;
