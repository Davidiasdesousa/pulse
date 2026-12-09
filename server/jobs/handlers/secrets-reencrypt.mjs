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
//   - platform_admins.totp_secret_enc: TOTP do superadmin (nao e de clinica) -> fica no enc1;
//   - users.totp_secret_enc: TOTP da equipe (frente SEG) -> ja nasce v2, preso ao id do usuario.
//
// Rotacao da chave mestra (M11a): com PULSO_SECRET_KEY_ANTERIOR no ambiente, o job tambem le os
// v2 de clinica e os enc1 da plataforma (TOTP) e regrava com a chave atual o que so abre com a
// anterior. Sem a anterior, so olha os `enc1:` de clinica, como antes (barato todo dia).
// Pix da clinica (`clinics.pix_key`) e chave publica de recebimento, nao segredo; o segredo do
// webhook de saida (`webhooks.secret`) continua em claro, como antes (pendencia da M10-T5).
import { tryLockResource } from "../../data/locks.mjs";
import { recifrarDaPlataforma, recifrarParaClinica, temChaveAnterior } from "../../secrets.mjs";

/** Colunas com segredo de clinica (a chave da tabela e clinic_id). */
export const SEGREDOS_POR_CLINICA = Object.freeze([
  { tabela: "wa_connections", coluna: "config_enc" },
  { tabela: "clinic_ai", coluna: "config_enc" },
]);

/**
 * [upstream-pront] Segredos de clinica com varias linhas por clinica: a chave do lote e o id da
 * linha e a clinica vem de outra coluna. user_certificates.key_pem_enc (chave privada do A1) ja
 * nasce no v2; o job so a regrava na rotacao da chave mestra.
 */
export const SEGREDOS_POR_LINHA = Object.freeze([{ tabela: "user_certificates", coluna: "key_pem_enc", chave: "id", colunaClinica: "clinic_id" }]);

/** Segredos da plataforma (enc1 com a chave mestra), so revistos na rotacao da chave. */
export const SEGREDOS_DA_PLATAFORMA = Object.freeze([{ tabela: "platform_admins", coluna: "totp_secret_enc", chave: "user_id" }]);

/**
 * [upstream-seg] Segredos v2 presos ao id da linha (nao a uma clinica): ja nascem no v2, entao so
 * entram na rotacao da chave mestra.
 */
export const SEGREDOS_DE_USUARIO = Object.freeze([{ tabela: "users", coluna: "totp_secret_enc", chave: "id" }]);

export const SECRETS_REENCRYPT_KEY = "secrets.reencrypt";

/**
 * @param {import("../../data/types.mjs").Db} db
 * @param {{ lote?: number, log?: any }} [opts]
 * @returns {Promise<{ recifrados: number, ilegiveis: number, ocupado: boolean, porTabela: Record<string, number> }>}
 */
export async function recifrarSegredos(db, { lote = 100, log = console } = {}) {
  const out = { recifrados: 0, ilegiveis: 0, ocupado: false, porTabela: /** @type {Record<string, number>} */ ({}) };
  const rotacao = temChaveAnterior();
  const alvos = [
    ...SEGREDOS_POR_CLINICA.map((t) => ({ ...t, chave: "clinic_id", colunaClinica: "clinic_id", clinica: true })),
    ...SEGREDOS_POR_LINHA.map((t) => ({ ...t, clinica: true })),
    ...(rotacao ? SEGREDOS_DA_PLATAFORMA.map((t) => ({ ...t, colunaClinica: "", clinica: false })) : []),
    // [upstream-seg] v2 preso ao id da linha: recifra como "clinica" com a chave da linha (cid = id).
    ...(rotacao ? SEGREDOS_DE_USUARIO.map((t) => ({ ...t, colunaClinica: "", clinica: true })) : []),
  ];
  for (const { tabela, coluna, chave, colunaClinica, clinica } of alvos) {
    out.porTabela[tabela] = 0;
    // Sem rotacao, so o formato antigo de clinica; na rotacao, todo valor preenchido.
    const filtro = clinica && !rotacao ? `${coluna} LIKE 'enc1:%'` : `${coluna} IS NOT NULL AND ${coluna} <> ''`;
    let depois = "";
    for (;;) {
      const r = await db.tx(async (tx) => {
        if (!(await tryLockResource(tx, "secrets-reencrypt", tabela))) return null;
        const linhas = await tx.all(
          `SELECT ${chave} AS id, ${colunaClinica || chave} AS cid, ${coluna} AS v FROM ${tabela} WHERE ${chave} > ? AND ${filtro} ORDER BY ${chave} LIMIT ?`,
          [depois, lote],
        );
        let feitos = 0;
        let ruins = 0;
        for (const l of linhas) {
          const novo = clinica ? recifrarParaClinica(l.v, l.cid) : recifrarDaPlataforma(l.v);
          if (novo === null) {
            ruins += 1;
            log.error?.(`[segredos] ${tabela}.${coluna} de ${l.id} nao abre com a chave mestra (nem com a anterior); ficou como estava`);
            continue;
          }
          if (novo === l.v) continue;
          const g = await tx.run(`UPDATE ${tabela} SET ${coluna} = ? WHERE ${chave} = ? AND ${coluna} = ?`, [novo, l.id, l.v]);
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
      depois = r.linhas[r.linhas.length - 1].id;
    }
  }
  if (out.recifrados || out.ilegiveis) log.log?.(`[segredos] recifrados=${out.recifrados} ilegiveis=${out.ilegiveis}`);
  return out;
}

/** @param {{ db: import("../../data/types.mjs").Db, log?: any }} deps */
export function createSecretsReencryptHandler({ db, log = console }) {
  return async (data) => recifrarSegredos(db, { lote: Number(data?.lote) > 0 ? Math.min(Number(data.lote), 1000) : 100, log });
}
