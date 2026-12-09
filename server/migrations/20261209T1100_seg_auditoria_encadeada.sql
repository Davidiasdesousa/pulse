-- Frente SEG: trilha de auditoria encadeada (hash SHA-256 de cada linha com o da anterior).
-- No fork multi-tenant a cadeia e POR CLINICA (clinic_id; linhas sem clinica formam a cadeia ''),
-- com trava consultiva `audit-seq:<clinica>` na gravacao: varias instancias da API nao repetem o
-- numero, e uma clinica nao espera a outra. A verificacao de uma clinica so le as linhas dela.
-- Linhas anteriores a esta migracao ficam com seq NULL (fora da cadeia, contadas a parte).
-- Expand (D5). Idempotente.
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS seq INTEGER DEFAULT NULL;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS prev_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS entry_hash TEXT NOT NULL DEFAULT '';

-- Um numero por posicao da cadeia (e o indice que acha a cabeca da cadeia: ORDER BY seq DESC).
-- A consulta da trilha pela gestao usa o idx_audit_log_clinic (clinic_id, created_at) da baseline.
CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_log_cadeia ON audit_log ((COALESCE(clinic_id, '')), seq) WHERE seq IS NOT NULL;

-- Linha gravada nao muda: UPDATE no audit_log e recusado no banco. DELETE continua (o purge da
-- LGPD apaga a trilha inteira da clinica, que some com a cadeia dela).
CREATE OR REPLACE FUNCTION audit_log_imutavel() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AUDIT_LOG_IMMUTABLE: registros de auditoria nao podem ser alterados';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_log_no_update ON audit_log;
CREATE TRIGGER trg_audit_log_no_update BEFORE UPDATE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_imutavel();
