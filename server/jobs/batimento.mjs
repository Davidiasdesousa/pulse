// Revisao M11 (filas, menor 6): batimento do worker. O processo que consome a fila (papel `worker`
// ou `all`) grava `worker_heartbeats` no boot e a cada 30 s. O /api/ready diz `worker: ok|stale`
// (stale sem batimento ha mais de 2 min; nao derruba a prontidao da API), o /system mostra cada
// processo e o HEALTHCHECK do worker (scripts/healthcheck.mjs) confere o do proprio container.
import crypto from "node:crypto";
import os from "node:os";

export const BATIMENTO_MS = 30_000;
/** Sem batimento ha mais que isto: worker parado ou travado. */
export const BATIMENTO_VELHO_MS = 2 * 60_000;
/** Linha de processo que ja saiu: a limpeza de hora em hora apaga. */
export const BATIMENTO_APAGAR_MS = 86_400_000;

/**
 * Grava o primeiro batimento (espera) e renova a cada `intervaloMs`; para no `stop()` da fila.
 * @param {import("../data/types.mjs").Db} db
 * @param {{ aoParar?: (fn: () => any) => void }} jobs
 * @param {{ role: string, intervaloMs?: number, id?: string, log?: any }} opts
 * @returns {Promise<() => Promise<void>>} para o batimento
 */
export async function iniciarBatimento(db, jobs, { role, intervaloMs = BATIMENTO_MS, id, log = console }) {
  const host = os.hostname();
  const meuId = id || `wrk_${crypto.randomBytes(6).toString("hex")}`;
  const inicio = new Date().toISOString();
  let parado = false;
  const bater = async () => {
    if (parado) return;
    const agora = new Date().toISOString();
    await db.run(
      `INSERT INTO worker_heartbeats (id, host, pid, role, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET seen_at = excluded.seen_at`,
      [meuId, host, process.pid, String(role), inicio, agora],
    );
  };
  try {
    await bater();
  } catch (e) {
    log.error?.(`[worker] batimento nao gravado: ${/** @type {any} */ (e)?.message || e}`);
  }
  /** @type {Promise<void>|null} */
  let emCurso = null;
  const timer = setInterval(() => {
    if (emCurso) return; // banco lento: nao empilha batimentos
    emCurso = bater()
      .catch((e) => log.error?.(`[worker] batimento nao gravado: ${e?.message || e}`))
      .finally(() => {
        emCurso = null;
      });
  }, intervaloMs);
  timer.unref?.();
  // Espera o batimento em andamento: depois de parar nada mais e gravado (o db fecha em seguida).
  const parar = async () => {
    parado = true;
    clearInterval(timer);
    await emCurso;
  };
  jobs.aoParar?.(parar);
  return parar;
}

/**
 * Processos que gravaram batimento (o mais novo primeiro), com o estado de cada um.
 * @param {import("../data/types.mjs").Db} db
 * @param {{ agora?: number }} [opts]
 */
export async function lerBatimentos(db, { agora = Date.now() } = {}) {
  const rows = await db.all("SELECT id, host, pid, role, started_at, seen_at FROM worker_heartbeats ORDER BY seen_at DESC LIMIT 20");
  return rows.map((r) => ({
    id: r.id,
    host: r.host,
    pid: Number(r.pid),
    role: r.role,
    startedAt: r.started_at,
    lastSeenAt: r.seen_at,
    status: agora - Date.parse(r.seen_at) <= BATIMENTO_VELHO_MS ? "ok" : "stale",
  }));
}

/**
 * `ok` se algum worker bateu nos ultimos 2 min; senao (ou sem tabela legivel) `stale`.
 * @param {import("../data/types.mjs").Db} db
 * @param {{ agora?: number }} [opts]
 * @returns {Promise<'ok'|'stale'>}
 */
export async function estadoDoWorker(db, { agora = Date.now() } = {}) {
  const r = await db.one("SELECT MAX(seen_at) AS t FROM worker_heartbeats");
  const t = Date.parse(String(r?.t || ""));
  return Number.isFinite(t) && agora - t <= BATIMENTO_VELHO_MS ? "ok" : "stale";
}
