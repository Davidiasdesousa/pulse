-- Frente PRONT (porte do projeto original): evolucao com status, emenda e atendimento.
-- - status: 'draft' (rascunho editavel) ou 'finalized' (imutavel no prontuario). Toda evolucao que
--   ja existia passa a valer como finalizada (padrao da coluna), como no original.
-- - signed_at / signed_by_registry: legado do original (assinatura textual); a assinatura digital
--   de verdade mora em clinical_documents (migracao 2100).
-- - finalized_at / finalized_by_user_id: quando e quem finalizou.
-- - parent_note_id / amendment_reason: adendo ou retificacao (note_type 'amendment') pendurado na
--   evolucao original, que nao muda.
-- - encounter_at / encounter_modality ('presencial' | 'telemedicina') e a ciencia do teleatendimento.
-- - ciap2_code / ciap2_label: CIAP-2 (Atencao Primaria), ao lado do CID-10.
-- Expand (D5): colunas novas com padrao; a versao anterior nao le nem grava. Idempotente.
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'finalized';
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS signed_at TEXT DEFAULT NULL;
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS signed_by_registry TEXT NOT NULL DEFAULT '';
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS finalized_at TEXT DEFAULT NULL;
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS finalized_by_user_id TEXT DEFAULT NULL;
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS parent_note_id TEXT DEFAULT NULL REFERENCES clinical_notes(id) ON DELETE SET NULL;
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS amendment_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS encounter_at TEXT DEFAULT NULL;
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS encounter_modality TEXT DEFAULT NULL;
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS telemedicine_acknowledged_at TEXT DEFAULT NULL;
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS ciap2_code TEXT NOT NULL DEFAULT '';
ALTER TABLE clinical_notes ADD COLUMN IF NOT EXISTS ciap2_label TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_clinical_notes_parent ON clinical_notes (parent_note_id);
