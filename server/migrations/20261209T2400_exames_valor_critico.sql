-- Frente PRONT (porte do projeto original): resultado de exame com valor, unidade, referencia e
-- marcacao de valor critico, e a ciencia nominal (read-back) de quem atende.
-- Expand (D5): colunas novas com padrao; a versao anterior nao le nem grava. Idempotente.
ALTER TABLE exames ADD COLUMN IF NOT EXISTS result_value TEXT NOT NULL DEFAULT '';
ALTER TABLE exames ADD COLUMN IF NOT EXISTS unit TEXT NOT NULL DEFAULT '';
ALTER TABLE exames ADD COLUMN IF NOT EXISTS ref_range TEXT NOT NULL DEFAULT '';
ALTER TABLE exames ADD COLUMN IF NOT EXISTS is_critical INTEGER NOT NULL DEFAULT 0;
ALTER TABLE exames ADD COLUMN IF NOT EXISTS acknowledged_by TEXT NOT NULL DEFAULT '';
ALTER TABLE exames ADD COLUMN IF NOT EXISTS acknowledged_at TEXT DEFAULT NULL;
ALTER TABLE exames ADD COLUMN IF NOT EXISTS ack_note TEXT NOT NULL DEFAULT '';
