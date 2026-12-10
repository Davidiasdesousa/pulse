// E-mail transacional (D18, M6-T2). Todo envio vira uma linha em `email_outbox` e depois
// passa pelo driver:
//  - `outbox` (padrao sem SMTP, dev e testes): nao envia nada; a linha e o registro.
//  - `smtp` (nodemailer, env PULSO_SMTP_*): envia de verdade.
//  - `smtp2go` (API HTTP, env SMTP2GO_API_KEY ou PULSO_SMTP2GO_API_KEY; remetente em
//    PULSO_SMTP_FROM ou EMAIL_FROM): envia de verdade, sem SMTP (deploy no InstaCloud).
// Envs: PULSO_EMAIL_DRIVER=smtp|smtp2go|outbox (padrao: smtp se PULSO_SMTP_HOST existe, senao
// smtp2go se ha a chave dele, senao outbox),
// PULSO_SMTP_HOST, PULSO_SMTP_PORT (587), PULSO_SMTP_SECURE (1 = TLS direto; padrao so na 465),
// PULSO_SMTP_USER, PULSO_SMTP_PASS, PULSO_SMTP_FROM ("Bio Leitura <nao-responda@dominio>").
// Nunca chame dentro de db.tx (I/O externo fora de transacao, comum.md).
// Com a fila do app (pg-boss, trilha A), o driver que envia de verdade (smtp) passa pelo job
// `email.send`: o worker chama `deliver(id)` com retentativa. O driver `outbox` (sem envio)
// continua marcando na hora.
import nodemailer from "nodemailer";
import { makeId } from "../db.mjs";
import { QUEUES, jobsDoDb } from "../jobs/boss.mjs";
import avisoExclusao from "./templates/aviso-exclusao.mjs";
import convite from "./templates/convite-equipe.mjs";
import exportacaoPronta from "./templates/exportacao-pronta.mjs";
import pagamentoAtrasado from "./templates/pagamento-atrasado.mjs";
import redefinirSenha from "./templates/redefinir-senha.mjs";
import somenteLeitura from "./templates/somente-leitura.mjs";
import trialAcabando from "./templates/trial-acabando.mjs";
import verificarEmail from "./templates/verificar-email.mjs";

/** @typedef {{subject: string, text: string, html: string}} EmailRenderizado */
/** @typedef {{name: string, inline: boolean, redact: boolean, send: (msg: EmailRenderizado & {to: string}) => Promise<void>}} EmailDriver */

export const TEMPLATES = {
  "verificar-email": verificarEmail,
  "redefinir-senha": redefinirSenha,
  "convite-equipe": convite,
  "trial-acabando": trialAcabando,
  "pagamento-atrasado": pagamentoAtrasado,
  "somente-leitura": somenteLeitura,
  // M10-T3/T4: exportacao total e aviso final antes do purge.
  "exportacao-pronta": exportacaoPronta,
  "aviso-exclusao": avisoExclusao,
};

/**
 * @param {string} template
 * @param {Record<string, any>} data
 * @returns {EmailRenderizado}
 */
export function renderEmail(template, data = {}) {
  const fn = TEMPLATES[template];
  if (!fn) throw new Error(`template de e-mail desconhecido: ${template}`);
  return fn(data);
}

/** Driver de dev/teste: o registro em email_outbox e o "envio". @returns {EmailDriver} */
export function createOutboxDriver() {
  return { name: "outbox", inline: true, redact: false, async send() {} };
}

/**
 * Driver SMTP generico (DUVIDAS Q4: o provedor e so configuracao).
 * @param {{host: string, port?: number, secure?: boolean, user?: string, pass?: string, from?: string, transport?: any}} cfg
 * @returns {EmailDriver}
 */
