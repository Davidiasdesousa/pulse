-- Revisao do M3b (menor 1): marca quando os ganchos (distribuicao, IA, regra automatica) de uma
-- mensagem recebida terminaram. A retentativa do wa.inbound so refaz os ganchos de mensagem sem
-- a marca: a resposta de palavra-chave ou boas-vindas nao sai duas vezes.
ALTER TABLE wa_messages ADD COLUMN hooks_at TEXT;
