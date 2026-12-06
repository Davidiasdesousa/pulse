-- M7-T5..T7: colunas da cobranca (checkout, webhook do Asaas e crons). Expand puro (D5): so
-- colunas novas, nulas, sem mudar o que ja existe. Tipos no mapa D4 (datas ISO em TEXT).
--
-- accounts.billing_state_at: data (no provedor) do ultimo evento de cobranca que mudou o status
--   da conta. Evento mais antigo que ela nao muda o status (OVERDUE antigo depois de CONFIRMED
--   nao rebaixa, M7-T6). Os crons e o superadmin nao mexem nela.
-- accounts.cancelled_at: quando a assinatura foi cancelada (SUBSCRIPTION_DELETED). Conta para os
--   90 dias de leitura e exportacao antes do purge (DUVIDAS Q7, M7-T7).
-- subscriptions.invoice_url / next_due_date / last_payment_id: link da fatura em aberto que a
--   tela "Assinatura" mostra sem chamar o Asaas a cada leitura, vencimento e a cobranca de origem.
-- subscriptions.last_error: ultima falha do checkout (sem dado pessoal), para o superadmin.

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS billing_state_at TEXT DEFAULT NULL;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS cancelled_at TEXT DEFAULT NULL;

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS invoice_url TEXT DEFAULT NULL;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS next_due_date TEXT DEFAULT NULL;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_payment_id TEXT DEFAULT NULL;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_error TEXT DEFAULT NULL;

-- Crons diarios: contas por status e prazo.
CREATE INDEX IF NOT EXISTS idx_accounts_status ON accounts(status);
CREATE INDEX IF NOT EXISTS idx_billing_events_received ON billing_events(received_at);
