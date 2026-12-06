import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Cofre de segredos: criptografa credenciais (token da Meta, chave de gateway) com AES-256-GCM
 * antes de irem para o banco. Quem copiar so o banco nao consegue ler.
 *
 * Chave: PULSO_SECRET_KEY (64 caracteres hex ou base64 de 32 bytes) ou, se ausente,
 * data/.pulso-secret.key gerado na primeira execucao (permissao 600). Em producao prefira
 * a variavel de ambiente e guarde-a fora do backup do banco.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_KEY_FILE = path.resolve(__dirname, "..", "data", ".pulso-secret.key");
const PREFIX = "enc1:";

let cachedKey = null;

function parseKey(raw) {
  const v = String(raw || "").trim();
  if (/^[0-9a-f]{64}$/i.test(v)) return Buffer.from(v, "hex");
  const b = Buffer.from(v, "base64");
  if (b.length === 32) return b;
  throw new Error("PULSO_SECRET_KEY precisa ter 32 bytes (64 caracteres hex ou base64).");
}

function getKey() {
  if (cachedKey) return cachedKey;
  if (process.env.PULSO_SECRET_KEY) {
    cachedKey = parseKey(process.env.PULSO_SECRET_KEY);
    return cachedKey;
  }
  const file = process.env.PULSO_SECRET_KEY_FILE || DEFAULT_KEY_FILE;
  if (fs.existsSync(file)) {
    cachedKey = parseKey(fs.readFileSync(file, "utf8"));
    return cachedKey;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key.toString("hex"), { mode: 0o600 });
  cachedKey = key;
  return cachedKey;
}

/**
 * Assinatura curta (HMAC-SHA256, base64url) com uma subchave derivada da chave do cofre. Serve para
 * amarrar um identificador a um dono sem guardar nada (ex.: o jobId do sus.sync a uma clinica).
 * Todas as instancias precisam da mesma chave (PULSO_SECRET_KEY), como para ler as credenciais.
 */
export function assinar(texto) {
  const sub = crypto.createHmac("sha256", getKey()).update("pulso:assinatura:v1").digest();
  return crypto.createHmac("sha256", sub).update(String(texto)).digest("base64url").slice(0, 32);
}

/** Confere `assinar(texto)` em tempo constante. */
export function assinaturaConfere(texto, assinatura) {
  const esperada = Buffer.from(assinar(texto));
  const recebida = Buffer.from(String(assinatura || ""));
  return recebida.length === esperada.length && crypto.timingSafeEqual(recebida, esperada);
}

export function encryptSecret(plain) {
  if (plain == null || plain === "") return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, enc]).toString("base64");
}

export function decryptSecret(value) {
  const v = String(value || "");
  if (!v) return "";
  if (!v.startsWith(PREFIX)) return "";
  try {
    const buf = Buffer.from(v.slice(PREFIX.length), "base64");
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

/** Criptografa um objeto inteiro (JSON). */
export function encryptJson(obj) {
  return encryptSecret(JSON.stringify(obj || {}));
}

export function decryptJson(value, fallback = {}) {
  const plain = decryptSecret(value);
  if (!plain) return fallback;
  try {
    return JSON.parse(plain);
  } catch {
    return fallback;
  }
}

/** So para testes. */
export function __resetSecretKeyCache() {
  cachedKey = null;
}
