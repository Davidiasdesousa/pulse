-- M6-T6/M6-T9: sessao com o 2FA da plataforma (platform_mfa_at, vale 12 h) e sessao de
-- impersonacao de suporte (impersonation_id); ultimo passo TOTP aceito por admin (um codigo
-- nao vale duas vezes). Idempotente.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS platform_mfa_at TEXT DEFAULT NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS impersonation_id TEXT DEFAULT NULL;
ALTER TABLE platform_admins ADD COLUMN IF NOT EXISTS totp_last_step INTEGER DEFAULT NULL;
