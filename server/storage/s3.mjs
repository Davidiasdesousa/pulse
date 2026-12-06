/*
 * Driver `s3` do storage (M4-T1, D9): PUT/GET/DELETE/HEAD de objeto num bucket privado
 * S3-compativel (MinIO, Cloudflare R2, Backblaze B2, AWS), em path-style
 * (`<endpoint>/<bucket>/<chave>`).
 *
 * Sem `@aws-sdk/client-s3` (decisao do M4: nenhuma dependencia nova): assinatura AWS
 * Signature Version 4 propria sobre `fetch` com HMAC-SHA256 do `node:crypto`. O corpo e
 * assinado pelo hash (nada de UNSIGNED-PAYLOAD), entao o servidor confere a integridade.
 */
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { StorageNotFoundError, assertKey } from "./common.mjs";

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const HEADERS_TIMEOUT_MS = 30_000;

const sha256Hex = (data) => crypto.createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();

/** Codificacao da RFC 3986 que o SigV4 pede (so `A-Za-z0-9-._~` passam; `/` opcional). */
export function uriEncode(str, { keepSlash = false } = {}) {
  let out = "";
  for (const byte of Buffer.from(String(str), "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(ch) || (keepSlash && ch === "/")) out += ch;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** `20130524T000000Z` */
export const amzDateOf = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/**
 * Assina uma requisicao (AWS SigV4, servico `s3`). `headers` sao os cabecalhos a assinar
 * (nomes em qualquer caixa); `host` e `x-amz-date`/`x-amz-content-sha256` entram aqui.
 * Devolve os cabecalhos prontos para o `fetch`, com `Authorization`.
 */
export function signV4({ method, url, headers = {}, payloadHash, region, accessKey, secretKey, amzDate = amzDateOf(), service = "s3" }) {
  const u = new URL(url);
  const date = amzDate.slice(0, 8);
  /** @type {Record<string, string>} */
  const h = {};
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  h.host = u.host;
  h["x-amz-date"] = amzDate;
  h["x-amz-content-sha256"] = payloadHash;
  const nomes = Object.keys(h).sort();
  const canonicalHeaders = nomes.map((n) => `${n}:${h[n]}\n`).join("");
  const signedHeaders = nomes.join(";");
  const query = [...u.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  // O caminho ja vem codificado no URL (uriEncode por segmento); decodifica e recodifica
  // para ficar no formato canonico mesmo se quem chamou mandou caracteres crus.
  const canonicalUri = uriEncode(decodeURIComponent(u.pathname), { keepSlash: true }) || "/";
  const canonicalRequest = [method, canonicalUri, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, date), region), service), "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  const out = { ...h };
  delete out.host; // o fetch poe o Host do URL (o mesmo valor assinado)
  out.authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

/** @returns {import("./common.mjs").Storage} */
export function createS3Storage({ endpoint, bucket, region = "us-east-1", accessKey, secretKey, fetchImpl = globalThis.fetch }) {
  for (const [nome, v] of Object.entries({ PULSO_S3_ENDPOINT: endpoint, PULSO_S3_BUCKET: bucket, PULSO_S3_ACCESS_KEY: accessKey, PULSO_S3_SECRET_KEY: secretKey })) {
    if (!v) throw new TypeError(`Storage s3 sem ${nome}.`);
  }
  const base = new URL(String(endpoint));
  if (!/^https?:$/.test(base.protocol)) throw new TypeError("PULSO_S3_ENDPOINT precisa ser http(s).");
  const prefixo = base.pathname.replace(/\/+$/, "");

  const urlDe = (key) => `${base.origin}${prefixo}/${uriEncode(bucket)}/${uriEncode(assertKey(key), { keepSlash: true })}`;

  /** Requisicao assinada; o timeout vale ate os cabecalhos chegarem (o corpo pode ser longo). */
  async function enviar(method, key, { body = null, headers = {} } = {}) {
    const url = urlDe(key);
    const payloadHash = body ? sha256Hex(body) : EMPTY_SHA256;
    const assinados = signV4({ method, url, headers, payloadHash, region, accessKey, secretKey });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`storage s3: ${method} sem resposta em ${HEADERS_TIMEOUT_MS} ms`)), HEADERS_TIMEOUT_MS);
    try {
      return await fetchImpl(url, { method, headers: assinados, body, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function falha(res, method, key) {
    const txt = await res.text().catch(() => "");
    const code = /<Code>([^<]+)<\/Code>/.exec(txt)?.[1] || "";
    const err = new Error(`storage s3: ${method} ${key} respondeu ${res.status}${code ? ` (${code})` : ""}`);
    err.status = res.status;
    err.s3Code = code;
    return err;
  }

  return {
    driver: "s3",

    async put(key, buf, { contentType = "application/octet-stream" } = {}) {
      const body = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      const res = await enviar("PUT", key, { body, headers: { "content-type": contentType } });
      if (!res.ok) throw await falha(res, "PUT", key);
      await res.body?.cancel().catch(() => {});
    },

    async getStream(key) {
      const res = await enviar("GET", key);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        throw new StorageNotFoundError(key);
      }
      if (!res.ok) throw await falha(res, "GET", key);
      const size = Number(res.headers.get("content-length"));
      return {
        stream: res.body ? Readable.fromWeb(/** @type {any} */ (res.body)) : Readable.from([]),
        contentType: res.headers.get("content-type") || "application/octet-stream",
        size: Number.isFinite(size) ? size : NaN,
      };
    },

    async del(key) {
      const res = await enviar("DELETE", key);
      // S3 responde 204 mesmo para o que nao existe; alguns compativeis respondem 404.
      if (!res.ok && res.status !== 404) throw await falha(res, "DELETE", key);
      await res.body?.cancel().catch(() => {});
    },

    async exists(key) {
      const res = await enviar("HEAD", key);
      await res.body?.cancel().catch(() => {});
      if (res.status === 404) return false;
      if (!res.ok) throw await falha(res, "HEAD", key);
      return true;
    },
  };
}
