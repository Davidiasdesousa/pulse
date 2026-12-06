// Exportacao total da clinica (M10-T3, spec §7, LGPD; DUVIDAS Q16). Um pacote ZIP por clinica:
//   LEIAME.txt, manifesto.json
//   conta/conta.json, conta/assinaturas.json      (so a conta da clinica; sem ids do Asaas)
//   dados/<tabela>.json                            (so as linhas da clinica; segredos fora)
//   arquivos/<area>/<nome>                         (storage da clinica, menos exports/)
// O pacote vai para o storage em `clinics/<id>/exports/<exportId>.zip` e o dono da conta recebe
// por e-mail um link assinado (HMAC com a chave do cofre) que vale 72 h. O download e por stream.
//
// Quem pede: o dono da conta ("Minha conta"), o superadmin (com motivo, auditado) e o offboarding
// (aviso final D-7 e, se faltar, o purge; M10-T4). O job `tenant.export` faz o pacote fora de tx;
// a fila tenta de novo se o storage falhar (pacote pronto nao e refeito).
import crypto from "node:crypto";
import { buffer } from "node:stream/consumers";
import { lockResource } from "../data/locks.mjs";
import { makeId } from "../db.mjs";
import { QUEUES } from "../jobs/boss.mjs";
import { assinar, assinaturaConfere } from "../secrets.mjs";
import { origemDoApp } from "../security.mjs";
import { isNotFound, prefixoDaClinica, storageKey } from "../storage/index.mjs";
import { criarZip } from "./zip.mjs";

/** Validade do link do pacote (72 h). */
export const VALIDADE_LINK_MS = 72 * 3600 * 1000;
/** Pedido pendente mais novo que isto barra um pedido novo da mesma conta. */
export const PEDIDO_EM_ANDAMENTO_MS = 60 * 60 * 1000;
export const ORIGENS = Object.freeze(["owner", "platform", "offboarding"]);

/**
 * Coluna com segredo nunca sai no pacote: tokens de link do paciente e de webhook, segredos
 * cifrados, hashes de senha e de chave de API, segredo do webhook de saida, QR do WhatsApp.
 */
const COLUNA_SEGREDO = /(^|_)(token|secret)$|_enc$|_hash(_prev)?$|^managed_qr$/;
export const ehColunaSegredo = (c) => COLUNA_SEGREDO.test(String(c));

/**
 * Tabelas da clinica no pacote. `sql` recebe o id da clinica (um `?`). Sem `sql`: `clinic_id = ?`.
 * Toda tabela com `clinic_id` precisa estar aqui ou em FORA_DA_EXPORTACAO (o teste confere no
 * schema do banco, para tabela nova nao ficar de fora sem decisao).
 */
export const TABELAS_DA_CLINICA = Object.freeze([
  { tabela: "clinics", sql: "SELECT * FROM clinics WHERE id = ?" },
  { tabela: "usuarios", sql: "SELECT u.id, u.name, u.email, u.active, u.email_verified_at, u.created_at FROM users u JOIN clinic_members m ON m.user_id = u.id WHERE m.clinic_id = ? ORDER BY u.id" },
  { tabela: "clinic_members" },
  { tabela: "professionals" },
  { tabela: "services" },
  { tabela: "patients" },
  { tabela: "appointments" },
  { tabela: "clinical_notes" },
  { tabela: "patient_problems" },
  { tabela: "exames" },
  { tabela: "anexos" },
  { tabela: "recepcao_tarefas" },
  { tabela: "proposals" },
  { tabela: "contracts" },
  { tabela: "transactions" },
  { tabela: "recovery_actions" },
  { tabela: "wa_connections" },
  { tabela: "wa_contacts" },
  { tabela: "wa_messages" },
  { tabela: "wa_departments" },
  { tabela: "wa_department_members", sql: "SELECT dm.* FROM wa_department_members dm JOIN wa_departments d ON d.id = dm.department_id WHERE d.clinic_id = ? ORDER BY dm.department_id, dm.user_id" },
  { tabela: "wa_ai_agents" },
  { tabela: "wa_agent_status" },
  { tabela: "wa_team_settings" },
  { tabela: "clinic_ai" },
  { tabela: "ai_usage" },
  { tabela: "clinic_domains" },
  { tabela: "api_keys" },
  { tabela: "webhooks" },
  { tabela: "webhook_logs" },
  { tabela: "audit_log" },
  { tabela: "impersonations" },
]);

