import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Cofre de segredos: criptografa credenciais (token da Meta, chave de gateway) com AES-256-GCM
 * antes de irem para o banco. Quem copiar so o banco nao consegue ler.
 *
 * Chave por clinica (M10-T2, spec §7): segredo de clinica usa a subchave
 * HKDF-SHA256(chave mestra, salt fixo, info `clinic:<id>`) e sai no formato
 * `v2:<clinicId>:<base64(iv|tag|cifrado)>`, com `v2:<clinicId>` como dado autenticado (AAD): o
 * cifrado de A nao abre com a chave de B, nem trocando o id do prefixo. O formato antigo (`enc1:`,
 * chave mestra direta) continua legivel; o job `secrets.reencrypt` passa os de clinica para o v2.
 * Segredo que nao e de clinica (TOTP do superadmin) segue no `enc1:`.
 *
 * Chave: PULSO_SECRET_KEY (64 caracteres hex ou base64 de 32 bytes) ou, se ausente,
 * data/.pulso-secret.key gerado na primeira execucao (permissao 600). Em producao prefira
 * a variavel de ambiente e guarde-a fora do backup do banco.
 *
 * Rotacao da chave mestra (M11a): PULSO_SECRET_KEY_ANTERIOR e a chave que saiu, so para leitura.
 * Quem nao abre com a atual tenta a anterior (segredo de clinica e da plataforma, e a assinatura
 * dos links); tudo o que se cifra de novo usa a atual. O job `secrets.reencrypt` regrava com a
 * atual o que so abre com a anterior; depois de ele zerar, tire a anterior do ambiente.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_KEY_FILE = path.resolve(__dirname, "..", "data", ".pulso-secret.key");
const PREFIX = "enc1:";
const PREFIX_V2 = "v2:";
/** Salt fixo do HKDF: troca-lo invalida todos os segredos v2. */
const SALT_V2 = Buffer.from("pulso:secrets:v2", "utf8");
const ID_CLINICA = /^[\w-]{1,80}$/;

let cachedKey = null;
/** @type {Map<string, Buffer>} subchave por clinica (derivar custa pouco, mas e por leitura). */
const chavesDeClinica = new Map();
/** Chave anterior (rotacao), cacheada pelo valor cru da variavel. */
let anteriorCache = { raw: "", key: /** @type {Buffer|null} */ (null) };
/** @type {Map<string, Buffer>} subchave por clinica derivada da chave anterior. */
const chavesAnteriores = new Map();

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
 * Chave mestra anterior (PULSO_SECRET_KEY_ANTERIOR), so para leitura, ou null. Mesmo formato da
 * atual; valor invalido derruba quem le (melhor que ignorar uma rotacao mal configurada).
 * @returns {Buffer|null}
 */
function getKeyAnterior() {
  const raw = String(process.env.PULSO_SECRET_KEY_ANTERIOR || "").trim();
  if (!raw) return null;
  if (anteriorCache.raw !== raw) {
    anteriorCache = { raw, key: parseKey(raw) };
    chavesAnteriores.clear();
  }
  return anteriorCache.key;
}

/** Ha uma chave anterior configurada (rotacao em andamento)? */
export function temChaveAnterior() {
  return getKeyAnterior() !== null;
}

function assinarCom(mestra, texto) {
  const sub = crypto.createHmac("sha256", mestra).update("pulso:assinatura:v1").digest();
  return crypto.createHmac("sha256", sub).update(String(texto)).digest("base64url").slice(0, 32);
}

/**
 * Assinatura curta (HMAC-SHA256, base64url) com uma subchave derivada da chave do cofre. Serve para
 * amarrar um identificador a um dono sem guardar nada (ex.: o jobId do sus.sync a uma clinica).
 * Todas as instancias precisam da mesma chave (PULSO_SECRET_KEY), como para ler as credenciais.
 */
export function assinar(texto) {
  return assinarCom(getKey(), texto);
}