export function createSmtpDriver({ host, port = 587, secure = port === 465, user, pass, from, transport } = /** @type {any} */ ({})) {
  const t = transport || nodemailer.createTransport({
    host,
    port,
    secure,
    ...(user ? { auth: { user, pass } } : {}),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  const remetente = from || "Bio Leitura <nao-responda@bioleitura.com.br>";
  return {
    name: "smtp",
    inline: false,
    // Depois de enviado, o link com token sai do banco (o token so vale no e-mail).
    redact: true,
    async send({ to, subject, text, html }) {
      await t.sendMail({ from: remetente, to, subject, text, html });
    },
  };
}

const SMTP2GO_URL = "https://api.smtp2go.com/v3/email/send";

/**
 * Driver pela API HTTP do SMTP2GO (deploy no InstaCloud: a conta da Bio Leitura ja envia por ela).
 * A chave vai so no cabecalho. Falha HTTP ou destinatario recusado lancam: o job `email.send`
 * tenta de novo.
 * @param {{apiKey: string, from?: string, fetchImpl?: typeof fetch}} cfg
 * @returns {EmailDriver}
 */
export function createSmtp2goDriver({ apiKey, from, fetchImpl = globalThis.fetch }) {
  if (!apiKey) throw new Error("SMTP2GO_API_KEY nao definida para o driver smtp2go");
  const remetente = from || "Bio Leitura <nao-responda@bioleitura.com.br>";
  return {
    name: "smtp2go",
    inline: false,
    redact: true,
    async send({ to, subject, text, html }) {
      const res = await fetchImpl(SMTP2GO_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-Smtp2go-Api-Key": apiKey },
        body: JSON.stringify({ sender: remetente, to: [to], subject, text_body: text, html_body: html }),
        signal: AbortSignal.timeout(30_000),
      });
      const corpo = /** @type {any} */ (await res.json().catch(() => ({})));
      if (!res.ok) throw new Error(`smtp2go respondeu ${res.status}: ${String(corpo?.data?.error || "").slice(0, 200)}`);
      if (Number(corpo?.data?.succeeded) < 1) {
        throw new Error(`smtp2go recusou o e-mail: ${JSON.stringify(corpo?.data?.failures || corpo?.data || {}).slice(0, 200)}`);
      }
    },
  };
}

/** Nome do driver que o ambiente escolhe (smtp explicito ganha do smtp2go). */
function nomeDoDriver(env) {
  if (env.PULSO_EMAIL_DRIVER) return env.PULSO_EMAIL_DRIVER;
  if (env.PULSO_SMTP_HOST) return "smtp";
  if (env.PULSO_SMTP2GO_API_KEY || env.SMTP2GO_API_KEY) return "smtp2go";
  return "outbox";
}

/** O e-mail sai de verdade (verificacao, redefinicao de senha)? */
export function emailRealConfigurado(env = process.env) {
  const nome = nomeDoDriver(env);
  if (nome === "smtp") return Boolean(env.PULSO_SMTP_HOST);
  if (nome === "smtp2go") return Boolean(env.PULSO_SMTP2GO_API_KEY || env.SMTP2GO_API_KEY);
  return false;
}

/** Driver pelo ambiente. @returns {EmailDriver} */
export function driverFromEnv(env = process.env) {
  const nome = nomeDoDriver(env);
  if (nome === "outbox") return createOutboxDriver();
  if (nome === "smtp2go") {
    return createSmtp2goDriver({
      apiKey: String(env.PULSO_SMTP2GO_API_KEY || env.SMTP2GO_API_KEY || ""),
      from: env.PULSO_SMTP_FROM || env.EMAIL_FROM,
    });
  }
  if (nome !== "smtp") throw new Error(`PULSO_EMAIL_DRIVER invalido: ${nome}`);
  if (!env.PULSO_SMTP_HOST) throw new Error("PULSO_SMTP_HOST nao definida para o driver smtp");
  const port = Number(env.PULSO_SMTP_PORT) || 587;
  return createSmtpDriver({
    host: env.PULSO_SMTP_HOST,
    port,
    secure: env.PULSO_SMTP_SECURE ? env.PULSO_SMTP_SECURE === "1" : port === 465,
    user: env.PULSO_SMTP_USER,
    pass: env.PULSO_SMTP_PASS,
    from: env.PULSO_SMTP_FROM,
  });
}

const EMAIL_VALIDO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Relogio do banco em ms (a concessao vale entre instancias com relogios diferentes). */
const AGORA_MS = "CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)";
/** E-mail `pending` mais velho que isto, sem job nem concessao viva: orfao (housekeeping). */
export const PENDENTE_ORFAO_MS = 10 * 60 * 1000;
/** Concessao de uma entrega: acima do pior caso do SMTP (15 s + 15 s + 30 s de timeouts). */
export const CONCESSAO_MS = 2 * 60 * 1000;

/**
 * @param {import("../data/types.mjs").Db} db
 * @param {{driver?: EmailDriver, log?: {error?: Function}}} [opts]
 */
export function createMailer(db, { driver = driverFromEnv(), log = console } = {}) {
  /**
   * Entrega uma linha da outbox. Falha vira status 'failed' com o erro; com `lancar` (o job
   * `email.send`), a falha tambem lanca para a fila tentar de novo.
   *
   * Uma entrega por vez por linha (integracao das trilhas): a concessao `sending_until` e pega
   * por UPDATE condicional antes do envio; quem nao pega (outra entrega do mesmo id em andamento,
   * ou a linha ja enviada) nao envia. O envio (I/O externo) fica fora de tx.
   * @param {string} id
   * @param {{lancar?: boolean}} [opts]
   * @returns {Promise<{enviado: boolean, motivo?: string}>}
   */
  async function deliver(id, { lancar = false } = {}) {
    const row = await db.one(
      `UPDATE email_outbox SET attempts = attempts + 1, sending_until = ${AGORA_MS} + ?
        WHERE id = ? AND status <> 'sent' AND (sending_until IS NULL OR sending_until < ${AGORA_MS})
        RETURNING id, template, to_email, payload_json`,
      [CONCESSAO_MS, id],
    );
    if (!row) {
      // Revisao M11 (filas, menor 1): no job (`lancar`), a concessao viva de outra tentativa com a
      // linha ainda nao enviada lanca para a fila tentar de novo depois (as retentativas passam dos
      // 2 min da concessao). Concluir aqui deixava a linha `failed` sem ninguem para reenviar.
      if (lancar) {
        const atual = await db.one("SELECT status FROM email_outbox WHERE id = ?", [id]);
        if (atual && atual.status !== "sent") {
          const e = new Error(`email ${id}: outra entrega em andamento (concessao viva); tenta de novo depois`);
          /** @type {any} */ (e).code = "EMAIL_EM_ANDAMENTO";
          throw e;
        }
      }
      return { enviado: false, motivo: "enviado ou em andamento" };
    }
    const now = () => new Date().toISOString();
    try {
      const msg = renderEmail(row.template, JSON.parse(row.payload_json || "{}"));
      await driver.send({ to: row.to_email, ...msg });
    } catch (e) {
      const erro = String(/** @type {any} */ (e)?.message || e).slice(0, 500);
      log.error?.(`[email] falha ao enviar ${row.template} (${id}): ${erro}`);
      await db.run("UPDATE email_outbox SET status = 'failed', error = ?, sending_until = NULL WHERE id = ?", [erro, id]).catch(() => {});
      if (lancar) throw e;
      return { enviado: false, motivo: "falhou" };
    }
    await db.run(
      `UPDATE email_outbox SET status = 'sent', sent_at = ?, error = NULL, sending_until = NULL${driver.redact ? ", payload_json = '{\"redacted\":true}'" : ""} WHERE id = ?`,
      [now(), id],
    );
    return { enviado: true };
  }

  /**
   * Ponto unico de despacho. Driver que nao envia de verdade (`inline`): marca na hora. Com a
   * fila do app vinculada ao db (`vincularJobs`), vira o job `email.send` (o worker chama
   * `deliver(id)`, com retentativa). Sem fila (scripts) ou se o enfileiramento falhar, entrega em
   * segundo plano no processo, como antes.
   */
  async function despachar(id) {
    if (driver.inline) return deliver(id);
    const jobs = jobsDoDb(db);
    if (jobs) {
      try {
        await jobs.enqueue(QUEUES.EMAIL_SEND, { id });
        return;
      } catch (e) {
        log.error?.(`[email] ${id} nao entrou na fila ${QUEUES.EMAIL_SEND}, envio no processo: ${/** @type {any} */ (e)?.message || e}`);
      }
    }
    void deliver(id).catch(() => {});
  }

  /**
   * Pendencia da integracao (M10y): e-mail `pending` orfao. Se o processo cai entre o INSERT na
   * outbox e o `enqueue`, a linha fica `pending` sem job. O housekeeping chama isto: linha
   * `pending` com mais de `idadeMs`, sem concessao viva (`sending_until`) e sem job `email.send`
   * vivo para o id, e despachada de novo (fila ou, sem fila, entrega no processo). A concessao
   * continua impedindo envio em dobro. `attempts` alto (10) fica de fora (o /system mostra).
   * @param {{agora?: number, idadeMs?: number, limite?: number}} [opts]
   * @returns {Promise<number>} quantas linhas foram despachadas de novo
   */
  async function reenfileirarPendentes({ agora = Date.now(), idadeMs = PENDENTE_ORFAO_MS, limite = 200 } = {}) {
    const linhas = await db.all(
      `SELECT o.id FROM email_outbox o
        WHERE o.status = 'pending' AND o.created_at < ? AND o.attempts < 10
          AND (o.sending_until IS NULL OR o.sending_until < ${AGORA_MS})
          AND NOT EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = ? AND j.data->>'id' = o.id AND j.state IN ('created', 'retry', 'active'))
        ORDER BY o.created_at LIMIT ?`,
      [new Date(agora - idadeMs).toISOString(), QUEUES.EMAIL_SEND, limite],
    );
    for (const l of linhas) await despachar(l.id);
    return linhas.length;
  }

  return {
    driver,
    deliver,
    reenfileirarPendentes,
    /**
     * Grava o e-mail na outbox e despacha. Lanca so se o template ou o destinatario forem
     * invalidos ou se a gravacao falhar; falha de envio fica registrada na linha.
     * `accountId` (revisao M10y, menor 5): e-mail de uma conta (cobranca, exclusao, exportacao);
     * o purge apaga os da conta por ele.
     * @param {{to: string, template: keyof typeof TEMPLATES, data?: Record<string, any>, accountId?: string|null}} p
     * @returns {Promise<string>} id na email_outbox
     */
    async sendEmail({ to, template, data = {}, accountId = null }) {
      const para = String(to || "").trim();
      if (!EMAIL_VALIDO.test(para)) throw new Error("destinatario de e-mail invalido");
      const { subject } = renderEmail(template, data);
      const id = makeId("eml");
      await db.run(
        "INSERT INTO email_outbox (id, to_email, template, subject, payload_json, status, created_at, account_id) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
        [id, para, template, subject.slice(0, 300), JSON.stringify(data), new Date().toISOString(), accountId ? String(accountId) : null],
      );
      await despachar(id);
      return id;
    },
  };
}