/** Tabelas com `clinic_id` que ficam fora do pacote, com o motivo. */
export const FORA_DA_EXPORTACAO = Object.freeze({
  conversation_viewers: "presença na conversa (some em 60 s); não é registro da clínica",
  tenant_exports: "registro das próprias exportações (da plataforma)",
});

const DIA_HORA_BR = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
export const dataHoraBr = (iso) => (iso ? DIA_HORA_BR.format(new Date(iso)) : "");

/** Linhas sem as colunas de segredo. */
function semSegredos(linhas) {
  return linhas.map((l) => Object.fromEntries(Object.entries(l).filter(([k]) => !ehColunaSegredo(k))));
}

/**
 * Monta o pacote de uma clinica (fora de tx; leituras simples, uma por tabela).
 * @param {import("../data/types.mjs").Db} db
 * @param {import("../storage/common.mjs").Storage} storage
 * @param {{ clinicId: string, exportId: string, agora?: Date }} p
 * @returns {Promise<{ buf: Buffer, resumo: { tabelas: Record<string, number>, arquivos: number, bytesArquivos: number } }>}
 */
export async function montarPacote(db, storage, { clinicId, exportId, agora = new Date() }) {
  const clinica = await db.one("SELECT id, name, slug, account_id FROM clinics WHERE id = ?", [clinicId]);
  if (!clinica) throw Object.assign(new Error(`clinica ${clinicId} nao existe`), { code: "CLINIC_NOT_FOUND" });
  const zip = criarZip({ data: agora });
  const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
  /** @type {Record<string, number>} */
  const tabelas = {};
  for (const t of TABELAS_DA_CLINICA) {
    const linhas = semSegredos(await db.all(t.sql || `SELECT * FROM ${t.tabela} WHERE clinic_id = ? ORDER BY 1`, [clinicId]));
    tabelas[t.tabela] = linhas.length;
    await zip.adicionar(`dados/${t.tabela}.json`, json(linhas));
  }
  const conta = await db.one(
    "SELECT id, name, status, plan_id, trial_ends_at, grace_until, cancelled_at, created_at, updated_at FROM accounts WHERE id = ?",
    [clinica.account_id],
  );
  await zip.adicionar("conta/conta.json", json(conta || {}));
  const assinaturas = await db.all(
    "SELECT id, plan_id, status, current_period_end, next_due_date, cancelled_at, created_at, updated_at FROM subscriptions WHERE account_id = ? ORDER BY created_at",
    [clinica.account_id],
  );
  await zip.adicionar("conta/assinaturas.json", json(assinaturas));

  // Arquivos do storage da clinica (exames, anexos, site, WhatsApp). Os pacotes anteriores ficam
  // de fora (seriam uma copia dentro da copia).
  const prefixo = prefixoDaClinica(clinicId);
  const objetos = (await storage.list(prefixo)).filter((o) => !o.key.startsWith(`${prefixo}exports/`));
  let arquivos = 0;
  let bytesArquivos = 0;
  /** @type {string[]} */
  const sumiram = [];
  for (const o of objetos) {
    let conteudo;
    try {
      conteudo = await buffer((await storage.getStream(o.key)).stream);
    } catch (e) {
      // Apagado entre a lista e a leitura: segue sem ele (fica registrado no manifesto).
      if (isNotFound(e)) {
        sumiram.push(o.key.slice(prefixo.length));
        continue;
      }
      throw e;
    }
    await zip.adicionar(`arquivos/${o.key.slice(prefixo.length)}`, conteudo);
    arquivos += 1;
    bytesArquivos += conteudo.length;
  }

  const resumo = { tabelas, arquivos, bytesArquivos };
  await zip.adicionar(
    "manifesto.json",
    json({
      formato: 1,
      exportacao: exportId,
      geradaEm: agora.toISOString(),
      conta: conta ? { id: conta.id, name: conta.name } : null,
      clinica: { id: clinica.id, name: clinica.name, slug: clinica.slug },
      ...resumo,
      arquivosQueSumiram: sumiram,
      foraDoPacote: { ...FORA_DA_EXPORTACAO, segredos: "tokens, chaves, senhas e credenciais cifradas nunca saem" },
    }),
  );
  await zip.adicionar(
    "LEIAME.txt",
    [
      `Exportação total da clínica ${clinica.name} (${clinica.slug})`,
      `Gerada em ${dataHoraBr(agora.toISOString())} (horário de Brasília). Pacote ${exportId}.`,
      "",
      "dados/<tabela>.json   uma lista em JSON por tabela, só com as linhas desta clínica",
      "conta/                 a conta e as assinaturas",
      "arquivos/              exames, anexos, fotos do site e mídias do WhatsApp",
      "manifesto.json         contagens e o que ficou de fora",
      "",
      "Tokens, chaves de API, senhas e credenciais de integração não saem no pacote.",
      "O prontuário é de guarda da clínica (Lei 13.787/2018): guarde este arquivo em local seguro.",
      "",
    ].join("\n"),
  );
  return { buf: zip.finalizar(), resumo };
}

