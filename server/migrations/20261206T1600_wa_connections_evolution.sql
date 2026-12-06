-- M5-T2/T3: WhatsApp gerenciado (Evolution API da plataforma, provedor evolution_managed).
-- managed_token_hash: sha256 (hex) do token do webhook da instancia pulso_<clinica>; o token em
--   si so existe na URL cadastrada na Evolution (segredo: nao fica legivel no banco).
-- managed_state: open | close | connecting (CONNECTION_UPDATE); managed_qr: QR atual (data URL,
--   QRCODE_UPDATED ou /instance/connect), some quando abre; managed_user: numero conectado (JSON);
--   managed_error: ultimo motivo de queda/erro para a tela.
ALTER TABLE wa_connections ADD COLUMN managed_token_hash TEXT;
ALTER TABLE wa_connections ADD COLUMN managed_state TEXT;
ALTER TABLE wa_connections ADD COLUMN managed_state_at TEXT;
ALTER TABLE wa_connections ADD COLUMN managed_qr TEXT;
ALTER TABLE wa_connections ADD COLUMN managed_qr_at TEXT;
ALTER TABLE wa_connections ADD COLUMN managed_user TEXT;
ALTER TABLE wa_connections ADD COLUMN managed_error TEXT;
