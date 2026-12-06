-- Revisao da M5b (M-3): instante da (ultima) tentativa de envio pelo WhatsApp gerenciado. A janela
-- em que o eco `fromMe` casa com a mensagem conta a partir dele (a mensagem pode ter ficado muito
-- tempo na fila antes de sair).
ALTER TABLE wa_messages ADD COLUMN send_attempt_at TEXT;
