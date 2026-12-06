// Thread do `sus.sync` (revisão do M3b, I2): `importBdsiaPackage` é síncrono e leva minutos;
// rodando aqui, o event loop do worker segue livre (outras filas, heartbeat do pg-boss).
// Protocolo (o mesmo de qualquer módulo passado em `threadUrl`, inclusive o de teste):
//   workerData = opções do syncDatasusPackage
//   postMessage({ ok: true, result }) | postMessage({ ok: false, message })
import { parentPort, workerData } from "node:worker_threads";
import { closeSusDatabase, syncDatasusPackage } from "../datasus.mjs";

try {
  const result = await syncDatasusPackage(workerData || {});
  parentPort?.postMessage({ ok: true, result });
} catch (err) {
  parentPort?.postMessage({ ok: false, message: String(err?.message || err) });
} finally {
  // Fecha a conexão de escrita da thread (checkpoint do WAL) antes de sair.
  closeSusDatabase(workerData?.susDbPath);
}
