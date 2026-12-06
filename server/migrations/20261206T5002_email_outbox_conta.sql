-- Revisao de seguranca M10y (menor 5): o e-mail da outbox sabe de qual conta e. O purge apaga os
-- e-mails da conta pelo account_id; sem conta (verificacao e redefinicao de senha), so os de
-- usuario apagado. Expand puro (D5): coluna nova, nula nos e-mails antigos.
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS account_id TEXT DEFAULT NULL;
CREATE INDEX IF NOT EXISTS idx_email_outbox_account ON email_outbox (account_id) WHERE account_id IS NOT NULL;
