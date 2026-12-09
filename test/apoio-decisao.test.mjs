// Frente PRONT (porte do projeto original): apoio a decisao clinica sem servidor.
// NEWS2 (src/lib/news2.mjs), alertas de prescricao (src/lib/cds-farmaco.ts), catalogo DCB e
// receita controlada (server/dcb.mjs) e CIAP-2 (server/interoperabilidade.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreNews2 } from "../src/lib/news2.mjs";
import { checkPrescriptionCds } from "../src/lib/cds-farmaco.ts";
import { evaluateControlledPrescription, searchDcbCatalog } from "../server/dcb.mjs";
import { isValidCiap2, searchCiap2 } from "../server/interoperabilidade.mjs";

test("NEWS2: limites da tabela, Escala 2, oxigenio suplementar e dados incompletos", () => {
  const c = { respiratoryRate: 16, oxygenSaturation: 97, saturationScale: 1, oxygenStatus: "air", systolicBloodPressure: 120, pulse: 70, temperature: 37, consciousness: "alert" };
  assert.equal(scoreNews2(c).total, 0);
  assert.equal(scoreNews2({ ...c, respiratoryRate: 8 }).scores.respiratoryRate, 3);
  assert.equal(scoreNews2({ ...c, respiratoryRate: 9 }).scores.respiratoryRate, 1);
  assert.equal(scoreNews2({ ...c, respiratoryRate: 21 }).scores.respiratoryRate, 2);
  assert.equal(scoreNews2({ ...c, oxygenSaturation: 91 }).scores.oxygenSaturation, 3);
  assert.equal(scoreNews2({ ...c, oxygenSaturation: 94 }).scores.oxygenSaturation, 1);
  assert.equal(scoreNews2({ ...c, systolicBloodPressure: 90 }).scores.systolicBloodPressure, 3);
  assert.equal(scoreNews2({ ...c, systolicBloodPressure: 91 }).scores.systolicBloodPressure, 2);
  assert.equal(scoreNews2({ ...c, systolicBloodPressure: 101 }).scores.systolicBloodPressure, 1);
  assert.equal(scoreNews2({ ...c, systolicBloodPressure: 220 }).scores.systolicBloodPressure, 3);
  assert.equal(scoreNews2({ ...c, pulse: 131 }).scores.pulse, 3);
  assert.equal(scoreNews2({ ...c, pulse: 41 }).scores.pulse, 1);
  assert.equal(scoreNews2({ ...c, temperature: 35 }).scores.temperature, 3);
  assert.equal(scoreNews2({ ...c, temperature: 35.1 }).scores.temperature, 1);
  assert.equal(scoreNews2({ ...c, temperature: 38.1 }).scores.temperature, 1);
  assert.equal(scoreNews2({ ...c, temperature: 39.1 }).scores.temperature, 2);
  assert.equal(scoreNews2({ ...c, saturationScale: 2, oxygenSaturation: 95 }).scores.oxygenSaturation, 0);
  assert.equal(scoreNews2({ ...c, saturationScale: 2, oxygenSaturation: 84 }).scores.oxygenSaturation, 2);
  assert.equal(scoreNews2({ ...c, saturationScale: 2, oxygenSaturation: 86 }).scores.oxygenSaturation, 1);
  const o2 = scoreNews2({ ...c, saturationScale: 2, oxygenSaturation: 95, oxygenStatus: "oxygen" });
  assert.equal(o2.scores.oxygenSaturation, 2);
  assert.equal(o2.scores.oxygenTherapy, 2);
  assert.equal(scoreNews2({ ...c, saturationScale: 2, oxygenSaturation: 97, oxygenStatus: "oxygen" }).scores.oxygenSaturation, 3);
  assert.equal(scoreNews2({ ...c, oxygenStatus: "oxygen" }).total, 2);
  const incompleto = scoreNews2({ ...c, consciousness: null });
  assert.equal(incompleto.total, null);
  assert.equal(incompleto.complete, false);
  assert.deepEqual(incompleto.missing, ["consciência"]);
});

const item = (drug, extra = {}) => ({ drug, dosage: "", instructions: "", ...extra });

test("CDS: alergia cruzada bloqueia, interacao grave e QTc longo alertam, talonario A/B cobrado", () => {
  const alergia = checkPrescriptionCds([item("Amoxicilina 500 mg")], "Penicilina", "");
  assert.ok(alergia.some((a) => a.severity === "hard" && /ALERGIA/.test(a.title)), JSON.stringify(alergia));
  assert.equal(checkPrescriptionCds([item("Amoxicilina 500 mg")], "Nega alergias", "").length, 0);
  const interacao = checkPrescriptionCds([item("Ibuprofeno 600 mg")], "", "Varfarina 5 mg");
  assert.ok(interacao.some((a) => a.severity === "hard" && /Anticoagulante/.test(a.title)));
  const qt = checkPrescriptionCds([item("Amiodarona 200 mg")], "", "", 480);
  assert.ok(qt.some((a) => /QTc/.test(a.title)));
  const talonario = checkPrescriptionCds([item("Clonazepam", { prescriptionType: "notificacao_b" }), item("Dipirona")], "", "");
  assert.ok(talonario.some((a) => a.id === "reg-mistura-notificacao"));
  assert.ok(talonario.some((a) => /Notificação de Receita B/.test(a.title)));
});

test("DCB: busca por sinonimo comercial e receita controlada exige talonario, endereco e registro", () => {
  assert.equal(searchDcbCatalog("rivotril")[0].dcbCode, "02581");
  assert.equal(searchDcbCatalog("amoxil")[0].prescriptionType, "antimicrobiano");
  assert.ok(searchDcbCatalog("").length > 0);
  const r = evaluateControlledPrescription([{ prescriptionType: "notificacao_b" }, { prescriptionType: "simples" }], {});
  assert.equal(r.primaryType, "notificacao_b");
  for (const f of ["notificationNumber", "patientAddress", "signerRegistry", "clinicAddress"]) assert.ok(r.missingFields.includes(f), f);
  assert.equal(evaluateControlledPrescription([{ prescriptionType: "simples" }]).primaryType, "simples");
});

test("CIAP-2: codigo valido e busca por codigo, nome e capitulo (sem acento)", () => {
  assert.ok(isValidCiap2("k86"));
  assert.ok(!isValidCiap2("K8"));
  assert.ok(searchCiap2("hipertensao").some((i) => i.code === "K86"));
  assert.ok(searchCiap2("R05").some((i) => i.code === "R05"));
  assert.equal(searchCiap2("", 5).length, 5);
});
