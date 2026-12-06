-- Revisao M6b (Minor 1): codigo de ativacao do TOTP, de uso unico, gerado pela CLI
-- (scripts/superadmin.mjs). So o hash (sha256) fica no banco; vale 24 h. Sem ele o
-- /api/platform/auth/totp/setup recusa: quem tem so a senha nao cadastra o proprio autenticador.
ALTER TABLE platform_admins ADD COLUMN IF NOT EXISTS totp_activation_hash TEXT DEFAULT NULL;
ALTER TABLE platform_admins ADD COLUMN IF NOT EXISTS totp_activation_expires_at TEXT DEFAULT NULL;
