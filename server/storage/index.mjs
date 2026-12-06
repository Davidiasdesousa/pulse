/*
 * Storage de arquivos das clinicas (M4, D9): exames, anexos, fotos do site e midia do WhatsApp.
 *   PULSO_STORAGE=local (padrao fora de producao) | s3; em producao e obrigatorio
 *   local: PULSO_STORAGE_DIR (padrao data/storage)
 *   s3:    PULSO_S3_ENDPOINT, PULSO_S3_BUCKET, PULSO_S3_REGION (padrao us-east-1; R2 usa auto),
 *          PULSO_S3_ACCESS_KEY, PULSO_S3_SECRET_KEY
 * Chaves: `clinics/<clinicId>/<area>/<id>.<ext>` (ver `storageKey`).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalStorage } from "./local.mjs";
import { createS3Storage } from "./s3.mjs";

export { AREAS, NOT_FOUND, StorageNotFoundError, assertKey, assertPrefix, chaveDoUsuario, isNotFound, isStorageKey, pipeToResponse, prefixoDaClinica, prefixoDoUsuario, storageKey } from "./common.mjs";
export { createLocalStorage } from "./local.mjs";
export { createS3Storage } from "./s3.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_STORAGE_DIR = path.join(PROJECT_ROOT, "data", "storage");

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {{ dir?: string, fetchImpl?: typeof fetch }} [opts]  `dir`: pasta do driver local
 *   quando quem chama escolhe (testes); vence `PULSO_STORAGE_DIR`.
 * @returns {import("./common.mjs").Storage}
 */
export function createStorage(env = process.env, { dir, fetchImpl } = {}) {
  // Revisao do M4 (M4): em producao o driver e escolha explicita. Sem PULSO_STORAGE o padrao
  // `local` gravaria os arquivos das clinicas no disco do container (somem no redeploy).
  // `dir` explicito (testes) conta como escolha.
  if (!String(env.PULSO_STORAGE || "").trim() && !dir && env.NODE_ENV === "production") {
    throw new TypeError("PULSO_STORAGE nao definido em producao: escolha s3 (bucket privado) ou local (com PULSO_STORAGE_DIR num volume).");
  }
  const driver = String(env.PULSO_STORAGE || "local").trim().toLowerCase();
  if (driver === "local") return createLocalStorage({ dir: dir || env.PULSO_STORAGE_DIR || DEFAULT_STORAGE_DIR });
  if (driver === "s3") {
    return createS3Storage({
      endpoint: env.PULSO_S3_ENDPOINT,
      bucket: env.PULSO_S3_BUCKET,
      region: env.PULSO_S3_REGION || "us-east-1",
      accessKey: env.PULSO_S3_ACCESS_KEY,
      secretKey: env.PULSO_S3_SECRET_KEY,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }
  throw new TypeError(`PULSO_STORAGE desconhecido: ${driver} (use local ou s3).`);
}
