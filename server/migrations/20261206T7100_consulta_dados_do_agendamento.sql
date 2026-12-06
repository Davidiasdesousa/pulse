-- Revisao M11 (verificacao de publico I-1): o que a pessoa digita no agendamento pelo site (nome,
-- e-mail, CPF, nascimento) fica na consulta. Com o telefone de quem ja e paciente, nada disso entra
-- na ficha: a recepcao confere na consulta. A confirmacao e a triagem mostram o primeiro nome
-- daqui, nao o da ficha. Expand (D5): coluna nova com padrao; a versao anterior nao le nem grava.
-- Idempotente.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS booking_json TEXT NOT NULL DEFAULT '{}';
