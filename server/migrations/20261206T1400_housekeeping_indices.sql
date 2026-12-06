-- Revisao do M3b (menor 7): a limpeza (housekeeping, de hora em hora) apaga por data de
-- vencimento/criacao; sem indice, cada rodada varre as tabelas inteiras.
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
CREATE INDEX idx_webhook_logs_created ON webhook_logs(created_at);
