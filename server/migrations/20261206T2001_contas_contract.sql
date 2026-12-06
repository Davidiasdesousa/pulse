-- M6-T1 (contract): toda clinica pertence a uma conta. Repete o backfill (clinicas criadas
-- por uma API antiga depois da expand), entao fecha a coluna com NOT NULL e FK. Idempotente.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'pulso_backfill_accounts') THEN
    PERFORM pulso_backfill_accounts();
  END IF;
END $$;
DROP FUNCTION IF EXISTS pulso_backfill_accounts();

ALTER TABLE clinics ALTER COLUMN account_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'clinics_account_id_fkey') THEN
    ALTER TABLE clinics ADD CONSTRAINT clinics_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id);
  END IF;
END $$;
