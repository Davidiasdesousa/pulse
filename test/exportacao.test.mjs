// M10-T3: exportacao total da clinica. ZIP sem dependencia, JSON por tabela so com as linhas da
// clinica (segredos fora), arquivos do storage da clinica, pacote no storage, link assinado de
// 72 h por e-mail para o dono, download por stream. Pedido pelo dono (Minha conta, livre no
// somente leitura) e pelo superadmin (motivo, auditoria, sem link na resposta).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import { QUEUES, QUEUE_OPTIONS } from "../server/jobs/boss.mjs";
import { EXPORTACAO_EM_CURSO_MS, FORA_DA_EXPORTACAO, TABELAS_DA_CLINICA, ehColunaSegredo, exportarConta, formatarExportacao, linkDoPacote, montarPacote, solicitarExportacao } from "../server/lgpd/exportacao.mjs";
import { criarZip, lerZip } from "../server/lgpd/zip.mjs";
import { encryptJson } from "../server/secrets.mjs";
import { createLocalStorage, storageKey } from "../server/storage/index.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

const rand = crypto.randomBytes(3).toString("hex");
const MARCA_A = `MARCA_A_${rand}`;
const MARCA_B = `MARCA_B_${rand}`;
const SEGREDOS = [`tok-confirm-${rand}`, `tok-proposta-${rand}`, `hash-chave-${rand}`, `segredo-webhook-${rand}`, `tv-${rand}`, `wh-token-${rand}`];

let A;
let storage;
let dono;
let membro;
let admin;
const CLI_A = "cli_exp_a";
const CLI_A2 = "cli_exp_a2";
const CLI_B = "cli_exp_b";

async function povoar(db, clinicId, marca, { segredos = false } = {}) {
  const now = new Date().toISOString();
  await db.run("UPDATE clinics SET name = ?, tv_token = ? WHERE id = ?", [`${marca} clinica`, segredos ? SEGREDOS[4] : null, clinicId]);
  await db.run("INSERT INTO professionals (id, clinic_id, name, role, created_at) VALUES (?, ?, ?, 'Dentista', ?)", [`pro_${clinicId}`, clinicId, `${marca} Dra`, now]);
  await db.run("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [`pat_${clinicId}`, clinicId, `${marca} Paciente`, "11999990000", now, now]);
  await db.run(
    "INSERT INTO appointments (id, clinic_id, professional_id, patient_id, starts_at, ends_at, confirm_token, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [`apt_${clinicId}`, clinicId, `pro_${clinicId}`, `pat_${clinicId}`, "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", segredos ? SEGREDOS[0] : `t-${clinicId}`, `${marca} nota`, now, now],
  );
  await db.run("INSERT INTO proposals (id, clinic_id, patient_id, title, token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
    `prp_${clinicId}`,
    clinicId,
    `pat_${clinicId}`,
    `${marca} proposta`,
    segredos ? SEGREDOS[1] : `p-${clinicId}`,
    now,
    now,
  ]);
  await db.run("INSERT INTO api_keys (id, clinic_id, name, key_hash, key_prefix, created_at) VALUES (?, ?, 'n8n', ?, 'pk_', ?)", [`key_${clinicId}`, clinicId, segredos ? SEGREDOS[2] : `h-${clinicId}`, now]);
  await db.run("INSERT INTO webhooks (id, clinic_id, name, url, secret, created_at) VALUES (?, ?, 'hook', 'https://exemplo.com/h', ?, ?)", [`whk_${clinicId}`, clinicId, segredos ? SEGREDOS[3] : `s-${clinicId}`, now]);
  await db.run("INSERT INTO wa_connections (clinic_id, provider, config_enc, webhook_token, updated_at) VALUES (?, 'meta', ?, ?, ?)", [
    clinicId,
    encryptJson({ meta: { token: `${marca}-meta` } }, { clinicId }),
    segredos ? SEGREDOS[5] : `w-${clinicId}`,
    now,
  ]);
  await storage.put(storageKey(clinicId, "exames", "exm_1.pdf"), Buffer.from(`%PDF ${marca} exame`), { contentType: "application/pdf" });
  await storage.put(storageKey(clinicId, "whatsapp", "audio.ogg"), Buffer.from(`OggS ${marca}`), { contentType: "audio/ogg" });
  // Pacote antigo: nao entra no pacote novo.
  await storage.put(storageKey(clinicId, "exports", "exp_antigo.zip"), Buffer.from(`PK ${marca} antigo`), { contentType: "application/zip" });
}

