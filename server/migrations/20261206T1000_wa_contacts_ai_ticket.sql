-- M3-T3 (spec D8): estado da IA que morava em Maps do processo (ai.mjs) vai para o banco, para
-- valer entre instancias da API e sobreviver a restart.
-- ai_ticket: cada mensagem recebida (ou resposta humana) incrementa; o job ai.reply so responde
-- se o ticket dele ainda e o atual (debounce).
-- last_away_at: ultimo aviso automatico de "fora do horario" (no maximo um por hora).
ALTER TABLE wa_contacts ADD COLUMN ai_ticket INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wa_contacts ADD COLUMN last_away_at TEXT;
