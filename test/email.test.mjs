// M6-T2: e-mail transacional (templates, driver outbox, driver smtp com transporte falso).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TEMPLATES, createMailer, createOutboxDriver, createSmtpDriver, driverFromEnv, renderEmail } from "../server/email/index.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-email-"));
let db;
before(async () => {
  db = await dbDeTeste(path.join(tmpDir, "email.sqlite"));
});
after(async () => {
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const DADOS = {
  "verificar-email": { nome: "Ana", link: "https://app.exemplo.com/verificar-email#t=abc" },
  "redefinir-senha": { nome: "Ana", link: "https://app.exemplo.com/redefinir-senha#t=abc" },
  "convite-equipe": { nome: "Bia", clinica: "Clínica Sol", quemConvidou: "Ana", link: "https://app.exemplo.com/convite#t=x" },
  "trial-acabando": { nome: "Ana", dias: 3, dataFim: "09/12/2026", link: "https://app.exemplo.com/admin/assinatura" },
  "pagamento-atrasado": { nome: "Ana", valor: "R$ 199,00", vencimento: "01/12/2026", carenciaAte: "08/12/2026", link: "https://pay.exemplo.com/f/1" },
  "somente-leitura": { nome: "Ana", link: "https://app.exemplo.com/admin/assinatura" },
  "exportacao-pronta": { nome: "Ana", clinica: "Clínica Sol", validade: "09/12/2026 10:00", link: "https://app.exemplo.com/api/public/exportacao/exp_1?ass=x" },
  "aviso-exclusao": { nome: "Ana", dataExclusao: "13/12/2026", link: "https://app.exemplo.com/admin/conta" },
};

test("cada template renderiza assunto, texto e HTML com a marca e o link", () => {
  assert.deepEqual(Object.keys(TEMPLATES).sort(), Object.keys(DADOS).sort());
  for (const [nome, dados] of Object.entries(DADOS)) {
    const r = renderEmail(nome, { ...dados, origem: "https://app.exemplo.com" });
    assert.ok(r.subject.length > 5, nome);
    assert.ok(r.text.includes(dados.link), `${nome}: texto com o link`);
    assert.ok(r.text.includes("Bio Leitura"), `${nome}: texto com a marca`);
    assert.ok(r.html.startsWith("<!doctype html>"), nome);
    assert.ok(r.html.includes(`href="${dados.link}"`), `${nome}: botao com o link`);
    assert.ok(r.html.includes("https://app.exemplo.com/brand/logo.png"), `${nome}: logo`);
    assert.ok(!/pulso/i.test(r.subject + r.text), `${nome}: sem a marca antiga`);
  }
});

test("template escapa HTML e recusa link que nao e http(s)", () => {
  const r = renderEmail("convite-equipe", { nome: "<script>x</script>", clinica: "A & B", link: "javascript:alert(1)" });
  assert.ok(!r.html.includes("<script>x"));
  assert.ok(!r.text.includes("<script>"));
  assert.ok(r.html.includes("A &amp; B"));
  assert.ok(!r.html.includes("javascript:"));
  assert.throws(() => renderEmail("nao-existe", {}), /desconhecido/);
});

test("texto livre (nome, clinica, quem convidou) nao vira link; verificacao e redefinicao nem usam o nome", () => {
  const r = renderEmail("convite-equipe", {
    nome: "Bia https://golpe.example/x",
    clinica: "Clínica www.golpe.com",
    quemConvidou: "Ana, fale com suporte@golpe.com",
    link: "https://app.exemplo.com/convite#t=x",
  });
  for (const t of [r.text, r.html, r.subject]) {
    assert.ok(!/https?:\/\/golpe|www\.golpe\.com|golpe\.com|@golpe/.test(t), t);
  }
  assert.ok(r.text.includes("Clínica www․golpe․com"), "o texto continua legivel");
  const v = renderEmail("verificar-email", { nome: "Ana acesse golpe.com", link: "https://app.exemplo.com/v#t=1" });
  assert.ok(!v.text.includes("golpe"));
  const s = renderEmail("redefinir-senha", { nome: "Ana acesse golpe.com", link: "https://app.exemplo.com/r#t=1" });
  assert.ok(!s.text.includes("golpe"));
});

test("driver outbox: grava na email_outbox e marca enviado, com o payload", async () => {
  const mailer = createMailer(db, { driver: createOutboxDriver() });
  const id = await mailer.sendEmail({ to: "ana@exemplo.com", template: "verificar-email", data: DADOS["verificar-email"] });
  const row = await db.one("SELECT * FROM email_outbox WHERE id = ?", [id]);
  assert.equal(row.to_email, "ana@exemplo.com");
  assert.equal(row.template, "verificar-email");
  assert.equal(row.status, "sent");
  assert.equal(row.attempts, 1);
  assert.ok(row.sent_at);
  assert.equal(row.subject, "Confirme seu e-mail no Bio Leitura");
  assert.deepEqual(JSON.parse(row.payload_json), DADOS["verificar-email"]);
  await assert.rejects(mailer.sendEmail({ to: "nao-e-email", template: "verificar-email", data: {} }), /invalido/);
  await assert.rejects(mailer.sendEmail({ to: "a@b.com", template: "inexistente", data: {} }), /desconhecido/);
});

test("driver smtp: envia pelo transporte, apaga o link depois e registra falha sem lancar", async () => {
  const enviados = [];
  let falhar = false;
  const transport = {
    async sendMail(m) {
      if (falhar) throw new Error("550 caixa inexistente");
      enviados.push(m);
    },
  };
  const smtp = createSmtpDriver({ host: "smtp.exemplo.com", from: "Bio Leitura <nao-responda@exemplo.com>", transport });
  assert.equal(smtp.inline, false);
  // inline no teste para nao depender do despacho em segundo plano
  const mailer = createMailer(db, { driver: { ...smtp, inline: true }, log: {} });
  const id = await mailer.sendEmail({ to: "ana@exemplo.com", template: "redefinir-senha", data: DADOS["redefinir-senha"] });
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].to, "ana@exemplo.com");
  assert.equal(enviados[0].from, "Bio Leitura <nao-responda@exemplo.com>");
  assert.ok(enviados[0].html.includes(DADOS["redefinir-senha"].link));
  const ok = await db.one("SELECT status, payload_json FROM email_outbox WHERE id = ?", [id]);
  assert.equal(ok.status, "sent");
  assert.ok(!ok.payload_json.includes("#t=abc"), "o link com token nao fica no banco");

  falhar = true;
  const id2 = await mailer.sendEmail({ to: "x@exemplo.com", template: "somente-leitura", data: DADOS["somente-leitura"] });
  const ruim = await db.one("SELECT status, error, attempts FROM email_outbox WHERE id = ?", [id2]);
  assert.equal(ruim.status, "failed");
  assert.match(ruim.error, /550/);
  assert.equal(ruim.attempts, 1);
  // Nova tentativa (o que o worker fara) com o transporte de volta.
  falhar = false;
  await mailer.deliver(id2);
  assert.equal((await db.one("SELECT status, attempts FROM email_outbox WHERE id = ?", [id2])).status, "sent");
});

test("driver pelo ambiente: outbox sem SMTP, smtp com host, erro sem host", () => {
  assert.equal(driverFromEnv({}).name, "outbox");
  assert.equal(driverFromEnv({ PULSO_SMTP_HOST: "smtp.x.com" }).name, "smtp");
  assert.equal(driverFromEnv({ PULSO_SMTP_HOST: "smtp.x.com", PULSO_EMAIL_DRIVER: "outbox" }).name, "outbox");
  assert.throws(() => driverFromEnv({ PULSO_EMAIL_DRIVER: "smtp" }), /PULSO_SMTP_HOST/);
  assert.throws(() => driverFromEnv({ PULSO_EMAIL_DRIVER: "pombo" }), /invalido/);
});
