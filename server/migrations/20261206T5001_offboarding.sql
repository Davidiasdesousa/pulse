-- M10-T4: offboarding da conta cancelada (DUVIDAS Q7 e Q16). Expand puro (D5): colunas novas.
-- purge_started_at: o purge real comecou (a conta nao pode mais ser reativada nem exportar; o
--   storage ja pode ter sido apagado). purged_at: linhas das clinicas e objetos do storage
--   apagados; fica a conta (registro minimo de faturamento), as assinaturas, os eventos de
--   cobranca sem payload, o registro das exportacoes e a platform_audit.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS purge_started_at TEXT DEFAULT NULL;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS purged_at TEXT DEFAULT NULL;
