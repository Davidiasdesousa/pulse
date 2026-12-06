-- Revisao de seguranca da M8 (I-2): dominio so ativa provando o TXT E o roteamento ate a
-- plataforma, e so entra nos links depois que o Traefik tem o router.
--
-- http_proof: segredo por linha (nunca mostrado a clinica). O app serve em
--   GET http://<dominio>/.well-known/pulso/<verification_token> so para o Host desse dominio; o
--   verify busca e compara. So quem roteia o dominio ate a plataforma devolve o valor certo.
-- routed_at: marcado pelo domains.sync (worker) depois de gravar o YAML com o router do dominio.
--   publicOriginFor so usa dominio ativo com routed_at; ate la, <slug>.<raiz>.
-- check_failures: falhas seguidas da reverificacao do cron; na 3a, o dominio volta a pending,
--   sai do YAML e dos links.
ALTER TABLE clinic_domains ADD COLUMN IF NOT EXISTS http_proof TEXT DEFAULT NULL;
ALTER TABLE clinic_domains ADD COLUMN IF NOT EXISTS routed_at TEXT DEFAULT NULL;
ALTER TABLE clinic_domains ADD COLUMN IF NOT EXISTS check_failures INTEGER NOT NULL DEFAULT 0;
UPDATE clinic_domains SET http_proof = md5(random()::text || domain || clinic_id) WHERE http_proof IS NULL;
