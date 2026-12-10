-- Frente PRONT (porte do projeto original): identificacao do paciente (padrao CADSUS/e-SUS).
-- sex ('M', 'F', 'O', 'I' ou ''), cns (15 digitos), nome da mae, nome social, raca/cor (codigo
-- IBGE/SUS 01-05, 99), nacionalidade (010 brasileiro, 020 naturalizado, 030 estrangeiro), endereco
-- e contato de emergencia (JSON).
-- Indices de identidade: CPF e CNS normalizados por clinica, para a checagem de duplicidade no
-- cadastro (feita na aplicacao, com trava consultiva). Sem UNIQUE de proposito: cadastros
-- antigos repetidos ficam como estao; so os novos (ou a troca do documento) sao barrados.
-- Expand (D5): colunas novas com padrao. Idempotente.
ALTER TABLE patients ADD COLUMN IF NOT EXISTS sex TEXT NOT NULL DEFAULT '';
ALTER TABLE patients ADD COLUMN IF NOT EXISTS cns TEXT NOT NULL DEFAULT '';
ALTER TABLE patients ADD COLUMN IF NOT EXISTS mother_name TEXT NOT NULL DEFAULT '';
ALTER TABLE patients ADD COLUMN IF NOT EXISTS social_name TEXT NOT NULL DEFAULT '';
ALTER TABLE patients ADD COLUMN IF NOT EXISTS race_color TEXT NOT NULL DEFAULT '';
ALTER TABLE patients ADD COLUMN IF NOT EXISTS nationality TEXT NOT NULL DEFAULT '010';
ALTER TABLE patients ADD COLUMN IF NOT EXISTS address_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE patients ADD COLUMN IF NOT EXISTS emergency_contact_json TEXT NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS idx_patients_identity_cpf ON patients (clinic_id, cpf) WHERE cpf <> '';
CREATE INDEX IF NOT EXISTS idx_patients_identity_cns ON patients (clinic_id, cns) WHERE cns <> '';
