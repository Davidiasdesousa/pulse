// `secrets.reencrypt` (M10-T2, spec §7): passa os segredos de clinica do formato antigo (`enc1:`,
// chave mestra) para o v2 (chave da clinica por HKDF, server/secrets.mjs). Idempotente: so le o
// que ainda esta em `enc1:` e grava com UPDATE condicional (o valor lido continua la), entao rodar
// duas vezes, ou junto com uma gravacao da tela, nao estraga nada. Em lotes (keyset por
// clinic_id), cada lote numa tx com a trava `secrets-reencrypt:<tabela>` (tentativa sem esperar:
// outra execucao no meio = esta para e devolve `ocupado`). Fila `exclusive` com singletonKey.
//
// Campos cifrados do banco (todos os `*_enc`):
//   - wa_connections.config_enc: credenciais do WhatsApp (Meta, WAHA, Z-API, UAZAPI, marca do
//     gerenciado) por clinica -> v2;
//   - clinic_ai.config_enc: chave e endpoint do provedor de IA por clinica -> v2;
//   - platform_admins.totp_secret_enc: TOTP do superadmin (nao e de clinica) -> fica no enc1.
// Pix da clinica (`clinics.pix_key`) e chave publica de recebimento, nao segredo; o segredo do
// webhook de saida (`webhooks.secret`) continua em claro, como antes (pendencia da M10-T5).
import { tryLockResource } from "../../data/locks.mjs";
import { recifrarParaClinica } from "../../secrets.mjs";

/** Colunas com segredo de clinica (a chave da tabela e clinic_id). */
export const SEGREDOS_POR_CLINICA = Object.freeze([
  { tabela: "wa_connections", coluna: "config_enc" },
  { tabela: "clinic_ai", coluna: "config_enc" },
]);

export const SECRETS_REENCRYPT_KEY = "secrets.reencrypt";

/**
 * @param {import("../../data/types.mjs").Db} db
 * @param {{ lote?: number, log?: any }} [opts]
 * @returns {Promise<{ recifrados: number, ilegiveis: number, ocupado: boolean, porTabela: Record<string, number> }>}
 */
export async function recifrarSegredos(db, { lote = 100, log = console } = {}) {
  const out = { recifrados: 0, ilegiveis: 0, ocupado: false, porTabela: /** @type {Record<string, number>} */ ({}) };
  for (const { tabela, coluna } of SEGREDOS_POR_CLINICA) {
    out.porTabela[tabela] = 0;
    let depois = "";
    for (;;) {
      const r = await db.tx(async (tx) => {
        if (!(await tryLockResource(tx, "secrets-reencrypt", tabela))) return null;
        const linhas = await tx.all(
          `SELECT clinic_id, ${coluna} AS v FROM ${tabela} WHERE clinic_id > ? AND ${coluna} LIKE 'enc1:%' ORDER BY clinic_id LIMIT ?`,
          [depois, lote],
        );
        let feitos = 0;
        let ruins = 0;
        for (const l of linhas) {
          const novo = recifrarParaClinica(l.v, l.clinic_id);
          if (novo === null) {
            ruins += 1;
            log.error?.(`[segredos] ${tabela}.${coluna} da clinica ${l.clinic_id} nao abre com a chave mestra; ficou como estava`);
            continue;
          }
          if (novo === l.v) continue;
          const g = await tx.run(`UPDATE ${tabela} SET ${coluna} = ? WHERE clinic_id = ? AND ${coluna} = ?`, [novo, l.clinic_id, l.v]);
          feitos += g.changes;
        }
        return { linhas, feitos, ruins };
      });
      if (!r) {
        out.ocupado = true;
        return out;
      }
      out.recifrados += r.feitos;
      out.porTabela[tabela] += r.feitos;
      out.ilegiveis += r.ruins;
      if (r.linhas.length < lote) break;
      depois = r.linhas[r.linhas.length - 1].clinic_id;
    }
  }
  if (out.recifrados || out.ilegiveis) log.log?.(`[segredos] recifrados=${out.recifrados} ilegiveis=${out.ilegiveis}`);
  return out;
}

/** @param {{ db: import("../../data/types.mjs").Db, log?: any }} deps */
export function createSecretsReencryptHandler({ db, log = console }) {
  return async (data) => recifrarSegredos(db, { lote: Number(data?.lote) > 0 ? Math.min(Number(data.lote), 1000) : 100, log });
}
