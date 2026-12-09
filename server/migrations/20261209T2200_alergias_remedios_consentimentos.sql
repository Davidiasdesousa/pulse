-- Frente PRONT (porte do projeto original): lista clinica estruturada e LGPD na ficha.
--
-- patient_allergies / patient_medications: alergias e remedios em uso, um por linha, com
-- proveniencia (quem registrou, registro no conselho, origem) e verificacao. Os campos de texto
-- patients.allergies / patients.medications seguem como resumo do que esta ativo (a fila, a
-- triagem e o redator clinico ja leem deles).
--
-- patient_consents: historico append-only de consentimento, ciencia ou revogacao (LGPD), por
-- categoria; o vigente e o registro mais novo de cada categoria.
--
-- break_glass_access: acesso de emergencia a um paciente fora da carteira do profissional, com
-- justificativa e prazo (ate 24 h), sempre auditado.
CREATE TABLE IF NOT EXISTS patient_allergies (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  substance TEXT NOT NULL,
  reaction TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL DEFAULT 'moderada',
  status TEXT NOT NULL DEFAULT 'ativo',
  source TEXT NOT NULL DEFAULT 'profissional',
  recorded_by TEXT NOT NULL DEFAULT '',
  recorded_registry TEXT NOT NULL DEFAULT '',
  verified_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_patient_allergies_patient ON patient_allergies (clinic_id, patient_id, status);

CREATE TABLE IF NOT EXISTS patient_medications (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  dosage TEXT NOT NULL DEFAULT '',
  frequency TEXT NOT NULL DEFAULT '',
  route TEXT NOT NULL DEFAULT 'VO',
  status TEXT NOT NULL DEFAULT 'ativo',
  source TEXT NOT NULL DEFAULT 'profissional',
  recorded_by TEXT NOT NULL DEFAULT '',
  recorded_registry TEXT NOT NULL DEFAULT '',
  verified_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_patient_medications_patient ON patient_medications (clinic_id, patient_id, status);

CREATE TABLE IF NOT EXISTS patient_consents (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  term_version TEXT NOT NULL DEFAULT '1.0',
  legal_basis TEXT NOT NULL DEFAULT 'consent',
  scope_detail TEXT NOT NULL DEFAULT '',
  guardian_name TEXT NOT NULL DEFAULT '',
  guardian_document TEXT NOT NULL DEFAULT '',
  evidence_channel TEXT NOT NULL DEFAULT 'presencial',
  recorded_by TEXT NOT NULL DEFAULT '',
  recorded_at TEXT NOT NULL,
  revocation_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_patient_consents_lookup ON patient_consents (clinic_id, patient_id, recorded_at);

CREATE TABLE IF NOT EXISTS break_glass_access (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  professional_id TEXT DEFAULT NULL,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_break_glass_lookup ON break_glass_access (clinic_id, user_id, patient_id, expires_at);
