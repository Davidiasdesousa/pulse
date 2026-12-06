-- M8: dominios proprios das clinicas (spec §5, D14). Expand puro (D5): so tabela nova.
-- O dominio e a chave (um dominio pertence a uma clinica so). `pending` ate a verificacao do
-- TXT `_pulso.<dominio>` = verification_token; `active` depois dela (so entao o host serve o
-- site e o Traefik ganha o router, M8-T3). Tipos no mapa D4 (datas ISO em TEXT).
CREATE TABLE IF NOT EXISTS clinic_domains (
  domain TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active')),
  verification_token TEXT NOT NULL,
  verified_at TEXT DEFAULT NULL,
  last_check_at TEXT DEFAULT NULL,
  last_error TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clinic_domains_clinic ON clinic_domains(clinic_id, status);
CREATE INDEX IF NOT EXISTS idx_clinic_domains_status ON clinic_domains(status);