before(async () => {
  A = await subirApp("exportacao");
  storage = createLocalStorage({ dir: path.join(A.tmpDir, "storage") });
  const u = await A.criarUsuario("dono-exp@clinica.test", { nome: "Dona" });
  await A.criarClinicaComDono(CLI_A, u, { accountId: "acc_exp_a" });
  await A.criarClinicaComDono(CLI_A2, u, { accountId: "acc_exp_a" });
  const m = await A.criarUsuario("membro-exp@clinica.test");
  await A.db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'atendente', ?)", [m, CLI_A, new Date().toISOString()]);
  const ub = await A.criarUsuario(`dono-${MARCA_B.toLowerCase()}@clinica.test`);
  await A.criarClinicaComDono(CLI_B, ub, { accountId: "acc_exp_b" });
  await povoar(A.db, CLI_A, MARCA_A, { segredos: true });
  await povoar(A.db, CLI_A2, MARCA_A);
  await povoar(A.db, CLI_B, MARCA_B);
  dono = await A.login("dono-exp@clinica.test");
  membro = await A.login("membro-exp@clinica.test");
  admin = await A.superadmin("admin-exp@pulso.app", "owner");
});
after(async () => {
  await A?.fechar();
});

test("zip: deflate e store, nome em UTF-8, CRC conferido; nome perigoso recusado", async () => {
  const z = criarZip({ data: new Date("2026-12-06T12:00:00Z") });
  await z.adicionar("dados/pacientes.json", JSON.stringify({ nome: "Ação ".repeat(200) }));
  await z.adicionar("arquivos/exames/laudo.pdf", Buffer.from("%PDF-1.4 binario \x00\x01"));
  await z.adicionar("vazio.txt", "");
  for (const ruim of ["../x", "/abs", "a//b", "a/./b", ""]) await assert.rejects(() => z.adicionar(ruim, "x"), TypeError);
  await assert.rejects(() => z.adicionar("vazio.txt", "x"), /repetida/);
  const buf = z.finalizar();
  const lido = lerZip(buf);
  assert.deepEqual([...lido.keys()], ["dados/pacientes.json", "arquivos/exames/laudo.pdf", "vazio.txt"]);
  assert.equal(JSON.parse(lido.get("dados/pacientes.json").toString("utf8")).nome.slice(0, 5), "Ação ");
  assert.equal(lido.get("arquivos/exames/laudo.pdf").toString("latin1"), "%PDF-1.4 binario \x00\x01");
  assert.equal(lido.get("vazio.txt").length, 0);
  // O JSON foi comprimido (metodo 8) e o PDF guardado (metodo 0): o pacote e menor que o JSON cru.
  assert.ok(buf.length < 1200, `zip com ${buf.length} bytes`);
  // CRC corrompido e detectado.
  const estragado = Buffer.from(buf);
  estragado[60] ^= 0xff;
  assert.throws(() => lerZip(estragado));
});

test("toda tabela com clinic_id esta no pacote ou fora dele com motivo", async () => {
  const comClinica = (
    await A.db.all("SELECT table_name AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'clinic_id' ORDER BY 1")
  ).map((r) => r.t);
  const noPacote = new Set(TABELAS_DA_CLINICA.map((t) => t.tabela));
  const semDecisao = comClinica.filter((t) => !noPacote.has(t) && !FORA_DA_EXPORTACAO[t]);
  assert.deepEqual(semDecisao, [], "tabela nova com clinic_id: decida se entra na exportacao");
  for (const t of ["config_enc", "token", "confirm_token", "tv_token", "key_hash", "secret", "webhook_token", "managed_token_hash_prev", "password_hash", "managed_qr"]) assert.ok(ehColunaSegredo(t), t);
  for (const t of ["input_tokens", "key_prefix", "name", "managed_token_prev_until"]) assert.ok(!ehColunaSegredo(t), t);
});

