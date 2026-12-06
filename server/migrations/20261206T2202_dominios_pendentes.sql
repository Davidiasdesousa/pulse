-- Revisao de seguranca da M8 (I-1): dominio pendente nao bloqueia o dono.
--
-- Antes o dominio era a chave: quem cadastrasse primeiro (sem provar nada) segurava o nome e o
-- dono real recebia DOMAIN_TAKEN. Agora a chave e (domain, clinic_id): varias clinicas podem ter
-- o mesmo nome pendente, e so um ativo por dominio (indice unico parcial). O primeiro a verificar
-- vence (trava consultiva 'clinic-domain' por dominio e reconferencia na tx do verify).
-- pending_since: inicio da pendencia; pendente expira em 7 dias (housekeeping do domains.sync).
-- A tabela nasceu nesta mesma branch (M8-T1) e ainda nao foi para producao.
ALTER TABLE clinic_domains DROP CONSTRAINT IF EXISTS clinic_domains_pkey;
ALTER TABLE clinic_domains ADD CONSTRAINT clinic_domains_pkey PRIMARY KEY (domain, clinic_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_clinic_domains_ativo ON clinic_domains(domain) WHERE status = 'active';
ALTER TABLE clinic_domains ADD COLUMN IF NOT EXISTS pending_since TEXT DEFAULT NULL;
UPDATE clinic_domains SET pending_since = created_at WHERE status = 'pending' AND pending_since IS NULL;
CREATE INDEX IF NOT EXISTS idx_clinic_domains_pendente ON clinic_domains(pending_since) WHERE status = 'pending';
