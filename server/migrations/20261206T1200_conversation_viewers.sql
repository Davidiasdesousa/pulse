-- M3-T6 (spec D8): "quem esta com a conversa aberta" sai do Map do processo (atendimento.mjs) e
-- vem para o banco, para a presenca aparecer entre instancias da API.
-- seen_at: ultimo GET das mensagens da conversa, em ms desde a epoca. A tela mostra quem abriu
-- nos ultimos 15 s; linha com mais de 60 s e apagada (no proprio toque da conversa e na limpeza
-- diaria, M3-T8).
CREATE TABLE conversation_viewers (
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES wa_contacts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at BIGINT NOT NULL,
  PRIMARY KEY (contact_id, user_id)
);
CREATE INDEX idx_conversation_viewers_seen ON conversation_viewers (seen_at);
