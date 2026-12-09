/*
 * Objetos orfaos no storage (revisao do M4, M1). Dois caminhos viram job `storage.del` com
 * retentativa, em vez de so log:
 *  - `apagarOuAgendar`: o `del` depois do commit falhou (storage fora do ar): a fila tenta de novo.
 *  - `guardarUpload`: o objeto subiu ANTES da tx (regra: nada de I/O externo dentro dela); se o
 *    processo cair antes do commit, ninguem apaga. Cada upload agenda um `storage.del` condicional
 *    para daqui a 15 min, que so apaga se nenhuma linha do banco aponta para a chave (midia do
 *    WhatsApp com `wa.inbound` pendente: reagenda, revisao do M5a I-1).
 * A fila do app vem do vinculo db -> jobs (`jobsDoDb`); sem fila (scripts), so log.
 */
import { jobsDoDb, QUEUES } from "../jobs/boss.mjs";

/** Espera do `storage.del` condicional de cada upload (o commit acontece em milissegundos). */
export const GUARDA_UPLOAD_S = 15 * 60;

/**
 * Apaga a chave; se o storage falhar, agenda `storage.del` (retentativa pela fila).
 * @param {import("./common.mjs").Storage} storage
 * @param {any} db
 * @param {string} key
 * @param {any} [log]
 */
export async function apagarOuAgendar(storage, db, key, log = console) {
  try {
    await storage.del(key);
  } catch (err) {
    const jobs = jobsDoDb(db);
    log.error?.(`[storage] nao apagou ${key}: ${err?.message || err}${jobs ? " (vai pela fila storage.del)" : ""}`);
    if (jobs) await jobs.enqueue(QUEUES.STORAGE_DEL, { key }).catch((e) => log.error?.(`[storage] storage.del nao enfileirado (${key}): ${e?.message || e}`));
  }
}

/**
 * Agenda a limpeza condicional de um objeto recem-subido (apaga daqui a 15 min se nada no banco
 * apontar para ele). Falha ao agendar nao impede o upload: vai para o log.
 * @param {any} db
 * @param {string} key
 * @param {any} [log]
 */
export async function guardarUpload(db, key, log = console) {
  const jobs = jobsDoDb(db);
  if (!jobs) return;
  await jobs.enqueue(QUEUES.STORAGE_DEL, { key, seSemUso: true }, { startAfter: GUARDA_UPLOAD_S }).catch((e) => log.error?.(`[storage] guarda do upload nao agendada (${key}): ${e?.message || e}`));
}

const CHAVE_RE = /^clinics\/([\w-]+)\/(exames|anexos|site|whatsapp|bpa)\/([\w.-]+)$/;
const CHAVE_USUARIO_RE = /^users\/([\w-]+)\/(img_[\w-]+\.(?:jpg|png|webp))$/;

/**
 * Alguma linha do banco aponta para a chave? Na duvida (area desconhecida), sim: nao apaga.
 * @param {import("../data/types.mjs").Db} db
 * @param {string} key
 */
export async function chaveEmUso(db, key) {
  // Revisao M11 (filas, menor 8): foto da pessoa (`users/<id>/`), na conta dela ou como foto do
  // site de um profissional (em qualquer clinica).
  const u = CHAVE_USUARIO_RE.exec(String(key || ""));
  if (u) {
    const url = `/midia/usuarios/${u[1]}/${u[2]}`;
    return Boolean(
      (await db.one("SELECT 1 AS ok FROM users WHERE avatar_url = ? LIMIT 1", [url])) ||
        (await db.one("SELECT 1 AS ok FROM professionals WHERE avatar_url = ? LIMIT 1", [url])),
    );
  }
  const m = CHAVE_RE.exec(String(key || ""));
  if (!m) return true;
  const [, pasta, area, nome] = m;
  if (area === "exames") return Boolean(await db.one("SELECT 1 AS ok FROM exames WHERE file_path = ? LIMIT 1", [key]));
  if (area === "anexos") return Boolean(await db.one("SELECT 1 AS ok FROM anexos WHERE file_path = ? LIMIT 1", [key]));
  // [upstream-sus] arquivo de remessa do BPA
  if (area === "bpa") return Boolean(await db.one("SELECT 1 AS ok FROM bpa_remessas WHERE storage_key = ? LIMIT 1", [key]));
  if (area === "whatsapp") {
    const like = `%"file":${JSON.stringify(nome).replace(/[\\%_]/g, "\\$&")}%`;
    return Boolean(await db.one("SELECT 1 AS ok FROM wa_messages WHERE clinic_id = ? AND meta_json LIKE ? ESCAPE '\\' LIMIT 1", [pasta, like]));
  }
  // site: a URL publica pode estar em qualquer coluna da clinica (logo, capa, galeria, site) ou
  // na foto de um profissional ou de uma pessoa da equipe.
  const url = `/midia/${pasta}/${nome}`;
  const like = `%${url.replace(/[\\%_]/g, "\\$&")}%`;
  return Boolean(
    (await db.one("SELECT 1 AS ok FROM clinics c WHERE c.id = ? AND c::text LIKE ? ESCAPE '\\' LIMIT 1", [pasta, like])) ||
      (await db.one("SELECT 1 AS ok FROM professionals p WHERE p.clinic_id = ? AND p::text LIKE ? ESCAPE '\\' LIMIT 1", [pasta, like])) ||
      (await db.one("SELECT 1 AS ok FROM users WHERE avatar_url = ? LIMIT 1", [url])),
  );
}
