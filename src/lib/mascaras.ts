// Máscaras e formatos brasileiros, iguais em todo o sistema (telefone, CPF, CNPJ, CEP, dinheiro).
// As funções `mascara*` recebem o que a pessoa digitou e devolvem o texto formatado para o campo;
// o servidor guarda só os dígitos (ex.: normalizePhoneDigits), então o valor mascarado pode ir
// direto na API. As funções `formata*` são para exibir um valor salvo.

export const soDigitos = (v: unknown): string => String(v ?? "").replace(/\D/g, "");

/** Dígitos nacionais (DDD + número): tira o 55 do começo quando o número veio com o país. */
function nacional(d: string): string {
  return d.startsWith("55") && (d.length === 12 || d.length === 13) ? d.slice(2) : d;
}

/** Campo de telefone: "(27) 99875-9669" ou "(27) 3222-1234" enquanto digita. Máx. 11 dígitos. */
export function mascaraTelefone(v: string): string {
  const d = nacional(soDigitos(v)).slice(0, 11);
  if (!d) return "";
  if (d.length <= 2) return `(${d}`;
  const ddd = d.slice(0, 2);
  const resto = d.slice(2);
  if (resto.length <= 4) return `(${ddd}) ${resto}`;
  // Fixo (8 dígitos) até completar; celular (9) a partir do 11º dígito.
  const corte = resto.length === 9 ? 5 : 4;
  return `(${ddd}) ${resto.slice(0, corte)}-${resto.slice(corte)}`;
}

/** Telefone completo (DDD + 8 ou 9 dígitos)? Vazio não é válido. */
export function telefoneValido(v: string): boolean {
  const d = nacional(soDigitos(v));
  return d.length === 10 || d.length === 11;
}

/** Exibição de um telefone salvo: "+55 (27) 99875-9669"; outro formato, só com "+". */
export function formataTelefone(v: unknown): string {
  const d = soDigitos(v);
  if (!d) return "";
  const n = nacional(d);
  if (n.length === 10 || n.length === 11) return `+55 ${mascaraTelefone(n)}`;
  return `+${d}`;
}

/** CPF: "000.000.000-00". */
export function mascaraCpf(v: string): string {
  const d = soDigitos(v).slice(0, 11);
  return d
    .replace(/^(\d{3})(\d)/, "$1.$2")
    .replace(/^(\d{3})\.(\d{3})(\d)/, "$1.$2.$3")
    .replace(/\.(\d{3})(\d{1,2})$/, ".$1-$2");
}

/** CNPJ: "00.000.000/0000-00". */
export function mascaraCnpj(v: string): string {
  const d = soDigitos(v).slice(0, 14);
  return d
    .replace(/^(\d{2})(\d)/, "$1.$2")
    .replace(/^(\d{2})\.(\d{3})(\d)/, "$1.$2.$3")
    .replace(/\.(\d{3})(\d)/, ".$1/$2")
    .replace(/(\d{4})(\d{1,2})$/, "$1-$2");
}

/** CPF até 11 dígitos, CNPJ depois disso (campo único de documento). */
export function mascaraCpfCnpj(v: string): string {
  return soDigitos(v).length > 11 ? mascaraCnpj(v) : mascaraCpf(v);
}

/** CEP: "00000-000". */
export function mascaraCep(v: string): string {
  const d = soDigitos(v).slice(0, 8);
  return d.length > 5 ? `${d.slice(0, 5)}-${d.slice(5)}` : d;
}

/** [upstream-pront] CNS (Cartão Nacional de Saúde, 15 dígitos): "000 0000 0000 0000". */
export function mascaraCns(v: string): string {
  const d = soDigitos(v).slice(0, 15);
  return [d.slice(0, 3), d.slice(3, 7), d.slice(7, 11), d.slice(11, 15)].filter(Boolean).join(" ");
}

/**
 * Campo de dinheiro em reais: "1.234,56". Padrão brasileiro: a vírgula é o decimal (até 2 casas)
 * e o ponto é só milhar (é recolocado a cada tecla). Assim apagar um dígito de "1.234" dá "123",
 * nunca "1,23".
 */
export function mascaraDinheiro(v: string): string {
  const s = String(v ?? "").replace(/[^\d,]/g, "");
  if (!s) return "";
  const i = s.indexOf(",");
  const inteiro = soDigitos(i < 0 ? s : s.slice(0, i)).replace(/^0+(?=\d)/, "");
  const milhar = (inteiro || (i < 0 ? "" : "0")).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return i < 0 ? milhar : `${milhar},${soDigitos(s.slice(i + 1)).slice(0, 2)}`;
}

/** Centavos de um campo de dinheiro ("1.234,56" -> 123456; "" -> 0). */
export function centavosDe(v: unknown): number {
  const s = mascaraDinheiro(String(v ?? ""));
  if (!s) return 0;
  const [inteiro, dec = ""] = s.split(",");
  return Number(soDigitos(inteiro) || "0") * 100 + Number((dec + "00").slice(0, 2));
}

/** Valor salvo em centavos para o campo de dinheiro (45000 -> "450,00"; 0 -> ""). */
export function dinheiroDeCentavos(c: unknown, { zeroVazio = true } = {}): string {
  const n = Math.round(Number(c) || 0);
  if (!n && zeroVazio) return "";
  const neg = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  return `${neg}${mascaraDinheiro(`${Math.floor(abs / 100)},${String(abs % 100).padStart(2, "0")}`)}`;
}

// [upstream-sus] Documentos do SUS para o cadastro do profissional e o BPA (a máscara do CNS
// vem da frente PRONT, logo acima).

/** CNS válido: 15 dígitos, não todos iguais, soma ponderada (15..1) múltipla de 11. */
export function cnsValido(v: string): boolean {
  const c = soDigitos(v);
  return /^\d{15}$/.test(c) && !/^(\d)\1{14}$/.test(c) && [...c].reduce((s, d, i) => s + Number(d) * (15 - i), 0) % 11 === 0;
}

/** CPF válido (dígitos verificadores). */
export function cpfValido(v: string): boolean {
  const c = soDigitos(v);
  if (!/^\d{11}$/.test(c) || /^(\d)\1{10}$/.test(c)) return false;
  const dv = (n: number) => {
    const s = [...c.slice(0, n)].reduce((t, d, i) => t + Number(d) * (n + 1 - i), 0);
    const r = (s * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return dv(9) === Number(c[9]) && dv(10) === Number(c[10]);
}

/** CNES da unidade: só os 7 dígitos. */
export function mascaraCnes(v: string): string {
  return soDigitos(v).slice(0, 7);
}

/** INE da equipe: só os 10 dígitos. */
export function mascaraIne(v: string): string {
  return soDigitos(v).slice(0, 10);
}
