// M10-T2: chave por clinica (HKDF da chave mestra) no cofre de segredos. O segredo de A nao abre
// com a chave de B; o formato antigo (`enc1:`) continua legivel; `secrets.reencrypt` passa os
// segredos de clinica para o v2 e e idempotente.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  __resetSecretKeyCache,
  chaveDaClinica,
  decryptJson,
  decryptSecret,
  encryptJson,
  encryptSecret,
  formatoDoSegredo,
  recifrarParaClinica,
} from "../server/secrets.mjs";
import { recifrarSegredos } from "../server/jobs/handlers/secrets-reencrypt.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-segredos-"));
const chaveAntes = process.env.PULSO_SECRET_KEY;
before(() => {
  process.env.PULSO_SECRET_KEY = crypto.randomBytes(32).toString("hex");
  __resetSecretKeyCache();
});
after(() => {
  if (chaveAntes === undefined) delete process.env.PULSO_SECRET_KEY;
  else process.env.PULSO_SECRET_KEY = chaveAntes;
  __resetSecretKeyCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("v2: cifrado com a chave da clinica; o de A nao abre como B (nem trocando o id do prefixo)", () => {
  const a = encryptSecret("token-da-meta-A", { clinicId: "cli_a" });
  assert.match(a, /^v2:cli_a:/);
  assert.deepEqual(formatoDoSegredo(a), { formato: "v2", clinicId: "cli_a" });
  assert.equal(decryptSecret(a), "token-da-meta-A");
  assert.equal(decryptSecret(a, { clinicId: "cli_a" }), "token-da-meta-A");
  // Quem le pela clinica B nao aceita o cifrado de A.
  assert.equal(decryptSecret(a, { clinicId: "cli_b" }), "");
  // Trocar o id do prefixo nao adianta: a chave de B e outra e o id esta no dado autenticado.
  const forjado = a.replace(/^v2:cli_a:/, "v2:cli_b:");
  assert.equal(decryptSecret(forjado), "");
  assert.equal(decryptSecret(forjado, { clinicId: "cli_b" }), "");
  // A chave de B, aplicada direto no cifrado de A, falha na autenticacao do GCM.
  const buf = Buffer.from(a.slice("v2:cli_a:".length), "base64");
  const dec = crypto.createDecipheriv("aes-256-gcm", chaveDaClinica("cli_b"), buf.subarray(0, 12));
  dec.setAAD(Buffer.from("v2:cli_a"));
  dec.setAuthTag(buf.subarray(12, 28));
  assert.throws(() => Buffer.concat([dec.update(buf.subarray(28)), dec.final()]));
  // As subchaves sao diferentes entre si e da chave mestra.
  assert.notDeepEqual(chaveDaClinica("cli_a"), chaveDaClinica("cli_b"));
  assert.notDeepEqual(chaveDaClinica("cli_a"), Buffer.from(process.env.PULSO_SECRET_KEY || "", "hex"));
  // JSON pelo mesmo caminho.
  const j = encryptJson({ meta: { token: "x" } }, { clinicId: "cli_a" });
  assert.deepEqual(decryptJson(j, {}, { clinicId: "cli_a" }), { meta: { token: "x" } });
  assert.deepEqual(decryptJson(j, { vazio: true }, { clinicId: "cli_b" }), { vazio: true });
  // Id que nao e de clinica nao entra no formato.
  assert.throws(() => encryptSecret("x", { clinicId: "a:b" }), /id de clinica invalido/);
});

test("formato antigo (enc1) continua legivel e a recifragem e idempotente", () => {
  const antigo = encryptSecret("chave-da-ia");
  assert.match(antigo, /^enc1:/);
  assert.equal(decryptSecret(antigo), "chave-da-ia");
  assert.equal(decryptSecret(antigo, { clinicId: "cli_a" }), "chave-da-ia", "enc1 vale para qualquer clinica (legado)");
  const novo = recifrarParaClinica(antigo, "cli_a");
  assert.match(String(novo), /^v2:cli_a:/);
  assert.equal(decryptSecret(novo, { clinicId: "cli_a" }), "chave-da-ia");
  assert.equal(recifrarParaClinica(novo, "cli_a"), novo, "v2 da propria clinica fica igual");
  assert.equal(recifrarParaClinica(novo, "cli_b"), null, "v2 de outra clinica nao e recifrado");
  assert.equal(recifrarParaClinica("enc1:lixo", "cli_a"), null);
  assert.equal(recifrarParaClinica("", "cli_a"), "");
});

test("secrets.reencrypt: recifra wa_connections e clinic_ai em lotes, uma vez so, sem tocar no TOTP", async () => {
  const banco = await criarDbDeTeste();
  try {
    const db = banco.db;
    const now = new Date().toISOString();
    const ids = ["cli_rc_1", "cli_rc_2", "cli_rc_3", "cli_rc_4", "cli_rc_5"];
    for (const id of ids) {
      await inserirClinica(db, { id, now });
      await db.run("INSERT INTO wa_connections (clinic_id, provider, config_enc, webhook_token, updated_at) VALUES (?, 'meta', ?, ?, ?)", [
        id,
        encryptJson({ meta: { token: `tok-${id}` } }),
        `wh_${id}`,
        now,
      ]);
      await db.run("INSERT INTO clinic_ai (clinic_id, config_enc, updated_at) VALUES (?, ?, ?)", [id, encryptJson({ apiKey: `sk-${id}` }), now]);
    }
    // Uma linha ilegivel (outra chave mestra) nao trava o resto e fica como estava.
    await db.run("UPDATE clinic_ai SET config_enc = 'enc1:AAAA' WHERE clinic_id = 'cli_rc_3'");
    await db.run("INSERT INTO users (id, name, email, password_hash, created_at) VALUES ('usr_rc', 'Admin', 'adm@rc.test', 'x', ?)", [now]);
    const totp = encryptSecret("JBSWY3DPEHPK3PXP");
    await db.run("INSERT INTO platform_admins (user_id, role, totp_secret_enc, created_at) VALUES ('usr_rc', 'owner', ?, ?)", [totp, now]);

    const r1 = await recifrarSegredos(db, { lote: 2, log: {} });
    assert.deepEqual(r1, { recifrados: 9, ilegiveis: 1, ocupado: false, porTabela: { wa_connections: 5, clinic_ai: 4, user_certificates: 0 } });
    for (const id of ids) {
      const w = await db.one("SELECT config_enc FROM wa_connections WHERE clinic_id = ?", [id]);
      assert.match(w.config_enc, new RegExp(`^v2:${id}:`));
      assert.deepEqual(decryptJson(w.config_enc, {}, { clinicId: id }), { meta: { token: `tok-${id}` } });
      const a = await db.one("SELECT config_enc FROM clinic_ai WHERE clinic_id = ?", [id]);
      if (id === "cli_rc_3") assert.equal(a.config_enc, "enc1:AAAA");
      else assert.deepEqual(decryptJson(a.config_enc, {}, { clinicId: id }), { apiKey: `sk-${id}` });
    }
    // Segunda vez: nada muda (os v2 ficam com os mesmos bytes).
    const antes = await db.all("SELECT clinic_id, config_enc FROM wa_connections ORDER BY clinic_id");
    const r2 = await recifrarSegredos(db, { lote: 2, log: {} });
    assert.equal(r2.recifrados, 0);
    assert.deepEqual(await db.all("SELECT clinic_id, config_enc FROM wa_connections ORDER BY clinic_id"), antes);
    // TOTP do superadmin nao e de clinica: fica no enc1.
    assert.equal((await db.one("SELECT totp_secret_enc FROM platform_admins WHERE user_id = 'usr_rc'")).totp_secret_enc, totp);

    // Outra execucao em andamento (trava da tabela segura, em outra conexao): esta para e avisa.
    let liberar;
    const segurando = db.tx(async (tx) => {
      await tx.one("SELECT pg_advisory_xact_lock(hashtext('secrets-reencrypt'), hashtext('wa_connections')) AS ok");
      await new Promise((ok) => (liberar = ok));
    });
    await new Promise((ok) => setTimeout(ok, 50));
    const outra = await (async () => {
      const { createPgDb } = await import("../server/data/pg.mjs");
      const db2 = createPgDb(banco.url, { max: 1 });
      try {
        return await recifrarSegredos(db2, { log: {} });
      } finally {
        await db2.close();
      }
    })();
    liberar();
    await segurando;
    assert.equal(outra.ocupado, true);
  } finally {
    await banco.drop();
  }
});

test("revisao M10y, menor 1: PULSO_SECRETS_V1_RECUSAR=1 recusa enc1 lido como segredo de clinica (o da plataforma continua)", () => {
  const antigo = encryptSecret("segredo-antigo");
  const antes = process.env.PULSO_SECRETS_V1_RECUSAR;
  try {
    delete process.env.PULSO_SECRETS_V1_RECUSAR;
    assert.equal(decryptSecret(antigo, { clinicId: "cli_x" }), "segredo-antigo", "desligado por padrao");
    process.env.PULSO_SECRETS_V1_RECUSAR = "1";
    assert.equal(decryptSecret(antigo, { clinicId: "cli_x" }), "", "com clinicId: enc1 recusado");
    assert.equal(decryptSecret(antigo), "segredo-antigo", "sem clinicId (plataforma, recifragem): continua");
    assert.equal(recifrarParaClinica(antigo, "cli_x")?.startsWith("v2:cli_x:"), true, "a recifragem ainda le o enc1");
    const v2 = encryptSecret("novo", { clinicId: "cli_x" });
    assert.equal(decryptSecret(v2, { clinicId: "cli_x" }), "novo");
  } finally {
    if (antes === undefined) delete process.env.PULSO_SECRETS_V1_RECUSAR;
    else process.env.PULSO_SECRETS_V1_RECUSAR = antes;
  }
});
