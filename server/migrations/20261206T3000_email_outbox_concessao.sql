-- Integracao das trilhas (e-mail pela fila `email.send`): concessao de entrega por linha da
-- outbox. Quem vai enviar grava `sending_until` (ms, relogio do banco) com UPDATE condicional;
-- outra entrega simultanea do mesmo id nao envia enquanto a concessao vale. Worker que morreu no
-- meio do envio: a concessao vence (2 min) e a retentativa do job entrega.
ALTER TABLE email_outbox ADD COLUMN sending_until BIGINT;