/** Confere `assinar(texto)` em tempo constante (aceita tambem a da chave anterior, na rotacao). */
export function assinaturaConfere(texto, assinatura) {
  const recebida = Buffer.from(String(assinatura || ""));
  const confere = (esperada) => recebida.length === esperada.length && crypto.timingSafeEqual(recebida, esperada);
  if (confere(Buffer.from(assinar(texto)))) return true;
  const anterior = getKeyAnterior();
  return anterior !== null && confere(Buffer.from(assinarCom(anterior, texto)));
}

function idDaClinica(clinicId) {
  const id = String(clinicId ?? "");
  if (!ID_CLINICA.test(id)) throw new TypeError("id de clinica invalido para o cofre");
  return id;
}

function derivarDaClinica(mestra, id, cache) {
  let k = cache.get(id);
  if (!k) {
    k = Buffer.from(crypto.hkdfSync("sha256", mestra, SALT_V2, `clinic:${id}`, 32));
    if (cache.size >= 5000) cache.clear();
    cache.set(id, k);
  }
  return k;
}

/** Subchave da clinica: HKDF-SHA256(chave mestra, salt fixo, `clinic:<id>`), 32 bytes. */
export function chaveDaClinica(clinicId) {
  return derivarDaClinica(getKey(), idDaClinica(clinicId), chavesDeClinica);
}

function cifrar(chave, plain, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", chave, iv);
  if (aad) cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString("base64");
}

