-- Revisao M11 (publico I-1): a pre-triagem do link publico fica na consulta, nao na ficha. Quem
-- agenda pelo site pode nao ser o dono da ficha (basta saber o telefone): queixa, alergias e
-- remedios que chegam por la sao conferidos pela equipe na consulta. Expand (D5): coluna nova com
-- padrao; a versao anterior nao le nem grava. Idempotente.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS triage_json TEXT NOT NULL DEFAULT '{}';
