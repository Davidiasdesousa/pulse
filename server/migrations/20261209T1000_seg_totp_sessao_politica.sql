-- Frente SEG (porte do projeto original): segundo fator da equipe da clinica, bloqueio da sessao
-- por inatividade e politica de seguranca/visibilidade da clinica. Expand (D5): colunas novas com
-- padrao; a versao anterior nao le nem grava nenhuma delas. Idempotente.
--
-- users: TOTP (RFC 6238) da pessoa. O segredo fica cifrado no cofre (v2 com AAD preso ao id do
-- usuario, server/secrets.mjs); os codigos de recuperacao ficam so como HMAC com subchave do cofre.
-- totp_last_step so sobe: um codigo nao vale duas vezes.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_verified_at TEXT DEFAULT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step INTEGER DEFAULT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_recovery_hashes_json TEXT NOT NULL DEFAULT '[]';

-- sessions: sessao bloqueada (tela de bloqueio). Com locked_at, o servidor recusa tudo com 423
-- ate o desbloqueio com senha (e TOTP, se a pessoa tiver).
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS locked_at TEXT DEFAULT NULL;

-- clinics: bloqueio automatico por inatividade (minutos; 0 desliga), 2FA obrigatorio para quem
-- ve prontuario e escopo do profissional ('clinic' ve todos os pacientes, 'own' so os dele).
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS clinical_idle_timeout_min INTEGER NOT NULL DEFAULT 15;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS require_2fa_clinical INTEGER NOT NULL DEFAULT 0;
ALTER TABLE clinics ADD COLUMN IF NOT EXISTS professional_scope TEXT NOT NULL DEFAULT 'clinic';
