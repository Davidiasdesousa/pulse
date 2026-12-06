// Fixtures de clinica com conta (M6-T1: clinics.account_id e NOT NULL no Postgres).

/**
 * Insere uma clinica minima numa conta. Sem `accountId`, cria a conta `acc_<id>` (dono nulo;
 * use `definirDonoDaConta` depois de criar o usuario, por causa da FK users -> clinics).
 * @param {import("../../server/data/types.mjs").Db} db
 * @param {{id: string, slug?: string, name?: string, specialty?: string, accountId?: string, now?: string}} c
 * @returns {Promise<string>} id da conta
 */
export async function inserirClinica(db, { id, slug = id, name = id, specialty = "geral", accountId, now = new Date().toISOString() }) {
  const conta = accountId || `acc_${id}`;
  await db.run(
    "INSERT INTO accounts (id, name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?) ON CONFLICT (id) DO NOTHING",
    [conta, name, now, now],
  );
  await db.run(
    "INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at, account_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, slug, name, specialty, now, now, conta],
  );
  return conta;
}

/** Faz do usuario o dono da conta da clinica. */
export async function definirDonoDaConta(db, clinicId, userId) {
  await db.run("UPDATE accounts SET owner_user_id = ? WHERE id = (SELECT account_id FROM clinics WHERE id = ?)", [userId, clinicId]);
}
