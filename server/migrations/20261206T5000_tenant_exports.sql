-- M10-T3: exportacao total da clinica (LGPD, DUVIDAS Q16). Expand puro (D5): so tabela nova.
-- Uma linha por pacote (uma clinica). `clinic_id` sem FK de proposito: o registro de que a
-- exportacao foi gerada e entregue sobrevive ao purge da clinica (M10-T4). O pacote fica no
-- storage em `clinics/<clinic_id>/exports/<id>.zip`; o link assinado vale ate `expires_at` (72 h).
-- Status: pending (na fila) -> ready (pacote gravado) | failed (erro, a fila tenta de novo);
-- purged (o pacote saiu junto com a clinica). Tipos no mapa D4 (datas ISO em TEXT).
CREATE TABLE IF NOT EXISTS tenant_exports (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  clinic_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed', 'purged')),
  origin TEXT NOT NULL CHECK (origin IN ('owner', 'platform', 'offboarding')),
  requested_by TEXT DEFAULT NULL,
  reason TEXT NOT NULL DEFAULT '',
  storage_key TEXT DEFAULT NULL,
  size_bytes BIGINT DEFAULT NULL,
  sha256 TEXT DEFAULT NULL,
  summary_json TEXT NOT NULL DEFAULT '{}',
  error TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  ready_at TEXT DEFAULT NULL,
  expires_at TEXT DEFAULT NULL,
  notified_at TEXT DEFAULT NULL,
  downloads INTEGER NOT NULL DEFAULT 0,
  last_download_at TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_tenant_exports_account ON tenant_exports(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tenant_exports_clinic ON tenant_exports(clinic_id, status);
