// M5-T5: Baileys desligado no SaaS. Boot real (startServer) em processo separado: com
// PULSO_SAAS=1 a clinica que tinha sessao salva do Baileys nao e retomada e a biblioteca nem e
// importada; sem PULSO_SAAS (instalacao propria) a retomada continua (controle do teste). No
// servico: sem Map de sessoes, `baileys` fora dos provedores (nem pela lista), connect do Baileys
// recusado, envio e status sem sessao.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWhatsAppService } from "../server/whatsapp.mjs";
import { createLocalStorage } from "../server/storage/index.mjs";
import { provedoresPermitidos } from "../server/wa/evolution-managed.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";
import { inserirClinica } from "./helpers/contas.mjs";

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const BOOT = path.join(AQUI, "helpers", "boot-whatsapp.mjs");
const CLI = "cli_baileys_salvo";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-saas-baileys-"));
const waDir = path.join(tmpDir, "whatsapp");
let banco;

before(async () => {
  banco = await criarDbDeTeste();
  const now = new Date().toISOString();
  await inserirClinica(banco.db, { id: CLI, name: "Clinica com QR antigo", now });
  await banco.db.run("INSERT INTO wa_connections (clinic_id, provider, config_enc, webhook_token, updated_at) VALUES (?, 'baileys', '', 'pwh_teste', ?)", [CLI, now]);
  // Sessao do Baileys salva em disco: e o que a retomada do boot procura.
  fs.mkdirSync(path.join(waDir, "sessions", CLI), { recursive: true });
  fs.writeFileSync(path.join(waDir, "sessions", CLI, "creds.json"), "{}");
});

after(async () => {
  await banco?.drop().catch(() => {});
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Sobe o servidor de verdade num processo filho e devolve a linha de resultado. */
function subir(envExtra) {
  const env = { ...process.env };
  for (const k of ["PULSO_SAAS", "PULSO_WA_PROVIDERS", "PULSO_EVOLUTION_URL", "PULSO_EVOLUTION_API_KEY", "PULSO_STORAGE", "PULSO_ROLE", "NODE_ENV", "PULSO_PUBLIC_URL", "PULSO_ROOT_DOMAIN", "PULSO_APP_HOST", "PULSO_PLATFORM_HOST"]) delete env[k];
  Object.assign(env, {
    DATABASE_URL: banco.url,
    PULSO_WHATSAPP_DIR: waDir,
    PULSO_STORAGE_DIR: path.join(tmpDir, "storage"),
    PULSO_SECRET_KEY_FILE: path.join(tmpDir, ".secret.key"),
    PULSO_SETUP_TOKEN: "token-de-teste",
    HOST: "127.0.0.1",
    ...envExtra,
  });
  return new Promise((ok, falha) => {
    const filho = spawn(process.execPath, [BOOT], { env, stdio: ["ignore", "pipe", "pipe"] });
    let saida = "";
    let erros = "";
    filho.stdout.on("data", (c) => (saida += c));
    filho.stderr.on("data", (c) => (erros += c));
    const prazo = setTimeout(() => filho.kill(), 60_000);
    filho.on("error", falha);
    filho.on("exit", (code) => {
      clearTimeout(prazo);
      const linha = saida.split(/\r?\n/).find((l) => l.startsWith("BOOT_OK") || l.startsWith("BAILEYS_IMPORTADO"));
      if (!linha) return falha(new Error(`o boot nao terminou (code ${code}):\n${saida}\n${erros}`));
      ok({ linha, code, saida, erros });
    });
  });
}

test("M5-T5: boot com PULSO_SAAS=1 não retoma a sessão salva do Baileys nem importa a biblioteca", async () => {
  // O SaaS da trilha B exige PULSO_PUBLIC_URL no boot (M6, validarConfigSaas).
  const r = await subir({ PULSO_SAAS: "1", PULSO_PUBLIC_URL: "http://127.0.0.1:4320" });
  assert.match(r.linha, /^BOOT_OK /, r.saida + r.erros);
  assert.equal(r.code, 0);
});

test("M5-T5 (controle): fora do SaaS o mesmo boot retoma a sessão salva (importa o Baileys)", async () => {
  const r = await subir({});
  assert.equal(r.linha, "BAILEYS_IMPORTADO", r.saida + r.erros);
});

test("M5-T5: no SaaS o serviço não tem sessões do Baileys; baileys fora dos provedores, nem pela lista", async () => {
  const storage = createLocalStorage({ dir: path.join(tmpDir, "s1") });
  const log = { error: () => {} };
  const wa = createWhatsAppService(banco.db, { dataDir: waDir, log, storage, evolution: null, env: { PULSO_SAAS: "1" } });
  assert.equal(wa.baileysLigado, false);
  assert.deepEqual([...provedoresPermitidos(["evolution_managed", "baileys", "meta"], { env: { PULSO_SAAS: "1", PULSO_WA_PROVIDERS: "baileys,meta" } })], ["meta"]);
  assert.ok(!("baileys" in (await wa.getPublicConfig(CLI)).providers));
  await assert.rejects(wa.connect(CLI), (e) => e.status === 400 && e.code === "PROVIDER_UNAVAILABLE");
  await assert.rejects(wa.setActiveProvider(CLI, "baileys"), (e) => e.code === "PROVIDER_UNAVAILABLE");
  // A linha antiga (provider = baileys) mostra o caminho novo e não lê a pasta da sessão.
  const st = await wa.getStatus(CLI);
  assert.equal(st.status, "disconnected");
  assert.equal(st.hasSavedSession, false);
  assert.match(st.lastError, /WhatsApp por QR Code/);
  // Envio pela linha antiga: não enviada, sem tocar em sessão.
  const contato = await wa.upsertContact(CLI, { phone: "5511999990000", name: "Paciente" });
  const msg = await wa.sendText(CLI, contato.id, "oi", { author: "Equipe", silentHuman: true });
  assert.equal(msg.status, "failed");
  assert.equal(msg.error, "WhatsApp não conectado. Conecte em Conexões.");
  // Retomar, desconectar e encerrar não fazem nada (nem apagam a pasta salva).
  await wa.resumeSavedSessions();
  await wa.disconnect(CLI, { wipe: true });
  await wa.shutdown();
  assert.ok(fs.existsSync(path.join(waDir, "sessions", CLI, "creds.json")));
  // Instalação própria: o Baileys continua.
  const proprio = createWhatsAppService(banco.db, { dataDir: waDir, log, storage, evolution: null, env: {} });
  assert.equal(proprio.baileysLigado, true);
  assert.ok("baileys" in (await proprio.getPublicConfig(CLI)).providers);
});
