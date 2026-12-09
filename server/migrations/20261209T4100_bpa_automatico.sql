-- [upstream-sus] BPA automático (porte do projeto original): a produção SUS do mês sai das
-- evoluções com SIGTAP, com regras por procedimento, atendimentos tirados do lote e o histórico
-- das remessas geradas, por prefeitura (contrato de convênio do tipo prefeitura). No original as
-- tabelas nasciam em código (ensureBpaSchema/ensurePrefeiturasSchema); aqui só por migração.
-- Expand puro (D5): colunas novas com padrão e tabelas novas. Tipos no mapa D4 (datas ISO em TEXT).
-- Idempotente.

-- Dados da clínica para o arquivo: CNES/CNPJ da unidade e o órgão responsável/destino da remessa.
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS cnes TEXT NOT NULL DEFAULT '';
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS cnpj TEXT NOT NULL DEFAULT '';
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS bpa_responsible_name TEXT NOT NULL DEFAULT '';
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS bpa_responsible_acronym TEXT NOT NULL DEFAULT '';
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS bpa_responsible_document TEXT NOT NULL DEFAULT '';
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS bpa_destination_name TEXT NOT NULL DEFAULT '';
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS bpa_destination_indicator TEXT NOT NULL DEFAULT '';
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS bpa_system_version TEXT NOT NULL DEFAULT '';

-- Nº da autorização/guia da prefeitura na consulta (vai no BPA-I, até 13 caracteres).
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS sus_autorizacao TEXT NOT NULL DEFAULT '';
-- Prefeitura (convênio) padrão do paciente encaminhado: a consulta nova já nasce com esse
-- "Pago por". Sem FK, como appointments.contract_id: a rota confere a clínica.
ALTER TABLE patients ADD COLUMN IF NOT EXISTS contract_id TEXT DEFAULT NULL;

-- Regras fixas por procedimento (caráter, serviço/classificação e quantidade).
CREATE TABLE IF NOT EXISTS bpa_regras (
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  sigtap_code TEXT NOT NULL,
  carater TEXT NOT NULL DEFAULT '',
  servico TEXT NOT NULL DEFAULT '',
  classificacao TEXT NOT NULL DEFAULT '',
  quantidade TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (clinic_id, sigtap_code)
);

-- Atendimentos tirados do lote (com o motivo).
CREATE TABLE IF NOT EXISTS bpa_fora (
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  note_id TEXT NOT NULL REFERENCES clinical_notes(id) ON DELETE CASCADE,
  reason TEXT NOT NULL DEFAULT '',
  user_id TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (clinic_id, note_id)
);

-- Remessas geradas: uma versão por competência e prefeitura (contract_id NULL = arquivo único).
-- O arquivo (Latin-1, exatamente como foi gerado) fica no storage da clínica
-- (`clinics/<clinic_id>/bpa/<id>.txt`); aqui só a chave, o tamanho e o hash.
CREATE TABLE IF NOT EXISTS bpa_remessas (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  competencia TEXT NOT NULL,
  versao INTEGER NOT NULL,
  contract_id TEXT DEFAULT NULL,
  file_name TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  record_count INTEGER NOT NULL,
  sheet_count INTEGER NOT NULL,
  control TEXT NOT NULL,
  value_cents INTEGER NOT NULL DEFAULT 0,
  note_ids_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  sent_at TEXT DEFAULT NULL,
  sent_by TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_bpa_remessas_comp ON bpa_remessas (clinic_id, competencia, versao);
-- Duas gerações ao mesmo tempo não repetem a versão (a rota também trava a competência).
CREATE UNIQUE INDEX IF NOT EXISTS idx_bpa_remessas_versao_unico ON bpa_remessas (clinic_id, competencia, versao) WHERE contract_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bpa_remessas_versao_contrato ON bpa_remessas (clinic_id, competencia, contract_id, versao) WHERE contract_id IS NOT NULL;

-- Dados do BPA de cada contrato com prefeitura: órgão de destino, município e o mapeamento dos
-- campos do BPA-I (o contrato em si mora em `contracts`).
CREATE TABLE IF NOT EXISTS bpa_contratos (
  contract_id TEXT PRIMARY KEY REFERENCES contracts(id) ON DELETE CASCADE,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  destino_nome TEXT NOT NULL DEFAULT '',
  destino_indicador TEXT NOT NULL DEFAULT 'M',
  municipio_ibge TEXT NOT NULL DEFAULT '',
  mapeamento_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bpa_contratos_clinic ON bpa_contratos (clinic_id);
