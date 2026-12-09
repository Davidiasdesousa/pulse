// Máscaras brasileiras do front (src/lib/mascaras.ts), usadas em todos os campos de número.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  centavosDe,
  dinheiroDeCentavos,
  formataTelefone,
  mascaraCep,
  mascaraCns,
  mascaraCnpj,
  mascaraCpf,
  mascaraCpfCnpj,
  mascaraDinheiro,
  mascaraTelefone,
  telefoneValido,
} from "../src/lib/mascaras.ts";

test("telefone: máscara enquanto digita, celular e fixo", () => {
  assert.equal(mascaraTelefone(""), "");
  assert.equal(mascaraTelefone("2"), "(2");
  assert.equal(mascaraTelefone("27"), "(27");
  assert.equal(mascaraTelefone("279"), "(27) 9");
  assert.equal(mascaraTelefone("27998"), "(27) 998");
  assert.equal(mascaraTelefone("2799875"), "(27) 9987-5");
  assert.equal(mascaraTelefone("2732221234"), "(27) 3222-1234");
  assert.equal(mascaraTelefone("27998759669"), "(27) 99875-9669");
  assert.equal(mascaraTelefone("279987596691234"), "(27) 99875-9669");
  // Valor salvo com o país e texto colado com símbolos.
  assert.equal(mascaraTelefone("5527998759669"), "(27) 99875-9669");
  assert.equal(mascaraTelefone("+55 (27) 99875-9669"), "(27) 99875-9669");
});

test("telefone: validade e exibição", () => {
  assert.equal(telefoneValido("(27) 99875-9669"), true);
  assert.equal(telefoneValido("(27) 3222-1234"), true);
  assert.equal(telefoneValido("5527998759669"), true);
  assert.equal(telefoneValido("(27) 9987"), false);
  assert.equal(telefoneValido(""), false);
  assert.equal(formataTelefone("5527998759669"), "+55 (27) 99875-9669");
  assert.equal(formataTelefone("27998759669"), "+55 (27) 99875-9669");
  assert.equal(formataTelefone("552732221234"), "+55 (27) 3222-1234");
  assert.equal(formataTelefone("14155550100"), "+55 (14) 15555-0100");
  assert.equal(formataTelefone("4915112345678"), "+4915112345678");
  assert.equal(formataTelefone(""), "");
  assert.equal(formataTelefone(null), "");
});

test("documentos: CPF, CNPJ e CEP", () => {
  assert.equal(mascaraCpf("12345678901"), "123.456.789-01");
  assert.equal(mascaraCpf("1234"), "123.4");
  assert.equal(mascaraCpf("1234567"), "123.456.7");
  assert.equal(mascaraCpf("123.456.789-0199"), "123.456.789-01");
  assert.equal(mascaraCnpj("12345678000190"), "12.345.678/0001-90");
  assert.equal(mascaraCnpj("123456780"), "12.345.678/0");
  assert.equal(mascaraCpfCnpj("12345678901"), "123.456.789-01");
  assert.equal(mascaraCpfCnpj("123456789012"), "12.345.678/9012");
  assert.equal(mascaraCep("29100000"), "29100-000");
  assert.equal(mascaraCep("2910"), "2910");
});

test("dinheiro: vírgula decimal, ponto de milhar", () => {
  assert.equal(mascaraDinheiro(""), "");
  assert.equal(mascaraDinheiro("450"), "450");
  assert.equal(mascaraDinheiro("1234"), "1.234");
  assert.equal(mascaraDinheiro("1.234"), "1.234");
  // Apagar um dígito de "1.234" não vira decimal.
  assert.equal(mascaraDinheiro("1.23"), "123");
  assert.equal(mascaraDinheiro("1234,5"), "1.234,5");
  assert.equal(mascaraDinheiro("1.234,567"), "1.234,56");
  assert.equal(mascaraDinheiro(",5"), "0,5");
  assert.equal(mascaraDinheiro("0045"), "45");
  assert.equal(mascaraDinheiro("R$ 1.500,00"), "1.500,00");
  assert.equal(centavosDe("1.234,56"), 123456);
  assert.equal(centavosDe("450"), 45000);
  assert.equal(centavosDe("12,5"), 1250);
  assert.equal(centavosDe(""), 0);
  assert.equal(dinheiroDeCentavos(45000), "450,00");
  assert.equal(dinheiroDeCentavos(123456), "1.234,56");
  assert.equal(dinheiroDeCentavos(5), "0,05");
  assert.equal(dinheiroDeCentavos(0), "");
  assert.equal(dinheiroDeCentavos(0, { zeroVazio: false }), "0,00");
  assert.equal(centavosDe(dinheiroDeCentavos(987654321)), 987654321);
});

test("CNS (frente PRONT): 15 digitos em grupos de 3-4-4-4, colado ou digitado", () => {
  assert.equal(mascaraCns(""), "");
  assert.equal(mascaraCns("70"), "70");
  assert.equal(mascaraCns("7000"), "700 0");
  assert.equal(mascaraCns("70000123"), "700 0012 3");
  assert.equal(mascaraCns("700001234567894"), "700 0012 3456 7894");
  assert.equal(mascaraCns("700.0012.3456.7894-99"), "700 0012 3456 7894");
});
