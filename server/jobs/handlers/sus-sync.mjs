import { Worker } from "node:worker_threads";
import { limparRestosDoSync, podarPacotesBaixados } from "../../datasus.mjs";

/** Uma sincronização por vez entre todas as instâncias (fila `exclusive` + esta chave). */
export const SUS_SYNC_KEY = "sus.sync";

const THREAD_URL = new URL("../sus-sync-thread.mjs", import.meta.url);

export class SusSyncInterrompido extends Error {
  constructor() {
    super("sus.sync interrompido: o worker está parando (o job volta para a fila)");
    this.code = "SUS_SYNC_INTERROMPIDO";
  }
}

/**
 * `sus.sync`: baixa (FTP do DATASUS) e indexa um pacote BDSIA em sus.sqlite (spec §4.3, M3-T7).
 * Roda só no worker, que é quem escreve na base SUS; a API abre o arquivo em somente leitura.
 * Pedido pelo botão do Radar SUS (POST /api/admin/sus/sync) e pelo cron mensal (dia 5).
 *
 * Revisão do M3b (I2): a importação roda numa `worker_thread` (o handler só espera a mensagem
 * dela), então o event loop do worker não trava por minutos. `parar()` (ligado ao `stop()` da
 * fila) termina a thread: o handler lança `SusSyncInterrompido` e o job volta para retentativa.
 * Falha da própria sincronização (sem pacote, FTP fora) não retenta: o job termina com
 * `{ falhou: true, message }` e a rota de acompanhamento mostra como falha.
 *
 * Revisao M11 (filas, I-1): importacao que deu certo poda a pasta dos pacotes (fica com os 2 mais
 * novos); a pasta e o volume dividido entre a API e o worker.
 *
 * @param {{ susDbPath?: string, datasusDir?: string, threadUrl?: URL, log?: any, limpar?: (o: any) => string[], podar?: (o: any) => string[] }} deps
 */
export function createSusSyncHandler({ susDbPath, datasusDir, threadUrl = THREAD_URL, log = console, limpar = limparRestosDoSync, podar = podarPacotesBaixados }) {
  /** @type {Set<{ worker: Worker, interrompido: boolean }>} */
  const ativas = new Set();

  const handler = async (data = {}) => {
    const source = ["auto", "local", "ftp"].includes(String(data.source || "auto")) ? String(data.source || "auto") : "auto";
    const opts = {
      filename: data.filename ? String(data.filename).trim() : null,
      source,
      force: Boolean(data.force),
      ...(susDbPath ? { susDbPath } : {}),
      ...(datasusDir ? { packagesDir: datasusDir } : {}),
    };
    // Sincronização que caiu no meio (worker morto) deixa extração e download parcial no disco.
    try {
      const apagados = limpar(datasusDir ? { packagesDir: datasusDir } : {});
      if (apagados.length) log.log?.(`[sus.sync] restos de sincronização anterior apagados: ${apagados.length}`);
    } catch (err) {
      log.error?.(`[sus.sync] limpeza dos restos falhou: ${err?.message || err}`);
    }
    /** @type {{ ok: boolean, result?: any, message?: string }} */
    const resposta = await new Promise((resolve, reject) => {
      const t = { worker: new Worker(threadUrl, { workerData: opts }), interrompido: false };
      ativas.add(t);
      let msg = null;
      t.worker.once("message", (m) => (msg = m));
      t.worker.once("error", (err) => {
        ativas.delete(t);
        reject(t.interrompido ? new SusSyncInterrompido() : err);
      });
      t.worker.once("exit", (code) => {
        ativas.delete(t);
        if (t.interrompido) return reject(new SusSyncInterrompido());
        if (msg) return resolve(msg);
        reject(new Error(`sus.sync: a thread saiu sem resposta (código ${code})`));
      });
    });
    if (!resposta.ok) {
      log.error?.(`[sus.sync] falhou: ${resposta.message}`);
      return { falhou: true, message: resposta.message };
    }
    // So depois de importar de fato (pacote ja indexado volta `skipped: true` e nao mexe na pasta).
    if (resposta.result?.skipped === false) {
      try {
        const podados = podar(datasusDir ? { packagesDir: datasusDir } : {});
        if (podados.length) log.log?.(`[sus.sync] pacotes antigos apagados: ${podados.length}`);
      } catch (err) {
        log.error?.(`[sus.sync] poda dos pacotes falhou: ${err?.message || err}`);
      }
    }
    return resposta.result;
  };

  /** Termina as threads em andamento (SIGTERM do worker). */
  handler.parar = async () => {
    await Promise.allSettled(
      [...ativas].map((t) => {
        t.interrompido = true;
        return t.worker.terminate();
      }),
    );
  };
  return handler;
}
