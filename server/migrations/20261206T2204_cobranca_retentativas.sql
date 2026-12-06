-- Revisao de seguranca da M8 (I-4): falha ao processar um webhook nao ocupa o event_id.
--
-- attempts: tentativas de processamento que falharam (webhook e cron). O INSERT do
--   processarEvento retoma a linha com processed_at nulo (reprocessa); o cron de cobranca
--   reprocessa as linhas com erro e processed_at nulo ate o limite de tentativas.
ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_billing_events_pendentes ON billing_events(received_at) WHERE processed_at IS NULL;
