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
import { StorageNotFoundError, assertKey, assertPrefix } from "./common.mjs";

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const HEADERS_TIMEOUT_MS = 30_000;

/** Entidades basicas do XML (o S3 escapa `&`, `<`, `>`, aspas e apostrofo). */
const desescapar = (v) =>
  String(v).replace(/&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-f]+));/gi, (m, n, dec, hex) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[n.toLowerCase()] ?? m,
  );
const codigoS3 = (txt) => /<Code>([^<]+)<\/Code>/.exec(String(txt || ""))?.[1] || "";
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

  const urlDoBucket = `${base.origin}${prefixo}/${uriEncode(bucket)}`;
  const urlDe = (key) => `${urlDoBucket}/${uriEncode(assertKey(key), { keepSlash: true })}`;

  /**
   * Requisicao assinada; o timeout vale ate os cabecalhos chegarem (o corpo pode ser longo).
   * `key` null = o proprio bucket (checagem do boot e do /api/ready).
   */
  async function enviar(method, key, { body = null, headers = {}, query = "" } = {}) {
    const url = (key == null ? urlDoBucket : urlDe(key)) + (query ? `?${query}` : "");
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

  /** Erro do servidor com o codigo S3 (corpo XML); `txt` ja lido quando quem chama precisou do codigo. */
  async function falha(res, method, key, txt = null) {
    const corpo = txt ?? (await res.text().catch(() => ""));
    const code = codigoS3(corpo);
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
        // Revisao do M4 (M2): so NoSuchKey e "nao existe". NoSuchBucket (bucket apagado, nome
        // errado) e falha de configuracao: erro comum, que as rotas devolvem como 503.
        const txt = await res.text().catch(() => "");
        if (codigoS3(txt) === "NoSuchKey") throw new StorageNotFoundError(key);
        throw await falha(res, "GET", key, txt);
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
      // S3 responde 204 mesmo para o que nao existe; alguns compativeis respondem 404 (NoSuchKey).
      if (res.status === 404) {
        const txt = await res.text().catch(() => "");
        if (codigoS3(txt) === "NoSuchBucket") throw await falha(res, "DELETE", key, txt);
        return;
      }
      if (!res.ok) throw await falha(res, "DELETE", key);
      await res.body?.cancel().catch(() => {});
    },

    /**
     * Bucket existe e a credencial alcanca (HEAD Bucket; pede a permissao s3:ListBucket no
     * bucket). Lanca com a causa: usado no boot e no /api/ready (revisao do M4, M2 e M3).
     */
    async check() {
      const res = await enviar("HEAD", null);
      await res.body?.cancel().catch(() => {});
      if (res.ok) return;
      const motivo =
        res.status === 404 ? `o bucket ${bucket} nao existe` : res.status === 403 ? `sem permissao no bucket ${bucket} (a credencial precisa de s3:ListBucket, alem de Get/Put/DeleteObject)` : `HEAD do bucket respondeu ${res.status}`;
      const err = new Error(`storage s3: ${motivo}`);
      err.status = res.status;
      throw err;
    },

    /**
     * ListObjectsV2 paginado (1000 por pagina). As chaves deste codigo so tem `[\w.-/]`, entao o
     * XML nao traz entidades nelas; o token de continuacao e decodificado.
     */
    async list(prefix) {
      const p = assertPrefix(prefix);
      const out = [];
      let token = null;
      for (let pagina = 0; pagina < 10_000; pagina += 1) {
        const q = [["list-type", "2"], ["prefix", p], ...(token ? [["continuation-token", token]] : [])];
        const query = q.map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`).join("&");
        const res = await enviar("GET", null, { query });
        const txt = await res.text().catch(() => "");
        if (!res.ok) throw await falha(res, "LIST", p, txt);
        for (const m of txt.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = /<Key>([^<]*)<\/Key>/.exec(m[1])?.[1];
          const size = Number(/<Size>(\d+)<\/Size>/.exec(m[1])?.[1] || 0);
          if (key) out.push({ key: desescapar(key), size });
        }
        const truncado = /<IsTruncated>true<\/IsTruncated>/.test(txt);
        token = truncado ? desescapar(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(txt)?.[1] || "") : null;
        if (!token) break;
      }
      return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },

    // Revisao do M5a (menor 9): HEAD nao tem corpo, entao 404 de NoSuchKey e de NoSuchBucket sao
    // iguais aqui: com o bucket apagado ou com nome errado, exists() devolve false (nao lanca como
    // o getStream). Quem precisa distinguir confere o bucket com check() (boot e /api/ready).
    async exists(key) {
      const res = await enviar("HEAD", key);
      await res.body?.cancel().catch(() => {});
      if (res.status === 404) return false;
      if (!res.ok) throw await falha(res, "HEAD", key);
      return true;
    },
  };
}
