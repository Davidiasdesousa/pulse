// [integracao] SIGTAP x CBO na evolucao (validateNoteSigtapCbo do original), sem 503 sem a base SUS.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { closeSusDatabase, ensureSusSchema } from "../server/datasus.mjs";
import { validateNoteSigtapCbo } from "../server/cbo.mjs";

function baseSusDeTeste() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sus-cbo-"));
  const arquivo = path.join(dir, "sus.sqlite");
  const db = new DatabaseSync(arquivo);
  ensureSusSchema(db);
  const ins = db.prepare(`INSERT INTO sus_procedimentos (competencia, codigo, codigo9, dv, descricao, descricao_norm, valor_amb_cents)
                          VALUES ('202611', ?, ?, ?, ?, ?, 1000)`);
  // Consulta medica (so CBO de medico) e um procedimento sem restricao de CBO.
  ins.run("0301010064", "030101006", "4", "CONSULTA MEDICA EM ATENCAO PRIMARIA", "consulta medica em atencao primaria");
  ins.run("0101010010", "010101001", "0", "ATIVIDADE EDUCATIVA", "atividade educativa");
  db.prepare("INSERT INTO sus_pacbo (competencia, codigo9, cbo) VALUES ('202611', '030101006', '225125')").run();
  db.close();
  return { dir, arquivo };
}

test("SIGTAP x CBO: CBO fora da lista do procedimento da 422 CBO_PROCEDURE_MISMATCH", () => {
  const { dir, arquivo } = baseSusDeTeste();
  try {
    const falha = validateNoteSigtapCbo("0301010064", { cbo_code: "223208" }, arquivo);
    assert.equal(falha?.status, 422);
    assert.equal(falha.body.code, "CBO_PROCEDURE_MISMATCH");
    assert.equal(validateNoteSigtapCbo("0301010064", { cbo_code: "225125" }, arquivo), null, "CBO aceito passa");
    assert.equal(validateNoteSigtapCbo("0101010010", { cbo_code: "223208" }, arquivo), null, "procedimento sem restricao passa");
  } finally {
    closeSusDatabase(arquivo);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SIGTAP x CBO: sem base SUS, sem CBO ou sem SIGTAP nao valida (nunca 503)", () => {
  const inexistente = path.join(os.tmpdir(), `sus-ausente-${process.pid}.sqlite`);
  assert.equal(validateNoteSigtapCbo("0301010064", { cbo_code: "223208" }, inexistente), null);
  assert.equal(fs.existsSync(inexistente), false, "nao cria a base SUS pela API");
  const { dir, arquivo } = baseSusDeTeste();
  try {
    assert.equal(validateNoteSigtapCbo("0301010064", { cbo_code: "" }, arquivo), null, "cadastro antigo sem CBO nao trava");
    assert.equal(validateNoteSigtapCbo("0301010064", null, arquivo), null, "evolucao sem profissional nao trava");
    assert.equal(validateNoteSigtapCbo("", { cbo_code: "223208" }, arquivo), null);
  } finally {
    closeSusDatabase(arquivo);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
