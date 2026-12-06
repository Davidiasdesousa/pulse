// Processo worker (spec §4.2, D7): consome as filas do pg-boss. Usa o mesmo createApp da API
// (mesmos serviços de WhatsApp, IA e equipe), só não escuta HTTP. SIGTERM/SIGINT param de pegar
// jobs novos, esperam os em andamento e fecham o banco.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./index.mjs";

/**
 * @param {{ databaseUrl?: string, log?: any, sinais?: boolean }} [opts]
 * @returns {Promise<{ stop: () => Promise<void>, jobs: import("./jobs/boss.mjs").Jobs }>}
 */
export async function startWorker({ databaseUrl = process.env.DATABASE_URL, log = console, sinais = true } = {}) {
  if (!databaseUrl) throw new Error("worker: DATABASE_URL nao definida (a fila mora no Postgres)");
  const { db, jobs } = await createApp({ databaseUrl, role: "worker", silent: false });
  log.log?.(`[worker] fila ${jobs.driver} consumindo`);
  let parando = null;
  const stop = () => {
    parando ??= (async () => {
      await jobs.stop().catch((e) => log.error?.(`[worker] erro ao parar a fila: ${e?.message || e}`));
      await db.close().catch(() => {});
    })();
    return parando;
  };
  if (sinais) {
    for (const sinal of ["SIGTERM", "SIGINT"]) {
      process.once(sinal, () => {
        log.log?.(`[worker] ${sinal}: terminando os jobs em andamento`);
        stop().finally(() => process.exit(0));
      });
    }
  }
  return { stop, jobs };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  await startWorker();
}
