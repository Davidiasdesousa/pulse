-- Revisao do M5a (menor 1): a limpeza de hora em hora procura as mensagens do WhatsApp gerenciado
-- presas em `queued` (indice parcial: so as que estao na fila, poucas).
CREATE INDEX idx_wa_messages_queued ON wa_messages(created_at) WHERE status = 'queued';
