// M11a: pacote de exportacao vencido sai do storage. A limpeza de hora em hora (housekeeping)
// apaga o ZIP depois do link (72 h) + 24 h de margem e marca a linha `expired`; o registro da
// exportacao fica, e o purge continua contando a exportacao entregue.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MARGEM_APAGAR_PACOTE_MS, VALIDADE_LINK_MS, apagarPacotesVencidos } from "../server/lgpd/exportacao.mjs";
import { createJobs } from "../server/jobs/boss.mjs";
import { createHousekeepingHandler } from "../server/jobs/handlers/housekeeping.mjs";
import { createLocalStorage, storageKey } from "../server/storage/index.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";

const HORA = 3600 * 1000;

async function pacote(db, storage, { id, clinicId, accountId, status = "ready", prontoEm, comArquivo = true }) {
  const chave = storageKey(clinicId, "exports", `${id}.zip`);
  if (comArquivo) await storage.put(chave, Buffer.from(`PK ${id}`), { contentType: "application/zip" });
  const pronto = new Date(prontoEm).toISOString();
  await db.run(
    `INSERT INTO tenant_exports (id, account_id, clinic_id, status, origin, storage_key, created_at, ready_at, expires_at)
     VALUES (?, ?, ?, ?, 'owner', ?, ?, ?, ?)`,
    [id, accountId, clinicId, status, chave, pronto, pronto, new Date(prontoEm + VALIDADE_LINK_MS).toISOString()],
  );
  return chave;
}

const existe = (dir, chave) => fs.existsSync(path.join(dir, chave));

test("margem de 24 h depois do link de 72 h", () => {
  assert.equal(MARGEM_APAGAR_PACOTE_MS, 24 * HORA);
});

test("housekeeping apaga o pacote vencido + margem, marca expired e deixa o resto", async () => {
  const banco = await criarDbDeTeste();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-exp-venc-"));
  // O housekeeping consulta o pgboss.job (envios presos): a fila de verdade cria o schema.
  const jobs = await createJobs({ databaseUrl: banco.url, consume: false });
  try {
    const db = banco.db;
    const storage = createLocalStorage({ dir });
    const agora = Date.parse("2030-06-10T12:00:00.000Z");
    const conta = await inserirClinica(db, { id: "cli_ven" });
    const limite = VALIDADE_LINK_MS + MARGEM_APAGAR_PACOTE_MS;
    // Vencido ha mais que a margem: sai.
    const velho = await pacote(db, storage, { id: "exp_velho", clinicId: "cli_ven", accountId: conta, prontoEm: agora - limite - HORA });
    // Link vencido, mas ainda dentro da margem: fica.
    const naMargem = await pacote(db, storage, { id: "exp_margem", clinicId: "cli_ven", accountId: conta, prontoEm: agora - VALIDADE_LINK_MS - HORA });
    // Link valendo: fica.
    const novo = await pacote(db, storage, { id: "exp_novo", clinicId: "cli_ven", accountId: conta, prontoEm: agora - HORA });
    // Vencido sem o arquivo (apagado antes, ou a marcacao falhou na hora anterior): so marca.
    await pacote(db, storage, { id: "exp_sem_arquivo", clinicId: "cli_ven", accountId: conta, prontoEm: agora - limite - 2 * HORA, comArquivo: false });
    // Outro status nao e tocado.
    await pacote(db, storage, { id: "exp_purged", clinicId: "cli_ven", accountId: conta, status: "purged", prontoEm: agora - limite - HORA, comArquivo: false });

    const r = await createHousekeepingHandler({ db, storage, log: {} }, { agora: () => agora })();
    assert.equal(r.exportacoes_vencidas, 2);
    const estado = Object.fromEntries((await db.all("SELECT id, status, storage_key FROM tenant_exports")).map((x) => [x.id, x]));
    assert.deepEqual(estado.exp_velho, { id: "exp_velho", status: "expired", storage_key: null });
    assert.deepEqual(estado.exp_sem_arquivo, { id: "exp_sem_arquivo", status: "expired", storage_key: null });
    assert.equal(estado.exp_margem.status, "ready");
    assert.equal(estado.exp_novo.status, "ready");
    assert.equal(estado.exp_purged.status, "purged");
    assert.equal(existe(dir, velho), false);
    assert.equal(existe(dir, naMargem), true);
    assert.equal(existe(dir, novo), true);

    // Segunda vez: nada a fazer.
    assert.deepEqual(await apagarPacotesVencidos(db, storage, { agora, log: {} }), { apagados: 0, falhas: 0 });

    // Storage fora do ar: a linha fica ready para a proxima hora.
    const depois = agora + 2 * 24 * HORA;
    const quebrado = { del: async () => { throw new Error("storage fora"); } };
    assert.deepEqual(await apagarPacotesVencidos(db, quebrado, { agora: depois, log: {} }), { apagados: 0, falhas: 1 });
    assert.equal((await db.one("SELECT status FROM tenant_exports WHERE id = 'exp_margem'")).status, "ready");
    assert.deepEqual(await apagarPacotesVencidos(db, storage, { agora: depois, log: {} }), { apagados: 1, falhas: 0 });
    assert.equal(existe(dir, naMargem), false);

    // Sem storage (papel que nao tem), o housekeeping nao tenta.
    const semStorage = await createHousekeepingHandler({ db, log: {} }, { agora: () => agora })();
    assert.equal(semStorage.exportacoes_vencidas, undefined);
  } finally {
    await jobs.stop();
    await banco.drop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
