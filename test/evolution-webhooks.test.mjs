// M11a: `node scripts/evolution-webhooks.mjs --regravar` depois da troca da origem publica. Ensaio
// por padrao (nada muda); com --aplicar cada instancia gerenciada recebe a URL nova com token novo,
// e o token anterior segue a mesma janela do Conectar: vale sem prazo ate a Evolution aceitar o
// novo, depois 5 min. Contra a Evolution falsa.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWhatsAppService } from "../server/whatsapp.mjs";
import { createEvolutionClient } from "../server/wa/evolution-client.mjs";
import { origemDoWebhook, regravarWebhooks } from "../scripts/evolution-webhooks.mjs";
import { inserirClinica } from "./helpers/contas.mjs";
import { criarEvolutionFalsa } from "./helpers/evolution-falso.mjs";
import { criarDbDeTeste } from "./helpers/pg.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-evo-webhooks-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

const VELHA = "https://velho.exemplo.test";
const NOVA = "https://novo.exemplo.test/";

let banco;
let evo;
let wa;
const silencio = { log: () => {}, error: () => {} };

before(async () => {
  banco = await criarDbDeTeste();
  evo = await criarEvolutionFalsa();
  const now = new Date().toISOString();
  for (const id of ["cli_rw_a", "cli_rw_b", "cli_rw_meta"]) await inserirClinica(banco.db, { id, now });
  wa = createWhatsAppService(banco.db, {
    dataDir: tmpDir,
    log: { error: () => {} },
    storage: /** @type {any} */ (null),
    evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey }),
    env: {},
  });
  await wa.connectManaged("cli_rw_a", { webhookBase: VELHA });
  await wa.connectManaged("cli_rw_b", { webhookBase: VELHA });
  // Clinica fora do gerenciado (Meta): o script nao toca.
  await banco.db.run("INSERT INTO wa_connections (clinic_id, provider, config_enc, webhook_token, updated_at) VALUES ('cli_rw_meta', 'meta', '', 'wh_meta', ?)", [now]);
});