// ---------------------------------------------------------------------------
// Link assinado
// ---------------------------------------------------------------------------

const textoAssinado = (id, ate) => `tenant-export:${id}:${ate}`;

/** Link de download do pacote (vale ate `expires_at`). */
export function linkDoPacote(origem, row) {
  const ate = Date.parse(row.expires_at);
  return `${String(origem).replace(/\/$/, "")}/api/public/exportacao/${encodeURIComponent(row.id)}?ate=${ate}&ass=${assinar(textoAssinado(row.id, ate))}`;
}

/** Confere id + validade + assinatura do link (tempo constante na assinatura). */
export function linkConfere(id, ate, ass) {
  return /^\d{10,16}$/.test(String(ate || "")) && assinaturaConfere(textoAssinado(id, String(ate)), ass);
}

// ---------------------------------------------------------------------------
// Pedido e job
// ---------------------------------------------------------------------------

/** Id estavel por job e clinica: a retentativa do mesmo job nao cria registro novo. */
const idDoJob = (jobId, clinicId) => `exp_${crypto.createHash("sha256").update(`${jobId}:${clinicId}`).digest("hex").slice(0, 16)}`;

async function criarRegistros(tx, { accountId, origem, solicitante = null, motivo, agora, jobId = null }) {
  const clinicas = await tx.all("SELECT id FROM clinics WHERE account_id = ? ORDER BY created_at, id", [accountId]);
  const criados = [];
  for (const c of clinicas) {
    const id = jobId ? idDoJob(jobId, c.id) : makeId("exp");
    await tx.run(
      `INSERT INTO tenant_exports (id, account_id, clinic_id, status, origin, requested_by, reason, created_at)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      [id, accountId, c.id, origem, solicitante || null, String(motivo || "").slice(0, 500), agora.toISOString()],
    );
    criados.push({ id, clinicId: c.id });
  }
  return criados;
}

/**
 * Pede a exportacao de todas as clinicas da conta: um registro por clinica e um job
 * `tenant.export`. Um pedido pendente da conta (menos de 1 h) barra outro.
 * @param {import("../data/types.mjs").Db} db
 * @param {{ enqueue: Function }|null} jobs
 * @param {{ accountId: string, origem: 'owner'|'platform'|'offboarding', solicitante?: string|null, motivo?: string, agora?: Date, ignorarAndamento?: boolean }} p
 * @returns {Promise<{ emAndamento?: true, emExclusao?: true, semClinicas?: true, exportacoes?: Array<{id: string, clinicId: string}>, jobId?: string|null }>}
 */
export async function solicitarExportacao(db, jobs, { accountId, origem, solicitante = null, motivo = "", agora = new Date(), ignorarAndamento = false }) {
  if (!ORIGENS.includes(origem)) throw new TypeError(`origem da exportacao desconhecida: ${origem}`);
  const r = await db.tx(async (tx) => {
    await lockResource(tx, "tenant-export", accountId);
    // M10-T4: com o purge comecado nao se gera pacote novo (o storage da clinica esta sendo apagado).
    const conta = await tx.one("SELECT purge_started_at, purged_at FROM accounts WHERE id = ?", [accountId]);
    if (conta?.purge_started_at || conta?.purged_at) return { emExclusao: /** @type {true} */ (true) };
    if (!ignorarAndamento) {
      const pendente = await tx.one("SELECT 1 AS x FROM tenant_exports WHERE account_id = ? AND status = 'pending' AND created_at > ?", [
        accountId,
        new Date(agora.getTime() - PEDIDO_EM_ANDAMENTO_MS).toISOString(),
      ]);
      if (pendente) return { emAndamento: /** @type {true} */ (true) };
    }
    const criados = await criarRegistros(tx, { accountId, origem, solicitante, motivo, agora });
    if (!criados.length) return { semClinicas: /** @type {true} */ (true) };
    return { exportacoes: criados };
  });
  if (!r.exportacoes) return r;
  if (!jobs) return { ...r, jobId: null };
  try {
    const jobId = await jobs.enqueue(QUEUES.TENANT_EXPORT, { accountId, exportIds: r.exportacoes.map((e) => e.id) });
    return { ...r, jobId };
  } catch (e) {
    const ids = r.exportacoes.map((x) => x.id);
    await db.run(`UPDATE tenant_exports SET status = 'failed', error = ? WHERE id IN (${ids.map(() => "?").join(", ")}) AND status = 'pending'`, [
      "não entrou na fila",
      ...ids,
    ]);
    throw e;
  }
}

/**
 * Gera um pacote (se ainda nao esta pronto). Erro de storage lanca (a fila tenta de novo).
 * @returns {Promise<'pronto'|'ja_pronto'|'ignorado'>}
 */
async function gerarUm(db, storage, id, agora, log) {
  const row = await db.one("SELECT * FROM tenant_exports WHERE id = ?", [id]);
  if (!row) return "ignorado";
  if (row.status === "ready") return "ja_pronto";
  if (row.status === "purged") return "ignorado";
  const conta = await db.one("SELECT purge_started_at, purged_at FROM accounts WHERE id = ?", [row.account_id]);
  if (conta?.purge_started_at || conta?.purged_at) {
    await db.run("UPDATE tenant_exports SET status = 'failed', error = ? WHERE id = ? AND status <> 'ready'", ["conta em exclusão", id]);
    return "ignorado";
  }
  const chave = storageKey(row.clinic_id, "exports", `${row.id}.zip`);
  let pacote;
  try {
    pacote = await montarPacote(db, storage, { clinicId: row.clinic_id, exportId: row.id, agora });
    await storage.put(chave, pacote.buf, { contentType: "application/zip" });
  } catch (e) {
    const msg = String(/** @type {any} */ (e)?.message || e).slice(0, 500);
    await db.run("UPDATE tenant_exports SET status = 'failed', error = ? WHERE id = ? AND status <> 'ready'", [msg, id]);
    // Clinica que nao existe mais (apagada): nao adianta tentar de novo.
    if (/** @type {any} */ (e)?.code === "CLINIC_NOT_FOUND") return "ignorado";
    log.error?.(`[exportacao] ${id} falhou: ${msg}`);
    throw e;
  }
  const expira = new Date(agora.getTime() + VALIDADE_LINK_MS).toISOString();
  await db.run(
    `UPDATE tenant_exports SET status = 'ready', storage_key = ?, size_bytes = ?, sha256 = ?, summary_json = ?, error = NULL, ready_at = ?, expires_at = ?
      WHERE id = ? AND status IN ('pending', 'failed')`,
    [chave, pacote.buf.length, crypto.createHash("sha256").update(pacote.buf).digest("hex"), JSON.stringify(pacote.resumo), agora.toISOString(), expira, id],
  );
  return "pronto";
}

/**
 * E-mail com o link para o dono da conta, um por pacote pronto ainda nao avisado. Sem dono ou
 * sem mailer: fica sem aviso (o pacote aparece em Minha conta).
 */
async function avisarDono(db, mailer, ids, log) {
  if (!mailer || !ids.length) return 0;
  const linhas = await db.all(
    `SELECT e.*, c.name AS clinic_name, u.name AS owner_name, u.email AS owner_email
       FROM tenant_exports e
       JOIN accounts a ON a.id = e.account_id
       LEFT JOIN users u ON u.id = a.owner_user_id
       LEFT JOIN clinics c ON c.id = e.clinic_id
      WHERE e.id IN (${ids.map(() => "?").join(", ")}) AND e.status = 'ready' AND e.notified_at IS NULL`,
    ids,
  );
  if (!linhas.length) return 0;
  const origem = await origemDoApp(db);
  let n = 0;
  for (const l of linhas) {
    if (!l.owner_email) continue;
    try {
      await mailer.sendEmail({
        to: l.owner_email,
        template: "exportacao-pronta",
        data: { nome: l.owner_name || "", clinica: l.clinic_name || "", link: linkDoPacote(origem, l), validade: dataHoraBr(l.expires_at), origem },
      });
      await db.run("UPDATE tenant_exports SET notified_at = ? WHERE id = ?", [new Date().toISOString(), l.id]);
      n += 1;
    } catch (e) {
      log.error?.(`[exportacao] aviso de ${l.id} nao saiu: ${/** @type {any} */ (e)?.message || e}`);
    }
  }
  return n;
}

/**
 * Gera os pacotes de uma conta. `exportIds` (pedido pela rota): so esses. Sem eles (cron antigo,
 * offboarding): cria os registros de todas as clinicas com id estavel pelo job.
 * @param {import("../data/types.mjs").Db} db
 * @param {{ storage: any, mailer?: any, log?: any, agora?: Date, jobId?: string|null }} deps
 * @param {{ accountId: string, exportIds?: string[], origem?: string, motivo?: string }} data
 */
export async function exportarConta(db, { storage, mailer = null, log = console, agora = new Date(), jobId = null }, data) {
  const accountId = String(data?.accountId || "");
  if (!accountId) return { ignorado: "sem_conta" };
  let ids = Array.isArray(data.exportIds) ? data.exportIds.map(String) : null;
  if (!ids) {
    const origem = ORIGENS.includes(String(data.origem)) ? String(data.origem) : "offboarding";
    const criados = await db.tx(async (tx) => {
      await lockResource(tx, "tenant-export", accountId);
      return criarRegistros(tx, { accountId, origem, motivo: data.motivo || "", agora, jobId: jobId || makeId("job") });
    });
    ids = criados.map((c) => c.id);
  }
  // So pacotes desta conta (o payload nunca escolhe outra conta).
  const meus = ids.length
    ? (await db.all(`SELECT id FROM tenant_exports WHERE account_id = ? AND id IN (${ids.map(() => "?").join(", ")})`, [accountId, ...ids])).map((r) => r.id)
    : [];
  const out = { prontos: 0, jaProntos: 0, ignorados: 0, avisados: 0 };
  for (const id of meus) {
    const r = await gerarUm(db, storage, id, agora, log);
    if (r === "pronto") out.prontos += 1;
    else if (r === "ja_pronto") out.jaProntos += 1;
    else out.ignorados += 1;
  }
  out.avisados = await avisarDono(db, mailer, meus, log);
  return { ...out, exportIds: meus };
}

/**
 * Handler do `tenant.export`.
 * @param {{ db: import("../data/types.mjs").Db, storage: any, mailer?: any, log?: any }} deps
 * @param {{ agora?: () => Date }} [opts]
 */
export function createTenantExportHandler({ db, storage, mailer = null, log = console }, { agora = () => new Date() } = {}) {
  return async (data, job) => exportarConta(db, { storage, mailer, log, agora: agora(), jobId: job?.id ? String(job.id) : null }, data || {});
}

/** Linha para as telas (sem a chave do storage). `link` so quando pronto e ainda valido. */
export function formatarExportacao(row, { origem = null, agora = Date.now() } = {}) {
  const valido = row.status === "ready" && row.expires_at && Date.parse(row.expires_at) > agora;
  let resumo = {};
  try {
    resumo = JSON.parse(row.summary_json || "{}");
  } catch {}
  return {
    id: row.id,
    clinicId: row.clinic_id,
    clinicName: row.clinic_name ?? null,
    status: row.status,
    origin: row.origin,
    createdAt: row.created_at,
    readyAt: row.ready_at || null,
    expiresAt: row.expires_at || null,
    sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes),
    files: /** @type {any} */ (resumo).arquivos ?? null,
    downloads: Number(row.downloads || 0),
    error: row.status === "failed" ? "Não foi possível gerar. Peça de novo." : null,
    ...(origem && valido ? { link: linkDoPacote(origem, row) } : {}),
  };
}
