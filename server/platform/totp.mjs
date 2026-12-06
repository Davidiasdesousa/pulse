// TOTP (RFC 6238) e base32 (RFC 4648) so com node:crypto, para o 2FA do superadmin (M6-T6).
import crypto from "node:crypto";

const ALFABETO = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const TOTP_PASSO_S = 30;
export const TOTP_DIGITOS = 6;

/** Base32 sem padding (o formato que os apps autenticadores aceitam). */
export function base32Encode(buf) {
  const b = Buffer.from(buf);
  let bits = 0;
  let valor = 0;
  let out = "";
  for (const byte of b) {
    valor = (valor << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALFABETO[(valor >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALFABETO[(valor << (5 - bits)) & 31];
  return out;
}

/** Aceita maiusculas/minusculas, espacos, hifens e padding "=". Lanca em caractere invalido. */
export function base32Decode(texto) {
  const limpo = String(texto || "").toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let valor = 0;
  const out = [];
  for (const ch of limpo) {
    const idx = ALFABETO.indexOf(ch);
    if (idx < 0) throw new Error("base32 invalido");
    valor = (valor << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((valor >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Segredo novo de 20 bytes (160 bits, o tamanho do SHA-1), em base32. */
export function novoSegredoTotp() {
  return base32Encode(crypto.randomBytes(20));
}

function chaveDe(secret) {
  return Buffer.isBuffer(secret) ? secret : base32Decode(secret);
}

/** Passo (contador) de tempo de um instante em ms. */
export function passoDe(tMs = Date.now(), passo = TOTP_PASSO_S) {
  return Math.floor(tMs / 1000 / passo);
}

/** HOTP (RFC 4226) de um contador. */
export function hotp(secret, contador, { digitos = TOTP_DIGITOS, algoritmo = "sha1" } = {}) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(contador));
  const mac = crypto.createHmac(algoritmo, chaveDe(secret)).update(msg).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digitos).padStart(digitos, "0");
}

/**
 * Codigo TOTP do instante `t` (ms).
 * @param {Buffer|string} secret Buffer cru ou base32
 * @param {number} [t] instante em milissegundos
 * @param {{digitos?: number, passo?: number, algoritmo?: string}} [opts]
 */
export function totpGenerate(secret, t = Date.now(), { digitos = TOTP_DIGITOS, passo = TOTP_PASSO_S, algoritmo = "sha1" } = {}) {
  return hotp(secret, passoDe(t, passo), { digitos, algoritmo });
}

/**
 * Confere um codigo com tolerancia de `window` passos para cada lado (relogio do celular).
 * Devolve o passo que bateu (para impedir reuso do mesmo codigo) ou `null`.
 * @param {Buffer|string} secret
 * @param {string} code
 * @param {number} [window]
 * @param {{t?: number, digitos?: number, passo?: number, algoritmo?: string}} [opts]
 * @returns {number|null}
 */
export function totpVerify(secret, code, window = 1, { t = Date.now(), digitos = TOTP_DIGITOS, passo = TOTP_PASSO_S, algoritmo = "sha1" } = {}) {
  const dado = String(code || "").replace(/\s/g, "");
  if (!new RegExp(`^\\d{${digitos}}$`).test(dado)) return null;
  let chave;
  try {
    chave = chaveDe(secret);
  } catch {
    return null;
  }
  if (!chave.length) return null;
  const atual = passoDe(t, passo);
  let achou = null;
  // Confere todas as janelas (sem sair cedo) com comparacao em tempo constante.
  for (let d = -window; d <= window; d += 1) {
    const esperado = Buffer.from(hotp(chave, atual + d, { digitos, algoritmo }));
    if (crypto.timingSafeEqual(esperado, Buffer.from(dado)) && achou === null) achou = atual + d;
  }
  return achou;
}

/** URI otpauth:// para o app autenticador (QR ou digitado). */
export function otpauthUri({ secret, conta, emissor = "Pulso" }) {
  const rotulo = `${encodeURIComponent(emissor)}:${encodeURIComponent(conta)}`;
  const q = new URLSearchParams({ secret, issuer: emissor, algorithm: "SHA1", digits: String(TOTP_DIGITOS), period: String(TOTP_PASSO_S) });
  return `otpauth://totp/${rotulo}?${q.toString()}`;
}
