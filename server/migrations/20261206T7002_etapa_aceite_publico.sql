-- DUVIDAS Q31 (resolvida na revisao M11): o aceite de proposta pelo link publico gravava a etapa
-- 'active_patient', que nao existe no funil (o paciente sumia das colunas do CRM). O codigo agora
-- usa 'em_tratamento', como o aceite pelo painel; aqui os registros antigos passam para a mesma
-- etapa, inclusive as passagens do historico (campos "stage" e "from"). Migracao de dados,
-- idempotente: rodar de novo nao acha mais nada.
UPDATE patients SET stage = 'em_tratamento' WHERE stage = 'active_patient';
UPDATE patients
SET stage_history_json = regexp_replace(stage_history_json, '"(stage|from)"(\s*):(\s*)"active_patient"', '"\1"\2:\3"em_tratamento"', 'g')
WHERE stage_history_json LIKE '%active_patient%';
