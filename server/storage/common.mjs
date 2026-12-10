/*
 * Partes comuns aos drivers de storage (M4-T1): validacao de chave, erro de "nao achei",
 * tipo do conteudo pela extensao e envio do objeto na resposta HTTP por stream.
 */
import { pipeline } from "node:stream/promises";

/**
 * @typedef {Object} StorageObject
 * @property {import("node:stream").Readable} stream
 * @property {string} contentType
 * @property {number} size
 *
 * @typedef {Object} Storage
 * @property {"local"|"s3"} driver
 * @property {(key: string, buf: Buffer, opts?: { contentType?: string }) => Promise<void>} put
 * @property {(key: string) => Promise<StorageObject>} getStream  rejeita com `code: "STORAGE_NOT_FOUND"` se nao existe
 * @property {(key: string) => Promise<void>} del  idempotente: apagar o que nao existe nao e erro
 * @property {(key: string) => Promise<boolean>} exists
 * @property {() => Promise<void>} [check]  storage alcancavel (bucket/pasta); lanca com a causa
 * @property {(prefix: string) => Promise<Array<{key: string, size: number}>>} list  objetos sob o
 *   prefixo (`clinics/<id>/`), em ordem de chave (M10-T3/T4: exportacao e purge da clinica)
 */

export const NOT_FOUND = "STORAGE_NOT_FOUND";

export class StorageNotFoundError extends Error {
  constructor(key) {
    super(`Objeto nao encontrado: ${key}`);
    this.code = NOT_FOUND;
    this.key = key;
  }
}

export const isNotFound = (err) => err?.code === NOT_FOUND;

/**
 * Áreas de arquivo de uma clinica. `site/` e o unico prefixo lido sem login (fotos do site).
 * `exports/` (M10-T3): pacotes da exportacao total, baixados so pelo link assinado.
 * `bpa/` [upstream-sus]: arquivos das remessas do BPA, baixados so pela rota autenticada da gestao.
 */
export const AREAS = new Set(["exames", "anexos", "site", "whatsapp", "exports", "bpa"]);

const KEY_RE = /^[\w.-]+(\/[\w.-]+)*$/;

/**
 * Chave segura: sem barra inicial, sem `..` (em lugar nenhum), sem segmento vazio ou `.`,
 * so `[A-Za-z0-9_.-/]`.
 * Lanca `TypeError` com chave invalida (nunca deve chegar dado do usuario cru aqui).
 */
export function assertKey(key) {
  const k = String(key ?? "");
  if (!k || k.length > 512 || k.startsWith("/") || k.includes("..") || !KEY_RE.test(k) || k.split("/").includes(".")) {
    throw new TypeError(`Chave de storage invalida: ${JSON.stringify(k).slice(0, 80)}`);
  }
  return k;
}

/**
 * Prefixo valido para `list`: chave valida terminada em `/` (ex.: `clinics/<id>/`).
 * @param {string} prefix
 */
export function assertPrefix(prefix) {
  const p = String(prefix ?? "");
  if (!p.endsWith("/")) throw new TypeError("Prefixo de storage precisa terminar em /.");
  assertKey(p.slice(0, -1));
  return p;
}

/** Prefixo de todos os arquivos de uma clinica: `clinics/<id>/`. */
export function prefixoDaClinica(clinicId) {
  const pasta = String(clinicId || "").replace(/[^\w-]/g, "");
  if (!pasta) throw new TypeError("Clinica sem id para o prefixo de storage.");
  return assertPrefix(`clinics/${pasta}/`);
}

/** `clinics/<clinicId>/<area>/<nome>`; o id da clinica perde o que nao for `[\w-]`. */
export function storageKey(clinicId, area, nome) {
  if (!AREAS.has(area)) throw new TypeError(`Area de storage desconhecida: ${area}`);
  const pasta = String(clinicId || "").replace(/[^\w-]/g, "");
  if (!pasta) throw new TypeError("Clinica sem id para a chave de storage.");
  return assertKey(`clinics/${pasta}/${area}/${nome}`);
}

/**
 * Revisao M11 (filas, menor 8): arquivos da pessoa (a foto do "Meu perfil", `users.avatar_url`, que
 * vale em todas as clinicas dela) ficam em `users/<userId>/`, fora do prefixo de qualquer clinica.
 */
export function prefixoDoUsuario(userId) {
  const pasta = String(userId || "").replace(/[^\w-]/g, "");
  if (!pasta) throw new TypeError("Usuario sem id para o prefixo de storage.");
  return assertPrefix(`users/${pasta}/`);
}

/** `users/<userId>/<nome>`; o id perde o que nao for `[\w-]`. */
export function chaveDoUsuario(userId, nome) {
  return assertKey(`${prefixoDoUsuario(userId)}${nome}`);
}

/** Chave criada por este codigo (e nao um caminho absoluto de arquivo antigo em disco). */
export const isStorageKey = (v) => typeof v === "string" && v.startsWith("clinics/");

const TIPOS = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  ogg: "audio/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  txt: "text/plain",
};

/** O driver local nao guarda metadado: o tipo vem da extensao (as chaves sempre tem uma). */
export function contentTypeFromKey(key) {
  const ext = String(key).split(".").pop()?.toLowerCase() || "";
  return TIPOS[ext] || "application/octet-stream";
}

/**
 * Manda o objeto na resposta por stream (cabecalhos de tipo/caixa de areia ficam com quem
 * chama). Erro no meio do stream derruba a conexao em vez de mandar arquivo cortado como inteiro.
 */
export async function pipeToResponse(res, obj, { head = false } = {}) {
  if (Number.isFinite(obj.size) && obj.size >= 0) res.setHeader("Content-Length", String(obj.size));
  if (head) {
    obj.stream.destroy();
    return res.end();
  }
  try {
    await pipeline(obj.stream, res);
  } catch {
    // Cliente fechou ou o storage falhou no meio: nada mais a mandar.
    if (!res.destroyed) res.destroy();
  }
  return undefined;
}
