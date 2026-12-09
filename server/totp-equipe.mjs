// Segundo fator (TOTP) da equipe da clinica (frente SEG, porte do projeto original). Reaproveita o
// TOTP do superadmin (server/platform/totp.mjs, RFC 6238, janela de 1 passo).
//
// - O segredo fica no cofre (server/secrets.mjs) no formato v2, com a subchave e o AAD presos ao
//   id do usuario: o cifrado de uma pessoa nao abre (nem serve) na linha de outra. A pessoa pode
//   ser de varias clinicas, entao a chave nao e a de uma clinica.
// - Codigos de recuperacao: 8 de 10 caracteres (50 bits), guardados so como HMAC com subchave do
//   cofre (`assinar`): quem copia so o banco nao consegue testar codigos fora do sistema.
// - Um codigo TOTP vale uma vez (`totp_last_step` so sobe, UPDATE condicional) e um de
//   recuperacao tambem (troca da lista com compare-and-swap).
import crypto from "node:crypto";
import { safeJsonParse } from "./db.mjs";
import { assinar, assinaturaConfere, decryptSecret, encryptSecret } from "./secrets.mjs";
import { novoSegredoTotp, otpauthUri, totpVerify } from "./platform/totp.mjs";

export const EMISSOR_TOTP = "Bio Leitura";
export const QTD_CODIGOS_RECUPERACAO = 8;
const ALFABETO_RECUPERACAO = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sem 0/O, 1/I

export { novoSegredoTotp };

/** @param {string} segredo base32 @param {string} userId */
export function cifrarSegredoTotp(segredo, userId) {
  return encryptSecret(segredo, { clinicId: String(userId) });
}

/** @param {string} cifrado @param {string} userId */
export function abrirSegredoTotp(cifrado, userId) {
  return decryptSecret(cifrado, { clinicId: String(userId) });
}

/** URI otpauth:// com o emissor da marca. */
export function uriDoAutenticador(segredo, email) {
  return otpauthUri({ secret: segredo, conta: email, emissor: EMISSOR_TOTP });
}

/** Codigos de recuperacao no formato XXXXX-XXXXX. */
export function gerarCodigosRecuperacao(qtd = QTD_CODIGOS_RECUPERACAO) {
  const out = [];
  for (let i = 0; i < qtd; i += 1) {
    const bytes = crypto.randomBytes(10);
    const cru = Array.from(bytes, (b) => ALFABETO_RECUPERACAO[b % ALFABETO_RECUPERACAO.length]).join("");
    out.push(`${cru.slice(0, 5)}-${cru.slice(5)}`);
  }
  return out;
}

export function normalizarCodigoRecuperacao(raw) {
  return String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const textoRecuperacao = (userId, codigo) => `totp-recuperacao:${userId}:${normalizarCodigoRecuperacao(codigo)}`;

/** HMAC (subchave do cofre) do codigo, preso ao usuario. */
export function hashRecuperacao(userId, codigo) {
  return assinar(textoRecuperacao(userId, codigo));
}

/** Lista de HMACs guardada na linha do usuario. */
export function listaRecuperacao(row) {
  const lista = safeJsonParse(row?.totp_recovery_hashes_json, []);
  return Array.isArray(lista) ? lista.filter((h) => typeof h === "string") : [];
}

/**
 * Confere o codigo (TOTP ou de recuperacao) de quem tem o 2FA ligado e o CONSOME.
 * @param {import("./data/types.mjs").Db} db
 * @param {{id: string, totp_secret_enc: string, totp_recovery_hashes_json?: string}} row linha de users
 * @param {string} codigo
 * @returns {Promise<{ok: true, metodo: 'totp'|'recuperacao'} | {ok: false, reusado: boolean}>}
 */
export async function conferirSegundoFator(db, row, codigo) {
  const bruto = String(codigo || "").trim().slice(0, 40);
  if (!bruto) return { ok: false, reusado: false };
  const segredo = abrirSegredoTotp(row.totp_secret_enc, row.id);
  const passo = segredo ? totpVerify(segredo, bruto, 1) : null;
  if (passo !== null) {
    const r = await db.run(
      "UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_enabled = 1 AND (totp_last_step IS NULL OR totp_last_step < ?)",
      [passo, row.id, passo],
    );
    return r.changes === 1 ? { ok: true, metodo: "totp" } : { ok: false, reusado: true };
  }
  const norm = normalizarCodigoRecuperacao(bruto);
  if (norm.length < 10) return { ok: false, reusado: false };
  // Relida no banco (a linha da sessao pode estar velha); troca so se ninguem mexeu no meio.
  const atual = await db.one("SELECT totp_recovery_hashes_json FROM users WHERE id = ? AND totp_enabled = 1", [row.id]);
  if (!atual) return { ok: false, reusado: false };
  const lista = listaRecuperacao(atual);
  const texto = textoRecuperacao(row.id, norm);
  const idx = lista.findIndex((h) => assinaturaConfere(texto, h));
  if (idx < 0) return { ok: false, reusado: false };
  const resto = lista.filter((_, i) => i !== idx);
  const r = await db.run("UPDATE users SET totp_recovery_hashes_json = ? WHERE id = ? AND totp_recovery_hashes_json = ?", [
    JSON.stringify(resto),
    row.id,
    atual.totp_recovery_hashes_json,
  ]);
  return r.changes === 1 ? { ok: true, metodo: "recuperacao" } : { ok: false, reusado: true };
}
