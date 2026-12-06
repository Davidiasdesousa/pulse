-- Revisao de seguranca da M8 (menor 8): troca de plano reservada como o checkout.
-- change_reserved_at: a troca em andamento (tx 1 marca com a trava billing-account; a chamada ao
--   Asaas roda fora; a tx 2 limpa). Outra troca da mesma conta nesse meio responde 409
--   CHECKOUT_IN_PROGRESS, para o valor no Asaas e o plano no banco nao ficarem trocados.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS change_reserved_at TEXT DEFAULT NULL;
