-- [upstream-esp] Especialidade na evolucao (porte do projeto original): a ficha de cada
-- especialidade (odontograma, cardio, fisio) vai junto da evolucao. `specialty_key` e uma de
-- geral|cardiologia|odontologia|fisioterapia (a API saneia); `specialty_data_json` e o objeto
-- da ficha (ate 64 KiB). Expand (D5): colunas novas com padrao; a versao anterior nao le nem grava.
-- Idempotente.
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS specialty_key TEXT NOT NULL DEFAULT 'geral';
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS specialty_data_json TEXT NOT NULL DEFAULT '{}';
