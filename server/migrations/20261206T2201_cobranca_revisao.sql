-- Revisao de seguranca da M7b (I1, I4). Expand puro (D5): so colunas novas, nulas.
--
-- accounts.overdue_payment_ids: cobrancas do Asaas em atraso (JSON, lista de ids). PAYMENT_OVERDUE
--   acrescenta; pagamento da cobranca tira. Saindo de overdue/read_only, PAGO so reativa a conta
--   se pagar uma cobranca dessa lista e ela ficar vazia (pagamento antigo nao reativa, I1).
-- billing_events.payment_id: cobranca do evento. PAYMENT_RECEIVED de uma cobranca cujo
--   PAYMENT_CONFIRMED ja foi processado nao tem efeito (cartao: RECEIVED chega em D+30, I1).
-- subscriptions.pending_plan_id: upgrade (preco maior) espera o PAGO da primeira fatura com o
--   valor novo; ate la a conta segue no plano atual (I4).
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS overdue_payment_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS payment_id TEXT DEFAULT NULL;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS pending_plan_id TEXT DEFAULT NULL;
CREATE INDEX IF NOT EXISTS idx_billing_events_payment ON billing_events(payment_id, type);
