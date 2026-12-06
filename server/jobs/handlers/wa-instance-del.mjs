import { isEvolutionError } from "../../wa/evolution-client.mjs";

/** Nome de instancia da plataforma (`nomeDaInstancia`): o job so mexe nas do Pulso. */
const NOME_RE = /^pulso_[\w-]{1,80}$/;

/** singletonKey do job (um por instancia na fila ou rodando). */
export const chaveWaInstanceDel = (nome) => `wa-instance-del:${nome}`;

/**
 * Logout e remocao da instancia na Evolution. Instancia que nao existe (404) ou ja desconectada
 * (400 "not connected") no logout segue para o remove; o remove de instancia que nao existe
 * tambem conta como feito. Qualquer outra falha lanca. Fora de tx (I/O externo).
 * @param {{ logout: (n: string) => Promise<any>, remove: (n: string) => Promise<any> }} evolution
 * @param {string} nome
 */
export async function removerInstancia(evolution, nome) {
  try {
    await evolution.logout(nome);
  } catch (err) {
    if (!isEvolutionError(err, "EVOLUTION_NOT_FOUND") && !isEvolutionError(err, "EVOLUTION_HTTP")) throw err;
  }
  try {
    await evolution.remove(nome);
  } catch (err) {
    if (!isEvolutionError(err, "EVOLUTION_NOT_FOUND")) throw err;
  }
}

/**
 * `wa.instance.del` (revisao M11, filas, menor 5): apaga da Evolution a instancia `pulso_<clinica>`
 * que nao saiu no purge da conta (rede, Evolution fora, worker sem PULSO_EVOLUTION_URL). O payload
 * e so o nome (`{ instance }`), sem `clinicId`: a clinica ja nao existe. Falha lanca e a fila
 * tenta de novo (politica em boss.mjs); a ultima falha fica no /system.
 * @param {{ wa?: { evolution?: any } | null }} deps
 */
export function createWaInstanceDelHandler({ wa = null }) {
  return async ({ instance } = {}) => {
    const nome = String(instance || "");
    if (!NOME_RE.test(nome)) return { ignorado: "nome_invalido" };
    const evolution = wa?.evolution;
    if (!evolution) throw new Error("Evolution nao configurada neste worker (PULSO_EVOLUTION_URL)");
    await removerInstancia(evolution, nome);
    return { removida: nome };
  };
}
