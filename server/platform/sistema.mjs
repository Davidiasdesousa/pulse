// Leituras do /system do superadmin (M6-T7) ligadas ao que a trilha A trouxe na integracao: a
// fila (pg-boss, M3) e as instancias do WhatsApp gerenciado (Evolution, M5). So contagens e
// estados: nada de payload de job (tem dado pessoal) nem dado clinico (Q17).
import { DEAD_LETTER, QUEUES } from "../jobs/boss.mjs";
import { nomeDaInstancia } from "../wa/evolution-client.mjs";
import { MANAGED } from "../wa/evolution-managed.mjs";

/**
 * Filas do pg-boss (mesmo Postgres do app): por fila, pendentes (created + retry), ativas,
 * falhas guardadas (state failed) e o que caiu na fila de falhas (`*.dead`, ninguem consome).
 * O `sus.sync` termina `completed` com `{ falhou }` quando a importacao falha (M3-T7): conta como
 * falha nos ultimos 7 dias.
 * @param {import("../data/types.mjs").Db} db
 * @returns {Promise<{queues: Array<{name: string, pending: number, active: number, failed: number, dead: number|null}>|null, reason?: string}>}
 */
export async function lerFilas(db) {
  let rows;
  let susFalhou;
  try {
    rows = await db.all("SELECT name, state, COUNT(*) AS n FROM pgboss.job GROUP BY name, state");
    susFalhou = await db.one(
      `SELECT COUNT(*) AS n FROM pgboss.job
        WHERE name = ? AND state = 'completed' AND output->>'falhou' = 'true' AND completed_on > now() - interval '7 days'`,
      [QUEUES.SUS_SYNC],
    );
  } catch (e) {
    console.error?.(`[sistema] fila ilegivel: ${/** @type {any} */ (e)?.message || e}`);
    return { queues: null, reason: "fila indisponível" };
  }
  /** @type {Map<string, Record<string, number>>} */
  const porFila = new Map();
  for (const r of rows) {
    const m = porFila.get(r.name) || {};
    m[r.state] = (m[r.state] || 0) + Number(r.n);
    porFila.set(r.name, m);
  }
  const conta = (nome, ...estados) => estados.reduce((s, e) => s + (porFila.get(nome)?.[e] || 0), 0);
  const queues = Object.values(QUEUES).map((name) => {
    const morta = DEAD_LETTER[name];
    return {
      name,
      pending: conta(name, "created", "retry"),
      active: conta(name, "active"),
      failed: conta(name, "failed") + (name === QUEUES.SUS_SYNC ? Number(susFalhou?.n || 0) : 0),
      // Fila de falhas: tudo o que esta guardado nela (nao ha consumidor).
      dead: morta ? conta(morta, "created", "retry", "active", "failed", "completed") : null,
    };
  });
  return { queues };
}

/** Promessa com prazo: a tela do sistema nao espera uma Evolution travada. */
function comPrazo(p, ms) {
  let timer;
  return Promise.race([
    p,
    new Promise((_, falha) => {
      timer = setTimeout(() => falha(new Error(`sem resposta em ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Quantas instancias o /system confere ao vivo na Evolution (o resto fica com o estado gravado). */
const MAX_AO_VIVO = 25;

/**
 * Instancias do WhatsApp gerenciado: o estado gravado pelos eventos da Evolution
 * (`wa_connections.managed_state`, M5-T3) e, com a Evolution configurada, o estado ao vivo
 * (`connectionState`) das primeiras 25, com prazo de 3 s cada.
 * @param {import("../data/types.mjs").Db} db
 * @param {{evolution?: {state: (nome: string) => Promise<string>}|null, prazoMs?: number}} [opts]
 * @returns {Promise<{instances: Array<{clinicId: string, status: string, stored: string|null, since: string|null, error: string|null, live: boolean}>|null, reason?: string, configured?: boolean}>}
 */
export async function lerEvolution(db, { evolution = null, prazoMs = 3000 } = {}) {
  let rows;
  try {
    rows = await db.all(
      `SELECT clinic_id, managed_state, managed_state_at, managed_error FROM wa_connections
        WHERE provider = ? OR managed_token_hash IS NOT NULL ORDER BY clinic_id LIMIT 500`,
      [MANAGED],
    );
  } catch (e) {
    console.error?.(`[sistema] wa_connections ilegivel: ${/** @type {any} */ (e)?.message || e}`);
    return { instances: null, reason: "estado das instâncias indisponível" };
  }
  if (!evolution && !rows.length) return { instances: null, reason: "Evolution não configurada (PULSO_EVOLUTION_URL)", configured: false };
  const aoVivo = new Map();
  if (evolution) {
    const alvos = rows.slice(0, MAX_AO_VIVO);
    const r = await Promise.allSettled(alvos.map((row) => comPrazo(evolution.state(nomeDaInstancia(row.clinic_id)), prazoMs)));
    r.forEach((x, i) => {
      if (x.status === "fulfilled") aoVivo.set(alvos[i].clinic_id, String(x.value));
    });
  }
  return {
    configured: Boolean(evolution),
    instances: rows.map((row) => ({
      clinicId: row.clinic_id,
      status: aoVivo.get(row.clinic_id) || row.managed_state || "desconhecido",
      stored: row.managed_state || null,
      since: row.managed_state_at || null,
      error: row.managed_error ? String(row.managed_error).slice(0, 200) : null,
      live: aoVivo.has(row.clinic_id),
    })),
  };
}

// MRR e validacao de plano: ligados ao catalogo da M7-T1 (server/billing/planos.mjs).
export { estimarMrr, planoExiste } from "../billing/planos.mjs";

/** Limites que o superadmin pode sobrescrever (os mesmos do `assertLimit`, M7-T3). */
export { LIMITES } from "../billing/catalogo.mjs";
