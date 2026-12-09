/**
 * Cartao Nacional de Saude (CNS). Modulo da frente PRONT; a frente SUS (BPA, dados do
 * profissional) importa daqui.
 *
 * - normalizeCns: formato para o cadastro do paciente. So confere os 15 digitos (aceita espaco,
 *   ponto e hifen); a existencia e a validade cadastral se confirmam no CADSUS. Devolve "" para
 *   vazio e null para formato invalido.
 * - validCns: digito verificador oficial (soma ponderada de 15 a 1, modulo 11), para o BPA e o
 *   cadastro do profissional.
 */
export function normalizeCns(value) {
  if (typeof value !== "string") return null;
  const cns = value.trim().replace(/[ .-]/g, "");
  if (!cns) return "";
  return /^\d{15}$/.test(cns) && !/^0+$/.test(cns) ? cns : null;
}

/** CNS com digito verificador valido (15 digitos, nao todos iguais, soma ponderada % 11 === 0). */
export function validCns(value) {
  const v = String(value ?? "");
  return /^\d{15}$/.test(v) && !/^(\d)\1{14}$/.test(v)
    && [...v].reduce((sum, digit, index) => sum + Number(digit) * (15 - index), 0) % 11 === 0;
}
