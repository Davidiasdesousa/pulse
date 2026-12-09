-- Frente PRONT (porte do projeto original): documentos clinicos com selo e assinatura digital.
--
-- user_certificates: certificado A1 (PEM) por usuario e clinica. A chave privada fica SO em
-- key_pem_enc, cifrada pelo cofre (server/secrets.mjs, formato v2 com a chave da clinica e AAD);
-- nunca em claro e nunca na resposta da API. Revogar desativa (active = 0, revoked_at) sem apagar:
-- as assinaturas ja emitidas continuam verificaveis pelo certificado guardado no documento.
--
-- clinical_documents: selo SHA-256 do conteudo canonico da evolucao (receita, atestado, guia,
-- relatorio) e, com certificado, a assinatura (RSA/ECDSA/Ed25519) e o certificado usado. O codigo
-- de verificacao (verify_code, unico) abre a conferencia publica sem dado do paciente.
CREATE TABLE IF NOT EXISTS user_certificates (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'a1_pem',
  subject TEXT NOT NULL DEFAULT '',
  common_name TEXT NOT NULL DEFAULT '',
  issuer TEXT NOT NULL DEFAULT '',
  issuer_cn TEXT NOT NULL DEFAULT '',
  serial_number TEXT NOT NULL DEFAULT '',
  fingerprint256 TEXT NOT NULL DEFAULT '',
  valid_from TEXT NOT NULL DEFAULT '',
  valid_to TEXT NOT NULL DEFAULT '',
  is_icp_brasil INTEGER NOT NULL DEFAULT 0,
  signature_alg TEXT NOT NULL DEFAULT 'RSA-SHA256',
  cert_pem TEXT NOT NULL,
  key_pem_enc TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  revoked_at TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_certificates_user ON user_certificates (user_id, clinic_id, active);

CREATE TABLE IF NOT EXISTS clinical_documents (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  note_id TEXT NOT NULL REFERENCES clinical_notes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  verify_code TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  signer_name TEXT NOT NULL DEFAULT '',
  signer_registry TEXT NOT NULL DEFAULT '',
  icp_status TEXT NOT NULL DEFAULT 'pendente_icp_brasil',
  issued_at TEXT NOT NULL,
  canonical_payload TEXT NOT NULL DEFAULT '',
  signature_b64 TEXT NOT NULL DEFAULT '',
  signature_alg TEXT NOT NULL DEFAULT '',
  cert_id TEXT DEFAULT NULL REFERENCES user_certificates(id) ON DELETE SET NULL,
  cert_subject TEXT NOT NULL DEFAULT '',
  cert_issuer TEXT NOT NULL DEFAULT '',
  cert_serial TEXT NOT NULL DEFAULT '',
  cert_fingerprint256 TEXT NOT NULL DEFAULT '',
  cert_pem TEXT NOT NULL DEFAULT '',
  signed_at TEXT DEFAULT NULL,
  issued_by_user_id TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_clinical_documents_note ON clinical_documents (clinic_id, note_id, issued_at);
