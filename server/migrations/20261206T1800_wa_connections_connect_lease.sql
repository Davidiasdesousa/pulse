-- Revisao do M5a (I-4): connect do WhatsApp gerenciado serializado por clinica.
--   managed_connect_until: concessao (ms, relogio do banco) de quem esta conectando; outro connect
--     no mesmo intervalo recebe 409. Some ao terminar (ou vence sozinha se o processo cair).
--   managed_token_hash_prev / managed_token_prev_until: hash do token anterior, aceito ate o
--     instante (ms) para os eventos que a Evolution ja tinha na fila com a URL velha.
ALTER TABLE wa_connections ADD COLUMN managed_connect_until BIGINT;
ALTER TABLE wa_connections ADD COLUMN managed_token_hash_prev TEXT;
ALTER TABLE wa_connections ADD COLUMN managed_token_prev_until BIGINT;
