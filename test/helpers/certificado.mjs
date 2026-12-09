// Certificado X.509 autoassinado (RSA 2048, SHA-256) so com node:crypto, para os testes do
// certificado A1 e da assinatura de documentos (porte do run-tests.mjs do projeto original).
import crypto from "node:crypto";

function derLen(n) {
  if (n < 128) return Buffer.from([n]);
  const bytes = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag, body) {
  const b = Buffer.isBuffer(body) ? body : Buffer.concat(body);
  return Buffer.concat([Buffer.from([tag]), derLen(b.length), b]);
}
function derInt(buf) {
  let b = Buffer.isBuffer(buf) ? buf : Buffer.from([buf]);
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derTag(0x02, b);
}
function derOid(parts) {
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const tmp = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      tmp.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...tmp);
  }
  return derTag(0x06, Buffer.from(out));
}
function derName(cn) {
  const atv = derTag(0x30, [derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(cn, "utf8"))]);
  return derTag(0x30, [derTag(0x31, [atv])]);
}
function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const s = String(date.getUTCFullYear()).slice(-2) + pad(date.getUTCMonth() + 1) + pad(date.getUTCDate()) + pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + "Z";
  return derTag(0x17, Buffer.from(s, "ascii"));
}

/**
 * @param {{ subjectCn?: string, issuerCn?: string, validoDesde?: Date, validoAte?: Date }} [opts]
 * @returns {{ certPem: string, keyPem: string }}
 */
export function certificadoAutoassinado({ subjectCn = "Dra. Teste:12345678900", issuerCn = "AC Teste Local", validoDesde, validoAte } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const sha256WithRsa = derTag(0x30, [derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00])]);
  const agora = Date.now();
  const notBefore = validoDesde || new Date(agora - 3600_000);
  const notAfter = validoAte || new Date(agora + 365 * 86400_000);
  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;
  const tbs = derTag(0x30, [
    derTag(0xa0, [derInt(2)]),
    derInt(serial),
    sha256WithRsa,
    derName(issuerCn),
    derTag(0x30, [derUtcTime(notBefore), derUtcTime(notAfter)]),
    derName(subjectCn),
    spki,
  ]);
  const sig = crypto.sign("sha256", tbs, privateKey);
  const certDer = derTag(0x30, [tbs, sha256WithRsa, derTag(0x03, Buffer.concat([Buffer.from([0]), sig]))]);
  const b64 = certDer.toString("base64").match(/.{1,64}/g).join("\n");
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    keyPem: String(privateKey.export({ type: "pkcs8", format: "pem" })),
  };
}
