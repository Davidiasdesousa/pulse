// E-mail transacional (D18, M6-T2). Todo envio vira uma linha em `email_outbox` e depois
// passa pelo driver:
//  - `outbox` (padrao sem SMTP, dev e testes): nao envia nada; a linha e o registro.
//  - `smtp` (nodemailer, env PULSO_SMTP_*): envia de verdade.
// Envs: PULSO_EMAIL_DRIVER=smtp|outbox (padrao: smtp se PULSO_SMTP_HOST existe, senao outbox),
// PULSO_SMTP_HOST, PULSO_SMTP_PORT (587), PULSO_SMTP_SECURE (1 = TLS direto; padrao so na 465),
// PULSO_SMTP_USER, PULSO_SMTP_PASS, PULSO_SMTP_FROM ("Bio Leitura <nao-responda@dominio>").
// Nunca chame dentro de db.tx (I/O externo fora de transacao, comum.md).
import nodemailer from "nodemailer";
import { makeId } from "../db.mjs";
import convite from "./templates/convite-equipe.mjs";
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

/** Driver pelo ambiente. @returns {EmailDriver} */
export function driverFromEnv(env = process.env) {
  const nome = env.PULSO_EMAIL_DRIVER || (env.PULSO_SMTP_HOST ? "smtp" : "outbox");
  if (nome === "outbox") return createOutboxDriver();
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

/**
 * @param {import("../data/types.mjs").Db} db
 * @param {{driver?: EmailDriver, log?: {error?: Function}}} [opts]
 */
export function createMailer(db, { driver = driverFromEnv(), log = console } = {}) {
  /** Entrega uma linha da outbox. Nunca lanca: falha vira status 'failed' com o erro. */
  async function deliver(id) {
    const row = await db.one("SELECT * FROM email_outbox WHERE id = ?", [id]);
    if (!row || row.status === "sent") return;
    const now = () => new Date().toISOString();
    try {
      const msg = renderEmail(row.template, JSON.parse(row.payload_json || "{}"));
      await driver.send({ to: row.to_email, ...msg });
      await db.run(
        `UPDATE email_outbox SET status = 'sent', sent_at = ?, error = NULL, attempts = attempts + 1${driver.redact ? ", payload_json = '{\"redacted\":true}'" : ""} WHERE id = ?`,
        [now(), id],
      );
    } catch (e) {
      const erro = String(/** @type {any} */ (e)?.message || e).slice(0, 500);
      log.error?.(`[email] falha ao enviar ${row.template} (${id}): ${erro}`);
      await db.run("UPDATE email_outbox SET status = 'failed', error = ?, attempts = attempts + 1 WHERE id = ?", [erro, id]).catch(() => {});
    }
  }

  /**
   * Ponto unico de despacho. Integracao com a fila da trilha A: trocar o corpo por
   * `await enqueue('email.send', { id })` (o worker chama `deliver(id)`).
   */
  async function despachar(id) {
    if (driver.inline) return deliver(id);
    void deliver(id).catch(() => {});
  }

  return {
    driver,
    deliver,
    /**
     * Grava o e-mail na outbox e despacha. Lanca so se o template ou o destinatario forem
     * invalidos ou se a gravacao falhar; falha de envio fica registrada na linha.
     * @param {{to: string, template: keyof typeof TEMPLATES, data?: Record<string, any>}} p
     * @returns {Promise<string>} id na email_outbox
     */
    async sendEmail({ to, template, data = {} }) {
      const para = String(to || "").trim();
      if (!EMAIL_VALIDO.test(para)) throw new Error("destinatario de e-mail invalido");
      const { subject } = renderEmail(template, data);
      const id = makeId("eml");
      await db.run(
        "INSERT INTO email_outbox (id, to_email, template, subject, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
        [id, para, template, subject.slice(0, 300), JSON.stringify(data), new Date().toISOString()],
      );
      await despachar(id);
      return id;
    },
  };
}
