// Thread falsa do sus.sync para os testes (mesmo protocolo de server/jobs/sus-sync-thread.mjs):
// trava a thread com trabalho síncrono por `filename` ms (padrão 1200), como o importBdsiaPackage.
// `filename: "falha"` devolve falha da sincronização; `"importou"`, uma importação feita.
import { parentPort, workerData } from "node:worker_threads";

if (workerData?.filename === "falha") {
  parentPort?.postMessage({ ok: false, message: "Nenhum pacote BDSIA (falso)." });
} else if (workerData?.filename === "importou") {
  parentPort?.postMessage({ ok: true, result: { skipped: false, filename: "BDSIA202611b.exe" } });
} else {
  const ms = Number(workerData?.filename) || 1200;
  const fim = Date.now() + ms;
  let voltas = 0;
  while (Date.now() < fim) voltas += 1;
  parentPort?.postMessage({ ok: true, result: { lento: true, ms, voltas: voltas > 0 } });
}
