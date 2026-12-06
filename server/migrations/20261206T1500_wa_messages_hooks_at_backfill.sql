-- Revisao do M4 (nit): mensagens gravadas antes da coluna hooks_at (20261206T1300) ficaram com
-- NULL, e a retentativa do wa.inbound refaria os ganchos delas. Marca todas como feitas.
UPDATE wa_messages SET hooks_at = created_at WHERE hooks_at IS NULL;
