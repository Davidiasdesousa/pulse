// M11a: rotacao da chave mestra. PULSO_SECRET_KEY_ANTERIOR e so leitura: o que nao abre com a
// chave atual tenta a anterior; o que se cifra usa a atual; o `secrets.reencrypt` regrava com a
// atual os segredos de clinica (v2 e enc1) e os da plataforma (TOTP) que so abrem com a anterior.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  __resetSecretKeyCache,
  assinar,
  assinaturaConfere,
  decryptJson,
  decryptSecret,
  encryptJson,
  encryptSecret,
  recifrarDaPlataforma,
  recifrarParaClinica,
} from "../server/secrets.mjs";
import { recifrarSegredos } from "../server/jobs/handlers/secrets-reencrypt.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";

const ANTES = { atual: process.env.PULSO_SECRET_KEY, anterior: process.env.PULSO_SECRET_KEY_ANTERIOR };
const VELHA = crypto.randomBytes(32).toString("hex");
const NOVA = crypto.randomBytes(32).toString("hex");

/** Troca as chaves do ambiente e limpa o cache do cofre. */
function chaves({ atual, anterior }) {
  process.env.PULSO_SECRET_KEY = atual;
  if (anterior) process.env.PULSO_SECRET_KEY_ANTERIOR = anterior;
  else delete process.env.PULSO_SECRET_KEY_ANTERIOR;
  __resetSecretKeyCache();
}

after(() => {
  for (const [nome, valor] of [["PULSO_SECRET_KEY", ANTES.atual], ["PULSO_SECRET_KEY_ANTERIOR", ANTES.anterior]]) {
    if (valor === undefined) delete process.env[nome];
    else process.env[nome] = valor;
  }
  __resetSecretKeyCache();
});

test("chave anterior: le o que foi cifrado com ela (v2 e enc1), cifra com a atual e nao abre v2 de outra clinica", () => {
  chaves({ atual: VELHA });
  const v2 = encryptSecret("token-A", { clinicId: "cli_a" });
  const enc1 = encryptSecret("totp-plataforma");
  const assinatura = assinar("export|1");

  chaves({ atual: NOVA });
  assert.equal(decryptSecret(v2, { clinicId: "cli_a" }), "", "sem a anterior, o segredo velho nao abre");
  assert.equal(decryptSecret(enc1), "");
  assert.equal(assinaturaConfere("export|1", assinatura), false);

  chaves({ atual: NOVA, anterior: VELHA });
  assert.equal(decryptSecret(v2, { clinicId: "cli_a" }), "token-A");
  assert.equal(decryptSecret(v2), "token-A");
  assert.equal(decryptSecret(v2, { clinicId: "cli_b" }), "", "a anterior nao abre a fronteira entre clinicas");
  assert.equal(decryptSecret(v2.replace(/^v2:cli_a:/, "v2:cli_b:"), { clinicId: "cli_b" }), "");
  assert.equal(decryptSecret(enc1), "totp-plataforma");
  assert.equal(assinaturaConfere("export|1", assinatura), true, "link assinado com a anterior continua valendo");
  assert.equal(assinaturaConfere("export|2", assinatura), false);
  assert.equal(assinaturaConfere("export|1", assinar("export|1")), true);

  // O que se cifra agora usa a atual: abre sem a anterior.
  const novo = encryptSecret("token-novo", { clinicId: "cli_a" });
  chaves({ atual: NOVA });
  assert.equal(decryptSecret(novo, { clinicId: "cli_a" }), "token-novo");
});

test("recifrar: so o que abre apenas com a anterior muda; ilegivel devolve null", () => {
  chaves({ atual: VELHA });
  const v2 = encryptSecret("x", { clinicId: "cli_a" });
  const enc1Clinica = encryptSecret("y");
  const totp = encryptSecret("JBSWY3DPEHPK3PXP");
  chaves({ atual: NOVA, anterior: VELHA });
  const jaNovo = encryptSecret("z", { clinicId: "cli_a" });

  const r1 = recifrarParaClinica(v2, "cli_a");
  assert.notEqual(r1, v2);
  assert.match(String(r1), /^v2:cli_a:/);
  assert.equal(recifrarParaClinica(jaNovo, "cli_a"), jaNovo, "v2 que abre com a atual fica igual");
  assert.equal(recifrarParaClinica(v2, "cli_b"), null, "v2 de outra clinica nao e recifrado");
  assert.match(String(recifrarParaClinica(enc1Clinica, "cli_a")), /^v2:cli_a:/);
  const t = recifrarDaPlataforma(totp);
  assert.match(String(t), /^enc1:/);
  assert.notEqual(t, totp);
  assert.equal(recifrarDaPlataforma(String(t)), t, "TOTP que abre com a atual fica igual");
  assert.equal(recifrarDaPlataforma("enc1:AAAA"), null);
  assert.equal(recifrarDaPlataforma("v2:cli_a:AAAA"), null, "plataforma so tem enc1");

  // Sem a anterior, o recifrado abre so com a atual.
  chaves({ atual: NOVA });
  assert.equal(decryptSecret(r1, { clinicId: "cli_a" }), "x");
  assert.equal(decryptSecret(t), "JBSWY3DPEHPK3PXP");
});

