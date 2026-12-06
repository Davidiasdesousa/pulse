-- M11a: pacote de exportacao vencido. A limpeza de hora em hora apaga o ZIP do storage depois do
-- link (72 h) + margem e marca a linha `expired` (o registro de que a exportacao foi entregue
-- fica). Expand (D5): so amplia o CHECK; a versao anterior nunca grava o valor novo. Idempotente.
ALTER TABLE tenant_exports DROP CONSTRAINT IF EXISTS tenant_exports_status_check;
ALTER TABLE tenant_exports ADD CONSTRAINT tenant_exports_status_check
  CHECK (status IN ('pending', 'ready', 'failed', 'purged', 'expired'));
