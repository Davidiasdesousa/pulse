-- [upstream-sus] Dados do profissional para agenda, prontuário e BPA (porte do projeto original):
-- CBO (só os liberados no cadastro), a ficha do prontuário que o CBO abre (specialty_key),
-- conselho/UF/número, CPF, CNS e INE da equipe. Expand puro (D5): colunas novas com padrão; a
-- versão anterior não lê nem grava. Cadastro antigo fica sem CBO até a gestão escolher um
-- (o BPA mostra a pendência). Idempotente.
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS specialty_key TEXT NOT NULL DEFAULT '';
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS cbo_code TEXT NOT NULL DEFAULT '';
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS cns TEXT NOT NULL DEFAULT '';
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS cpf TEXT NOT NULL DEFAULT '';
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS council TEXT NOT NULL DEFAULT '';
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS council_uf TEXT NOT NULL DEFAULT '';
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS council_number TEXT NOT NULL DEFAULT '';
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS ine TEXT NOT NULL DEFAULT '';
