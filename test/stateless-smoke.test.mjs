// M3-T9: prova de API sem estado (scripts/stateless-smoke.mjs) dentro da suíte: 2 APIs + 1 worker
// no mesmo Postgres. Sem PULSO_TEST_DATABASE_URL não há o que provar (SQLite é uma instância só).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runStatelessSmoke } from "../scripts/stateless-smoke.mjs";
import { CORRIDA_PG, PG_SKIP, criarBancoDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-stateless-t-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
let banco = null;
after(async () => {
  if (banco) await banco.apagar().catch(() => {});
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("API sem estado: login, 50 requisições alternando instâncias, job pelo worker e reserva concorrente", { skip: PG_SKIP }, async (t) => {
  banco = await criarBancoDeTeste();
  const r = await runStatelessSmoke({ databaseUrl: banco.url, log: {} });
  assert.deepEqual(r.erros, []);
  assert.equal(r.requisicoes, 50);
  // Pasta DATASUS vazia: o worker processou o job e a outra API leu o resultado (falha esperada).
  assert.equal(r.job?.status, "failed");
  assert.match(r.job.error, /Nenhum pacote BDSIA local/);
  // A trava da agenda no Postgres vem da M2-T5 (branch saas/m2); até a integração, corrida aberta.
  await t.test("reserva concorrente nas duas instâncias: 1 aceita", CORRIDA_PG, () => {
    assert.equal(r.reservas, 1, `aceitas: ${r.reservas}`);
    assert.equal(r.conflitos, 1);
    assert.equal(r.reservasNoBanco, 1);
  });
});