after(async () => {
  await evo?.fechar();
  await banco?.drop().catch(() => {});
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const webhookNaEvolution = (id) => new URL(String(evo.instancias.get(`pulso_${id}`)?.webhook));
const tokenNaEvolution = (id) => webhookNaEvolution(id).searchParams.get("token");
const confere = async (id, token) => (await wa.checkWebhookAuth(id, { query: { token }, headers: {} })).ok;
const setsDeWebhook = () => evo.chamadas.filter((c) => c.path.startsWith("/webhook/set/")).length;

test("origem: PULSO_EVOLUTION_WEBHOOK_BASE, senao PULSO_PUBLIC_URL", () => {
  assert.equal(origemDoWebhook({ PULSO_EVOLUTION_WEBHOOK_BASE: " http://interno:3001 ", PULSO_PUBLIC_URL: "https://x" }), "http://interno:3001");
  assert.equal(origemDoWebhook({ PULSO_PUBLIC_URL: "https://x" }), "https://x");
  assert.equal(origemDoWebhook({}), "");
});

test("ensaio (padrao): lista as instancias gerenciadas e nao chama a Evolution nem muda o banco", async () => {
  const antes = await banco.db.all("SELECT * FROM wa_connections ORDER BY clinic_id");
  const sets = setsDeWebhook();
  const linhas = [];
  const r = await regravarWebhooks({ db: banco.db, wa, base: NOVA, log: { log: (l) => linhas.push(l), error: () => {} } });
  assert.deepEqual(r, { instancias: 2, regravadas: 0, puladas: 0, falhas: 0 });
  assert.equal(setsDeWebhook(), sets);
  assert.deepEqual(await banco.db.all("SELECT * FROM wa_connections ORDER BY clinic_id"), antes);
  assert.ok(linhas.some((l) => l.includes("pulso_cli_rw_a") && l.includes("https://novo.exemplo.test/api/public/whatsapp/cli_rw_a/webhook")));
  assert.ok(!linhas.some((l) => l.includes("cli_rw_meta")));
  await assert.rejects(regravarWebhooks({ db: banco.db, wa, base: "", log: silencio }), /PULSO_PUBLIC_URL/);
});

test("--aplicar --clinica: so a clinica pedida; URL nova, token novo, o anterior com 5 min", async () => {
  const t0 = tokenNaEvolution("cli_rw_a");
  const b0 = tokenNaEvolution("cli_rw_b");
  const r = await regravarWebhooks({ db: banco.db, wa, base: NOVA, clinicId: "cli_rw_a", aplicar: true, log: silencio });
  assert.deepEqual(r, { instancias: 1, regravadas: 1, puladas: 0, falhas: 0 });
  const u = webhookNaEvolution("cli_rw_a");
  assert.equal(u.origin + u.pathname, "https://novo.exemplo.test/api/public/whatsapp/cli_rw_a/webhook");
  const t1 = tokenNaEvolution("cli_rw_a");
  assert.notEqual(t1, t0);
  assert.equal(await confere("cli_rw_a", t1), true);
  assert.equal(await confere("cli_rw_a", t0), true, "eventos ja a caminho com o token velho ainda entram");
  const c = await banco.db.one(
    `SELECT managed_connect_until, managed_token_prev_until - (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS falta FROM wa_connections WHERE clinic_id = 'cli_rw_a'`,
  );
  assert.ok(Number(c.falta) > 4 * 60_000 && Number(c.falta) <= 5 * 60_000, String(c.falta));
  assert.equal(c.managed_connect_until, null, "a concessao e devolvida");
  assert.equal(webhookNaEvolution("cli_rw_b").origin, VELHA, "a outra clinica nao foi tocada");
  assert.equal(tokenNaEvolution("cli_rw_b"), b0);
});

test("--aplicar: Evolution que falha deixa o token de antes valendo sem prazo; a nova tentativa conserta", async () => {
  const b0 = tokenNaEvolution("cli_rw_b");
  evo.ctl.falharSetWebhook = true;
  let r;
  try {
    r = await regravarWebhooks({ db: banco.db, wa, base: NOVA, aplicar: true, log: silencio });
  } finally {
    evo.ctl.falharSetWebhook = false;
  }
  assert.deepEqual(r, { instancias: 2, regravadas: 0, puladas: 0, falhas: 2 });
  assert.equal(tokenNaEvolution("cli_rw_b"), b0, "a Evolution ficou com o de antes");
  const c = await banco.db.one("SELECT managed_token_prev_until, managed_connect_until FROM wa_connections WHERE clinic_id = 'cli_rw_b'");
  assert.equal(c.managed_token_prev_until, null, "o anterior vale ate o novo confirmar");
  assert.equal(c.managed_connect_until, null);
  assert.equal(await confere("cli_rw_b", b0), true);

  // Segunda tentativa: o token que a Evolution tinha (b0) e o que ganha a janela, nao o que falhou.
  const r2 = await regravarWebhooks({ db: banco.db, wa, base: NOVA, aplicar: true, log: silencio });
  assert.deepEqual(r2, { instancias: 2, regravadas: 2, puladas: 0, falhas: 0 });
  const b2 = tokenNaEvolution("cli_rw_b");
  assert.equal(webhookNaEvolution("cli_rw_b").origin, "https://novo.exemplo.test");
  assert.equal(await confere("cli_rw_b", b2), true);
  assert.equal(await confere("cli_rw_b", b0), true, "o de antes com os 5 min");
});

test("--aplicar: conexao em andamento (concessao do Conectar) e pulada, sem mexer no token", async () => {
  const t = tokenNaEvolution("cli_rw_a");
  await banco.db.run("UPDATE wa_connections SET managed_connect_until = (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint + 60000 WHERE clinic_id = 'cli_rw_a'");
  try {
    const r = await regravarWebhooks({ db: banco.db, wa, base: NOVA, clinicId: "cli_rw_a", aplicar: true, log: silencio });
    assert.deepEqual(r, { instancias: 1, regravadas: 0, puladas: 1, falhas: 0 });
    assert.equal(tokenNaEvolution("cli_rw_a"), t);
    assert.notEqual((await banco.db.one("SELECT managed_connect_until FROM wa_connections WHERE clinic_id = 'cli_rw_a'")).managed_connect_until, null, "a concessao do outro fica");
  } finally {
    await banco.db.run("UPDATE wa_connections SET managed_connect_until = NULL WHERE clinic_id = 'cli_rw_a'");
  }
  // Clinica fora do gerenciado chamada direto: nada a fazer.
  assert.deepEqual(await wa.regravarWebhookManaged("cli_rw_meta", { webhookBase: NOVA }), { pulado: "fora_do_gerenciado" });
});