test("secrets.reencrypt na rotacao: regrava v2, enc1 de clinica e o TOTP com a chave atual, uma vez so", async () => {
  const banco = await criarDbDeTeste();
  try {
    const db = banco.db;
    const now = new Date().toISOString();
    chaves({ atual: VELHA });
    const ids = ["cli_rot_1", "cli_rot_2", "cli_rot_3"];
    for (const id of ids) {
      await inserirClinica(db, { id, now });
      await db.run("INSERT INTO wa_connections (clinic_id, provider, config_enc, webhook_token, updated_at) VALUES (?, 'meta', ?, ?, ?)", [
        id,
        encryptJson({ meta: { token: `tok-${id}` } }, { clinicId: id }),
        `wh_${id}`,
        now,
      ]);
    }
    // clinic_ai: um enc1 antigo (chave velha), um ilegivel e um ja na chave nova (abaixo).
    await db.run("INSERT INTO clinic_ai (clinic_id, config_enc, updated_at) VALUES ('cli_rot_1', ?, ?)", [encryptJson({ apiKey: "sk-1" }), now]);
    await db.run("INSERT INTO clinic_ai (clinic_id, config_enc, updated_at) VALUES ('cli_rot_2', 'v2:cli_rot_2:AAAA', ?)", [now]);
    await db.run("INSERT INTO users (id, name, email, password_hash, created_at) VALUES ('usr_rot', 'Admin', 'adm@rot.test', 'x', ?)", [now]);
    await db.run("INSERT INTO users (id, name, email, password_hash, created_at) VALUES ('usr_rot2', 'Suporte', 'sup@rot.test', 'x', ?)", [now]);
    await db.run("INSERT INTO platform_admins (user_id, role, totp_secret_enc, created_at) VALUES ('usr_rot', 'owner', ?, ?)", [
      encryptSecret("JBSWY3DPEHPK3PXP"),
      now,
    ]);
    await db.run("INSERT INTO platform_admins (user_id, role, totp_secret_enc, created_at) VALUES ('usr_rot2', 'support', NULL, ?)", [now]);
    // [upstream-seg] TOTP da equipe: v2 preso ao id do usuario, com a chave velha.
    await db.run("UPDATE users SET totp_secret_enc = ?, totp_enabled = 1 WHERE id = 'usr_rot2'", [encryptSecret("KRSXG5CTMVRXEZLU", { clinicId: "usr_rot2" })]);

    chaves({ atual: NOVA, anterior: VELHA });
    await db.run("INSERT INTO clinic_ai (clinic_id, config_enc, updated_at) VALUES ('cli_rot_3', ?, ?)", [encryptJson({ apiKey: "sk-3" }, { clinicId: "cli_rot_3" }), now]);
    const ai3 = (await db.one("SELECT config_enc FROM clinic_ai WHERE clinic_id = 'cli_rot_3'")).config_enc;

    const r1 = await recifrarSegredos(db, { lote: 2, log: {} });
    assert.deepEqual(r1, { recifrados: 6, ilegiveis: 1, ocupado: false, porTabela: { wa_connections: 3, clinic_ai: 1, user_certificates: 0, platform_admins: 1, users: 1 } });
    assert.equal((await db.one("SELECT config_enc FROM clinic_ai WHERE clinic_id = 'cli_rot_3'")).config_enc, ai3, "o que ja estava na atual nao muda");
    assert.equal((await db.one("SELECT config_enc FROM clinic_ai WHERE clinic_id = 'cli_rot_2'")).config_enc, "v2:cli_rot_2:AAAA");

    // Segunda vez: nada muda.
    const r2 = await recifrarSegredos(db, { lote: 2, log: {} });
    assert.equal(r2.recifrados, 0);

    // Sem a anterior, tudo abre so com a chave nova.
    chaves({ atual: NOVA });
    for (const id of ids) {
      const w = await db.one("SELECT config_enc FROM wa_connections WHERE clinic_id = ?", [id]);
      assert.deepEqual(decryptJson(w.config_enc, {}, { clinicId: id }), { meta: { token: `tok-${id}` } });
    }
    const ai1 = await db.one("SELECT config_enc FROM clinic_ai WHERE clinic_id = 'cli_rot_1'");
    assert.match(ai1.config_enc, /^v2:cli_rot_1:/);
    assert.deepEqual(decryptJson(ai1.config_enc, {}, { clinicId: "cli_rot_1" }), { apiKey: "sk-1" });
    const totp = await db.one("SELECT totp_secret_enc FROM platform_admins WHERE user_id = 'usr_rot'");
    assert.match(totp.totp_secret_enc, /^enc1:/);
    assert.equal(decryptSecret(totp.totp_secret_enc), "JBSWY3DPEHPK3PXP");
    assert.equal((await db.one("SELECT totp_secret_enc FROM platform_admins WHERE user_id = 'usr_rot2'")).totp_secret_enc, null);
    const totpEquipe = (await db.one("SELECT totp_secret_enc FROM users WHERE id = 'usr_rot2'")).totp_secret_enc;
    assert.match(totpEquipe, /^v2:usr_rot2:/);
    assert.equal(decryptSecret(totpEquipe, { clinicId: "usr_rot2" }), "KRSXG5CTMVRXEZLU");

    // Fora da rotacao o job nem olha a plataforma (barato todo dia).
    const r3 = await recifrarSegredos(db, { log: {} });
    assert.deepEqual(r3.porTabela, { wa_connections: 0, clinic_ai: 0, user_certificates: 0 });
  } finally {
    await banco.drop();
  }
});
