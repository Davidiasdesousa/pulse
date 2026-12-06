#!/usr/bin/env node
/**
 * Regrava o webhook das instancias do WhatsApp gerenciado (M11a). Use depois de trocar a origem
 * publica (PULSO_PUBLIC_URL ou PULSO_EVOLUTION_WEBHOOK_BASE): a Evolution continua chamando a URL
 * velha ate cada instancia receber a nova. Cada instancia ganha um token novo, com a mesma rotacao
 * do Conectar (o token anterior vale ate a Evolution aceitar o novo e mais 5 min). A sessao do
 * WhatsApp nao cai.
 *
 *   node scripts/evolution-webhooks.mjs --regravar                      (ensaio: so lista)
 *   node scripts/evolution-webhooks.mjs --regravar --aplicar            (regrava todas)
 *   node scripts/evolution-webhooks.mjs --regravar --aplicar --clinica <id>
 *
 * Ambiente: DATABASE_URL, PULSO_EVOLUTION_URL, PULSO_EVOLUTION_API_KEY e a origem nova em
 * PULSO_EVOLUTION_WEBHOOK_BASE (ou PULSO_PUBLIC_URL). Sai 1 se alguma instancia falhar.
 */
import { pathToFileURL } from "node:url";
import { MANAGED } from "../server/wa/evolution-managed.mjs";
import { nomeDaInstancia } from "../server/wa/evolution-client.mjs";

const USO = "Uso: node scripts/evolution-webhooks.mjs --regravar [--aplicar] [--clinica <id>]";

/** Origem que a Evolution usa para chamar o Pulso (a mesma regra do Conectar em producao). */
export function origemDoWebhook(env = process.env) {
  return String(env.PULSO_EVOLUTION_WEBHOOK_BASE || "").trim() || String(env.PULSO_PUBLIC_URL || "").trim();
}

/**
 * @param {{ db: import("../server/data/types.mjs").Db, wa: { regravarWebhookManaged: Function }, base: string, clinicId?: string|null, aplicar?: boolean, log?: { log: Function, error: Function } }} p
 * @returns {Promise<{ instancias: number, regravadas: number, puladas: number, falhas: number }>}
 */
export async function regravarWebhooks({ db, wa, base, clinicId = null, aplicar = false, log = console }) {
  if (!base) throw new Error("Defina PULSO_EVOLUTION_WEBHOOK_BASE ou PULSO_PUBLIC_URL com a origem nova.");
  const linhas = await db.all(
    `SELECT clinic_id, managed_state FROM wa_connections
      WHERE provider = ? AND managed_token_hash IS NOT NULL${clinicId ? " AND clinic_id = ?" : ""} ORDER BY clinic_id`,
    clinicId ? [MANAGED, clinicId] : [MANAGED],
  );
  const out = { instancias: linhas.length, regravadas: 0, puladas: 0, falhas: 0 };
  const destino = (id) => `${base.replace(/\/+$/, "")}/api/public/whatsapp/${encodeURIComponent(id)}/webhook?token=<novo>`;
  for (const l of linhas) {
    const nome = nomeDaInstancia(l.clinic_id);
    if (!aplicar) {
      log.log(`ensaio: ${nome} (${l.managed_state || "sem estado"}) -> ${destino(l.clinic_id)}`);
      continue;
    }
    try {
      const r = await wa.regravarWebhookManaged(l.clinic_id, { webhookBase: base });
      if (r?.ok) {
        out.regravadas += 1;
        log.log(`ok: ${nome} -> ${destino(l.clinic_id)}`);
      } else {
        out.puladas += 1;
        log.log(`pulada: ${nome} (${r?.pulado === "ocupado" ? "conexao em andamento; rode de novo em 2 min" : "saiu do gerenciado"})`);
      }
    } catch (e) {
      out.falhas += 1;
      log.error(`falhou: ${nome}: ${/** @type {any} */ (e)?.message || e} (o token anterior continua valendo; rode de novo)`);
    }
  }
  log.log(
    aplicar
      ? `${out.regravadas} regravada(s), ${out.puladas} pulada(s), ${out.falhas} falha(s) de ${out.instancias}`
      : `ensaio: ${out.instancias} instancia(s) seriam regravadas para ${base}. Rode com --aplicar para regravar.`,
  );
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const arg = (nome) => {
    const i = args.indexOf(`--${nome}`);
    return i > -1 ? args[i + 1] : undefined;
  };
  if (args.includes("--help") || args.includes("-h") || !args.includes("--regravar")) {
    console.log(USO);
    process.exit(args.includes("--regravar") || args.includes("--help") || args.includes("-h") ? 0 : 1);
  }
  const clinicId = arg("clinica") || null;
  if (args.includes("--clinica") && !clinicId) {
    console.error(USO);
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL nao definida");
    process.exit(1);
  }
  const base = origemDoWebhook();
  if (!base) {
    console.error("Defina PULSO_EVOLUTION_WEBHOOK_BASE ou PULSO_PUBLIC_URL com a origem nova.");
    process.exit(1);
  }
  const { evolutionDoAmbiente } = await import("../server/wa/evolution-client.mjs");
  const evolution = evolutionDoAmbiente();
  if (!evolution) {
    console.error("Defina PULSO_EVOLUTION_URL e PULSO_EVOLUTION_API_KEY.");
    process.exit(1);
  }
  const { createPgDb } = await import("../server/data/pg.mjs");
  const { createWhatsAppService } = await import("../server/whatsapp.mjs");
  const db = createPgDb(process.env.DATABASE_URL, { max: 2 });
  try {
    // Sem storage: a regravacao nao mexe em midia.
    const wa = createWhatsAppService(db, { evolution, storage: /** @type {any} */ (null), log: console });
    const r = await regravarWebhooks({ db, wa, base, clinicId, aplicar: args.includes("--aplicar") });
    process.exitCode = r.falhas ? 1 : 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
