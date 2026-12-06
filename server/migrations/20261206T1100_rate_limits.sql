-- M3-T5 (spec D8): contagem do limitador de tentativas (login, setup, demo, chave de API) sai do
-- Map do processo (auth.mjs) e vem para o banco, para valer entre as instancias da API.
-- key: escopo do limitador + chave (ex.: "conta|login-acct:ana@x.com").
-- window_id: identifica a janela (o release so desconta a reserva da propria janela).
-- window_start/expires_at: instantes em ms desde a epoca (comparacao numerica, sem fuso).
-- A limpeza diaria (housekeeping, M3-T8) apaga as linhas com expires_at no passado.
CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  window_id TEXT NOT NULL,
  window_start BIGINT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at BIGINT NOT NULL
);
CREATE INDEX idx_rate_limits_expires ON rate_limits (expires_at);
