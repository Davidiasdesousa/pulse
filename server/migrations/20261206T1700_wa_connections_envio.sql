-- M5-T4: envio pela fila wa.send com 1 mensagem/s por instancia gerenciada. Instantes em ms
-- (relogio do banco, igual para todas as instancias da API e do worker):
--   managed_next_send_at: vez reservada para o proximo envio (o job sai com startAfter nela);
--   managed_last_send_at: inicio do ultimo envio de fato (o worker espera o intervalo a partir dele).
ALTER TABLE wa_connections ADD COLUMN managed_next_send_at BIGINT;
ALTER TABLE wa_connections ADD COLUMN managed_last_send_at BIGINT;
