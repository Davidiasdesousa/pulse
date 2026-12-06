import { syncDatasusPackage } from "../../datasus.mjs";

/** Uma sincronização por vez entre todas as instâncias (fila `exclusive` + esta chave). */
export const SUS_SYNC_KEY = "sus.sync";

/**
 * `sus.sync`: baixa (FTP do DATASUS) e indexa um pacote BDSIA em sus.sqlite (spec §4.3, M3-T7).
 * Roda só no worker, que é quem escreve na base SUS; a API abre o arquivo em somente leitura.
 * Pedido pelo botão do Radar SUS (POST /api/admin/sus/sync) e pelo cron mensal (dia 5).
 * O resultado (pacote, competências, contagens) fica no job para a tela de acompanhamento.
 *
 * @param {{ susDbPath?: string, datasusDir?: string }} deps
 */
export function createSusSyncHandler({ susDbPath, datasusDir }) {
  return async (data = {}) => {
    const source = ["auto", "local", "ftp"].includes(String(data.source || "auto")) ? String(data.source || "auto") : "auto";
    return await syncDatasusPackage({
      filename: data.filename ? String(data.filename).trim() : null,
      source,
      force: Boolean(data.force),
      ...(susDbPath ? { susDbPath } : {}),
      ...(datasusDir ? { packagesDir: datasusDir } : {}),
    });
  };
}
