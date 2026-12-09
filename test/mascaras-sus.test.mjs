// [upstream-sus] Máscaras e validações dos documentos do SUS (src/lib/mascaras.ts): CNS, CPF,
// CNES e INE, usadas no cadastro do profissional e no BPA automático.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cnsValido, cpfValido, mascaraCnes, mascaraCns, mascaraIne } from "../src/lib/mascaras.ts";

test("CNS: máscara 000 0000 0000 0000 e dígito verificador", () => {
  assert.equal(mascaraCns("700001234560008"), "700 0012 3456 0008");
  assert.equal(mascaraCns("700 0012 3456 0008 99"), "700 0012 3456 0008");
  assert.equal(cnsValido("700 0012 3456 0008"), true);
  assert.equal(cnsValido("700001234567890"), false);
  assert.equal(cnsValido("000000000000000"), false);
  assert.equal(cnsValido("70000123456"), false);
});

test("CPF: validade pelos dígitos verificadores", () => {
  assert.equal(cpfValido("529.982.247-25"), true);
  assert.equal(cpfValido("529.982.247-24"), false);
  assert.equal(cpfValido("111.111.111-11"), false);
});

test("CNES e INE: só os dígitos, no tamanho certo", () => {
  assert.equal(mascaraCnes("2.077.485-9"), "2077485");
  assert.equal(mascaraCnes("abc"), "");
  assert.equal(mascaraIne("0001 2345 67 8"), "0001234567");
});