function decifrar(chave, b64, aad) {
  const buf = Buffer.from(b64, "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", chave, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

/**
 * Formato do valor guardado: `v2` (por clinica, com o id), `enc1` (chave mestra), `vazio` ou
 * `desconhecido`.
 * @returns {{formato: 'v2', clinicId: string} | {formato: 'enc1'|'vazio'|'desconhecido'}}
 */
export function formatoDoSegredo(value) {
  const v = String(value || "");
  if (!v) return { formato: "vazio" };
  if (v.startsWith(PREFIX)) return { formato: "enc1" };
  if (v.startsWith(PREFIX_V2)) {
    const fim = v.indexOf(":", PREFIX_V2.length);
    const id = fim > 0 ? v.slice(PREFIX_V2.length, fim) : "";
    if (ID_CLINICA.test(id)) return { formato: "v2", clinicId: id };
  }
  return { formato: "desconhecido" };
}

/**
 * Cifra. Com `clinicId`: formato v2 com a chave da clinica (todo segredo de clinica). Sem ele:
 * `enc1:` com a chave mestra (segredos da plataforma).
 * @param {any} plain
 * @param {{clinicId?: string}} [opts]
 */
export function encryptSecret(plain, { clinicId } = {}) {
  if (plain == null || plain === "") return "";
  if (clinicId != null) {
    const id = idDaClinica(clinicId);
    const aad = Buffer.from(`${PREFIX_V2}${id}`, "utf8");
    return `${PREFIX_V2}${id}:${cifrar(chaveDaClinica(id), plain, aad)}`;
  }
  return PREFIX + cifrar(getKey(), plain, null);
}

/**
 * Decifra os dois formatos. Com `clinicId`, um v2 de outra clinica nao abre (devolve ""): quem le
 * o segredo da clinica X so aceita o que foi cifrado para X. Valor ilegivel tambem devolve "".
 * Revisao M10y (menor 1): com `PULSO_SECRETS_V1_RECUSAR=1`, o `enc1:` lido como segredo de clinica
 * (com `clinicId`) tambem devolve "" (o `enc1` nao prende o valor a clinica). Desligado por padrao
 * ate o `secrets.reencrypt` rodar em producao; sem `clinicId` (plataforma, recifragem) nao muda.
 * @param {any} value
 * @param {{clinicId?: string}} [opts]
 */
export function decryptSecret(value, { clinicId } = {}) {
  const v = String(value || "");
  if (!v) return "";
  try {
    if (v.startsWith(PREFIX)) {
      if (clinicId != null && process.env.PULSO_SECRETS_V1_RECUSAR === "1") return "";
      return decifrar(getKey(), v.slice(PREFIX.length), null);
    }
    const f = formatoDoSegredo(v);
    if (f.formato !== "v2") return "";
    if (clinicId != null && String(clinicId) !== f.clinicId) return "";
    const aad = Buffer.from(`${PREFIX_V2}${f.clinicId}`, "utf8");
    return decifrar(chaveDaClinica(f.clinicId), v.slice(PREFIX_V2.length + f.clinicId.length + 1), aad);
  } catch {
    // Nao abriu com a chave atual: na rotacao, tenta a anterior (so leitura).
    return abrirComAnterior(v);
  }
}

/**
 * Abre `enc1:` ou `v2:` com uma chave mestra dada; lanca se nao abrir. Quem chama ja conferiu a
 * clinica (o v2 de outra clinica nunca chega aqui).
 * @param {Buffer} mestra
 * @param {string} v
 * @param {Map<string, Buffer>} cache
 */
function abrirCom(mestra, v, cache) {
  if (v.startsWith(PREFIX)) return decifrar(mestra, v.slice(PREFIX.length), null);
  const f = formatoDoSegredo(v);
  if (f.formato !== "v2") throw new Error("formato desconhecido");
  const aad = Buffer.from(`${PREFIX_V2}${f.clinicId}`, "utf8");
  return decifrar(derivarDaClinica(mestra, f.clinicId, cache), v.slice(PREFIX_V2.length + f.clinicId.length + 1), aad);
}

/** Valor que so abre com a chave anterior (ou "" sem ela ou se nao abrir). */
function abrirComAnterior(v) {
  const anterior = getKeyAnterior();
  if (!anterior) return "";
  try {
    return abrirCom(anterior, v, chavesAnteriores);
  } catch {
    return "";
  }
}

/** Abre so com a chave atual (sem a anterior); "" se nao abrir. */
function abrirComAtual(v) {
  try {
    return abrirCom(getKey(), v, chavesDeClinica);
  } catch {
    return "";
  }
}

/**
 * Recifra um segredo da plataforma (`enc1:`, sem clinica; ex.: TOTP do superadmin) com a chave
 * atual. Devolve o mesmo valor se ja abre com a atual, o novo cifrado se so abre com a anterior,
 * e null se nao abre (quem chama nao grava nada nesse caso).
 * @param {string} value
 * @returns {string|null}
 */
export function recifrarDaPlataforma(value) {
  const v = String(value || "");
  if (!v) return v;
  if (!v.startsWith(PREFIX)) return null;
  if (abrirComAtual(v) !== "") return v;
  const plain = abrirComAnterior(v);
  return plain === "" ? null : encryptSecret(plain);
}

/**
 * Recifra um valor para o formato v2 da clinica, com a chave atual. Devolve o mesmo valor se ja
 * esta no v2 dessa clinica e abre com a chave atual (idempotente) e null se nao da para ler (chave errada, valor corrompido, v2 de outra
 * clinica): quem chama nao grava nada nesse caso.
 * @param {string} value
 * @param {string} clinicId
 * @returns {string|null}
 */
export function recifrarParaClinica(value, clinicId) {
  const v = String(value || "");
  if (!v) return v;
  const f = formatoDoSegredo(v);
  if (f.formato === "v2") {
    if (f.clinicId !== String(clinicId)) return null;
    // Rotacao (M11a): v2 que so abre com a chave anterior e recifrado com a atual.
    if (abrirComAtual(v) !== "") return v;
    const antigo = abrirComAnterior(v);
    return antigo === "" ? null : encryptSecret(antigo, { clinicId });
  }
  if (f.formato !== "enc1") return null;
  const plain = decryptSecret(v);
  if (plain === "") return null;
  return encryptSecret(plain, { clinicId });
}

/** Criptografa um objeto inteiro (JSON). */
export function encryptJson(obj, opts = {}) {
  return encryptSecret(JSON.stringify(obj || {}), opts);
}

export function decryptJson(value, fallback = {}, opts = {}) {
  const plain = decryptSecret(value, opts);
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
  chavesDeClinica.clear();
  anteriorCache = { raw: "", key: null };
  chavesAnteriores.clear();
}