test("pacote de A: so linhas e arquivos de A, sem MARCA_B_ e sem segredos", async () => {
  const { buf, resumo } = await montarPacote(A.db, storage, { clinicId: CLI_A, exportId: "exp_teste" });
  const zip = lerZip(buf);
  const tudo = [...zip.entries()].map(([nome, c]) => `${nome}\n${c.toString("latin1")}`).join("\n");
  assert.ok(!tudo.includes(MARCA_B), "nada de B no pacote de A");
  assert.ok(!tudo.toLowerCase().includes(MARCA_B.toLowerCase()), "nem em minusculas (e-mail)");
  for (const s of SEGREDOS) assert.ok(!tudo.includes(s), `segredo ${s} fora do pacote`);
  assert.ok(!/"(enc1|v2):/.test(tudo), "credencial cifrada fora do pacote");
  assert.ok(tudo.includes(MARCA_A));
  const pacientes = JSON.parse(zip.get("dados/patients.json").toString("utf8"));
  assert.deepEqual(pacientes.map((p) => p.id), [`pat_${CLI_A}`]);
  const consulta = JSON.parse(zip.get("dados/appointments.json").toString("utf8"))[0];
  assert.equal(consulta.notes, `${MARCA_A} nota`);
  assert.ok(!("confirm_token" in consulta));
  assert.ok(!("config_enc" in JSON.parse(zip.get("dados/wa_connections.json").toString("utf8"))[0]));
  const usuarios = JSON.parse(zip.get("dados/usuarios.json").toString("utf8"));
  assert.deepEqual(usuarios.map((u) => u.email).sort(), ["dono-exp@clinica.test", "membro-exp@clinica.test"]);
  assert.ok(usuarios.every((u) => !("password_hash" in u)));
  // Arquivos: os de A, sem o pacote antigo.
  assert.deepEqual([...zip.keys()].filter((k) => k.startsWith("arquivos/")).sort(), ["arquivos/exames/exm_1.pdf", "arquivos/whatsapp/audio.ogg"]);
  assert.equal(zip.get("arquivos/exames/exm_1.pdf").toString("utf8"), `%PDF ${MARCA_A} exame`);
  assert.equal(resumo.arquivos, 2);
  assert.equal(resumo.tabelas.patients, 1);
  const manifesto = JSON.parse(zip.get("manifesto.json").toString("utf8"));
  assert.equal(manifesto.clinica.id, CLI_A);
  assert.ok(zip.has("LEIAME.txt") && zip.has("conta/conta.json") && zip.has("conta/assinaturas.json"));
});

test("Minha conta: o dono pede, o job gera os pacotes das clinicas da conta, o e-mail leva o link e o download sai por stream", async () => {
  const sem = await A.http("POST", "/api/admin/conta/exportacao", { cookie: membro, headers: { "X-Clinic-Id": CLI_A } });
  assert.equal(sem.status, 403, "so o dono da conta");
  const r = await A.http("POST", "/api/admin/conta/exportacao", { cookie: dono, headers: { "X-Clinic-Id": CLI_A } });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  assert.deepEqual(r.json.exports.map((e) => e.clinicId).sort(), [CLI_A, CLI_A2]);
  assert.ok(r.json.exports.every((e) => e.status === "pending" && !e.link));
  const de_novo = await A.http("POST", "/api/admin/conta/exportacao", { cookie: dono, headers: { "X-Clinic-Id": CLI_A } });
  assert.equal(de_novo.status, 409);
  assert.equal(de_novo.json.code, "EXPORT_IN_PROGRESS");

  await A.jobs.drain({ queues: [QUEUES.TENANT_EXPORT], timeoutMs: 30_000 });
  const linhas = await A.db.all("SELECT * FROM tenant_exports WHERE account_id = 'acc_exp_a' ORDER BY clinic_id");
  assert.deepEqual(linhas.map((l) => [l.clinic_id, l.status, l.origin]), [[CLI_A, "ready", "owner"], [CLI_A2, "ready", "owner"]]);
  for (const l of linhas) {
    assert.equal(l.storage_key, `clinics/${l.clinic_id}/exports/${l.id}.zip`);
    assert.equal(Date.parse(l.expires_at) - Date.parse(l.ready_at), 72 * 3600 * 1000);
    assert.ok(l.notified_at);
  }
  const emails = await A.db.all("SELECT to_email, payload_json FROM email_outbox WHERE template = 'exportacao-pronta' ORDER BY created_at");
  assert.equal(emails.length, 2);
  assert.ok(emails.every((e) => e.to_email === "dono-exp@clinica.test"));
  const link = JSON.parse(emails[0].payload_json).link;
  assert.match(link, /\/api\/public\/exportacao\/exp_[0-9a-f]+\?ate=\d+&ass=/);

  // Download pelo link (sem login).
  const u = new URL(link);
  const res = await fetch(`${A.base}${u.pathname}${u.search}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/zip");
  assert.match(String(res.headers.get("content-disposition")), /attachment; filename="bioleitura-.+\.zip"/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const zip = lerZip(Buffer.from(await res.arrayBuffer()));
  assert.ok(zip.has("manifesto.json"));
  assert.ok(![...zip.values()].some((c) => c.toString("latin1").includes(MARCA_B)));
  const id = u.pathname.split("/").pop();
  assert.equal(Number((await A.db.one("SELECT downloads FROM tenant_exports WHERE id = ?", [id])).downloads), 1);

  // Assinatura errada, outro id com a assinatura deste, link vencido.
  const ass = u.searchParams.get("ass") || "";
  const ate = u.searchParams.get("ate");
  const outro = linhas.find((l) => l.id !== id).id;
  const trocada = ass.slice(0, -1) + (ass.endsWith("A") ? "B" : "A");
  assert.equal((await fetch(`${A.base}/api/public/exportacao/${id}?ate=${ate}&ass=${trocada}`)).status, 403);
  assert.equal((await fetch(`${A.base}/api/public/exportacao/${outro}?ate=${ate}&ass=${ass}`)).status, 403);
  assert.equal((await fetch(`${A.base}/api/public/exportacao/${id}?ate=${Number(ate) + 1}&ass=${ass}`)).status, 403);
  const vencida = { id, expires_at: new Date(Date.now() - 1000).toISOString() };
  const v = new URL(linkDoPacote(A.base, vencida));
  assert.equal((await fetch(`${A.base}${v.pathname}${v.search}`)).status, 410);

  // A lista de Minha conta traz o link enquanto vale.
  const lista = await A.http("GET", "/api/admin/conta/exportacao", { cookie: dono, headers: { "X-Clinic-Id": CLI_A } });
  assert.equal(lista.status, 200);
  assert.ok(lista.json.exports.filter((e) => e.status === "ready").every((e) => /^http.+ass=/.test(e.link)));
  assert.equal((await A.http("GET", "/api/admin/conta/exportacao", { cookie: membro, headers: { "X-Clinic-Id": CLI_A } })).status, 403);
});

test("conta cancelada (somente leitura) ainda pede a exportacao; o superadmin pede com motivo, auditado e sem link", async () => {
  const cancelada = new Date().toISOString();
  await A.db.run("UPDATE accounts SET status = 'cancelled', cancelled_at = ? WHERE id = 'acc_exp_a'", [cancelada]);
  try {
    // Minha conta mostra ate quando da para consultar e exportar (Q7: 90 dias).
    const mc = await A.http("GET", "/api/admin/conta", { cookie: dono, headers: { "X-Clinic-Id": CLI_A } });
    assert.equal(mc.json.account.purgeAt, new Date(Date.parse(cancelada) + 90 * 86_400_000).toISOString());
    // Outra escrita continua barrada (423); a exportacao nao.
    const outra = await A.http("POST", "/api/admin/patients", { cookie: dono, headers: { "X-Clinic-Id": CLI_A }, body: { name: "X", phone: "11988887777" } });
    assert.equal(outra.status, 423);
    const r = await A.http("POST", "/api/admin/conta/exportacao", { cookie: dono, headers: { "X-Clinic-Id": CLI_A } });
    assert.equal(r.status, 202, JSON.stringify(r.json));
    await A.jobs.drain({ queues: [QUEUES.TENANT_EXPORT], timeoutMs: 30_000 });

    const semMotivo = await A.http("POST", "/api/platform/accounts/acc_exp_b/export", { cookie: admin.cookie, body: {} });
    assert.equal(semMotivo.status, 400);
    const p = await A.http("POST", "/api/platform/accounts/acc_exp_b/export", { cookie: admin.cookie, body: { reason: "pedido da clinica por telefone" } });
    assert.equal(p.status, 202, JSON.stringify(p.json));
    assert.ok(p.json.exports.every((e) => !("link" in e)), "superadmin nao recebe o link");
    const aud = await A.db.one("SELECT * FROM platform_audit WHERE action = 'account.export' AND target_id = 'acc_exp_b'");
    assert.equal(aud.reason, "pedido da clinica por telefone");
    await A.jobs.drain({ queues: [QUEUES.TENANT_EXPORT], timeoutMs: 30_000 });
    const b = await A.db.one("SELECT status, origin FROM tenant_exports WHERE account_id = 'acc_exp_b'");
    assert.deepEqual({ ...b }, { status: "ready", origin: "platform" });
    const mail = await A.db.one("SELECT to_email FROM email_outbox WHERE template = 'exportacao-pronta' AND to_email LIKE 'dono-marca_b_%'");
    assert.ok(mail, "o link vai para o dono da conta B, nao para o superadmin");
    const det = await A.http("GET", "/api/platform/accounts/acc_exp_b", { cookie: admin.cookie });
    assert.equal(det.status, 200);
    assert.equal(det.json.exports[0].status, "ready");
    assert.ok(!("link" in det.json.exports[0]));
  } finally {
    await A.db.run("UPDATE accounts SET status = 'active', cancelled_at = NULL WHERE id = 'acc_exp_a'");
  }
});

// ---------------------------------------------------------------------------
// Revisao de seguranca M10y
// ---------------------------------------------------------------------------

test("revisao M10y, I-3: pacote acima do teto falha cedo com EXPORT_TOO_LARGE, sem retentar e sem objeto no storage", async () => {
  const id = `exp_grande_${rand}`;
  await A.db.run("INSERT INTO tenant_exports (id, account_id, clinic_id, status, origin, reason, created_at) VALUES (?, 'acc_exp_b', ?, 'pending', 'platform', 'teste', ?)", [
    id,
    CLI_B,
    new Date().toISOString(),
  ]);
  const antes = (await storage.list(`clinics/${CLI_B}/exports/`)).length;
  // Teto de 64 bytes: so os arquivos da clinica ja passam. Nao lanca (a fila nao tenta de novo).
  const r = await exportarConta(A.db, { storage, log: {}, env: { PULSO_EXPORT_MAX_BYTES: "64" } }, { accountId: "acc_exp_b", exportIds: [id] });
  assert.equal(r.prontos, 0);
  const row = await A.db.one("SELECT * FROM tenant_exports WHERE id = ?", [id]);
  assert.equal(row.status, "failed");
  assert.match(row.error, /^EXPORT_TOO_LARGE/);
  assert.equal((await storage.list(`clinics/${CLI_B}/exports/`)).length, antes, "nada gravado");
  const tela = formatarExportacao(row);
  assert.equal(tela.errorCode, "EXPORT_TOO_LARGE");
  assert.equal(tela.error, "Exportação grande demais: fale com o suporte.");
  // A estimativa e a rede de seguranca no proprio zip: passou do teto, para.
  const z = criarZip({ maxBytes: 100 });
  await z.adicionar("a.bin", crypto.randomBytes(60), { comprimir: false });
  await assert.rejects(() => z.adicionar("b.bin", crypto.randomBytes(60), { comprimir: false }), (e) => e.code === "EXPORT_TOO_LARGE");
  await A.db.run("DELETE FROM tenant_exports WHERE id = ?", [id]);
});

test("revisao M10y, I-3: tabelas lidas em paginas sem perder nem repetir linha; fila com teto e uma exportacao por conta", async () => {
  const now = new Date().toISOString();
  for (let i = 0; i < 7; i += 1) {
    await A.db.run("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [`pat_pag_${i}`, CLI_A2, `Pag ${i}`, `1199999000${i}`, now, now]);
  }
  try {
    const { buf } = await montarPacote(A.db, storage, { clinicId: CLI_A2, exportId: "exp_pag", pagina: 2 });
    const ids = JSON.parse(lerZip(buf).get("dados/patients.json").toString("utf8")).map((p) => p.id);
    const esperado = (await A.db.all("SELECT id FROM patients WHERE clinic_id = ? ORDER BY id", [CLI_A2])).map((p) => p.id);
    assert.deepEqual([...ids].sort(), esperado);
    assert.equal(new Set(ids).size, ids.length);
  } finally {
    await A.db.run("DELETE FROM patients WHERE id LIKE 'pat_pag_%'");
  }
  // expireInSeconds cobre o tempo de um pacote no teto, e a fila nao roda duas da mesma conta.
  assert.equal(QUEUE_OPTIONS[QUEUES.TENANT_EXPORT].expireInSeconds * 1000, EXPORTACAO_EM_CURSO_MS);
  const chamadas = [];
  const jobs = { enqueue: async (fila, dados, opts) => (chamadas.push({ fila, dados, opts }), "job-x") };
  const r = await solicitarExportacao(A.db, jobs, { accountId: "acc_exp_b", origem: "platform", motivo: "teste", ignorarAndamento: true });
  assert.ok(r.jobId);
  assert.equal(chamadas[0].opts.singletonKey, "tenant.export:acc_exp_b");
  // O job que roda pega tambem os pedidos pendentes da conta que ficaram sem job (fila stately).
  const pendentes = (await A.db.all("SELECT id FROM tenant_exports WHERE account_id = 'acc_exp_b' AND status = 'pending'")).map((x) => x.id);
  assert.ok(pendentes.length >= 1);
  const g = await exportarConta(A.db, { storage, log: {} }, { accountId: "acc_exp_b", exportIds: [] });
  assert.equal(g.prontos, pendentes.length);
});

test("revisao M10y, menores 4 e 6: chave invalida no storage e pulada; trilha do suporte sai sem IP nem usuario", async () => {
  const now = new Date().toISOString();
  await A.db.run(
    "INSERT INTO audit_log (id, user_id, clinic_id, action, method, path, status, ip, user_agent, meta_json, created_at) VALUES (?, ?, ?, 'support.read', 'GET', '/api/admin/patients', 200, '10.9.8.7', 'Mozilla suporte', ?, ?)",
    [`aud_sup_${rand}`, "usr_admin_plataforma", CLI_A, JSON.stringify({ suporte: { id: "imp_1", admin: "usr_admin_plataforma", motivo: "chamado 42" } }), now],
  );
  await A.db.run(
    "INSERT INTO audit_log (id, user_id, clinic_id, action, method, path, status, ip, user_agent, meta_json, created_at) VALUES (?, ?, ?, 'admin.write', 'POST', '/api/admin/patients', 201, '10.1.1.1', 'Mozilla dona', '{}', ?)",
    [`aud_dona_${rand}`, "usr_da_dona", CLI_A, now],
  );
  const torto = {
    ...storage,
    list: async (p) => [...(await storage.list(p)), { key: `${p}exames/../../cli_exp_b/exames/exm_1.pdf`, size: 10 }],
  };
  try {
    const { buf } = await montarPacote(A.db, torto, { clinicId: CLI_A, exportId: "exp_torto" });
    const zip = lerZip(buf);
    assert.ok(![...zip.values()].some((c) => c.toString("latin1").includes(MARCA_B)));
    assert.equal(JSON.parse(zip.get("manifesto.json").toString("utf8")).arquivosIgnorados.length, 1);
    const trilha = JSON.parse(zip.get("dados/audit_log.json").toString("utf8"));
    const sup = trilha.find((l) => l.id === `aud_sup_${rand}`);
    assert.equal(sup.action, "support.read");
    assert.equal(sup.created_at, now);
    assert.equal(sup.ip, "");
    assert.equal(sup.user_id, null);
    assert.equal(sup.user_agent, "");
    assert.ok(!JSON.stringify(sup).includes("usr_admin_plataforma"), "nem o id do admin no meta");
    const dona = trilha.find((l) => l.id === `aud_dona_${rand}`);
    assert.equal(dona.ip, "10.1.1.1", "a trilha da propria clinica fica inteira");
    assert.equal(dona.user_id, "usr_da_dona");
  } finally {
    await A.db.run("DELETE FROM audit_log WHERE id IN (?, ?)", [`aud_sup_${rand}`, `aud_dona_${rand}`]);
  }
});

test("revisao M10y, menor 8: nome do zip conta bytes (UTF-8), nao caracteres", async () => {
  const z = criarZip();
  await z.adicionar("dados/ação-é.json", "{}");
  const lido = lerZip(z.finalizar());
  assert.ok(lido.has("dados/ação-é.json"));
});
