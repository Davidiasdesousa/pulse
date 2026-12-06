// M4-T2: resultado de exame e anexos do atendimento pelo storage (chave por clínica), download
// por stream só depois da checagem de acesso, magic bytes mantidos, nada em disco fora do storage
// e arquivo antigo (de antes do M4) ainda legível.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";
import { createLocalStorage } from "../server/storage/index.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./helpers/pg.mjs";
import { createStorageDelHandler } from "../server/jobs/handlers/storage-del.mjs";
import { GUARDA_UPLOAD_S } from "../server/storage/limpeza.mjs";
import { inserirClinica } from "./helpers/contas.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-arquivos-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
process.env.PULSO_SETUP_TOKEN = "token-de-teste";

const examesDir = path.join(tmpDir, "exames-antigos");
/** Storage local espiado: registra put/del e pode falhar de propósito. */
const real = createLocalStorage({ dir: path.join(tmpDir, "storage") });
const chamadas = { put: [], del: [] };
let falhar = false;
let falharDel = false;
const storage = {
  driver: "local",
  async put(key, buf, opts) {
    if (falhar) throw new Error("storage fora do ar (teste)");
    chamadas.put.push(key);
    return real.put(key, buf, opts);
  },
  async getStream(key) {
    if (falhar) throw new Error("storage fora do ar (teste)");
    return real.getStream(key);
  },
  async del(key) {
    if (falharDel) throw new Error("storage fora do ar ao apagar (teste)");
    chamadas.del.push(key);
    return real.del(key);
  },
  exists: (key) => real.exists(key),
};

let server;
let db;
let base;
let cookie;
let jobs;

before(async () => {
  const created = await createApp({
    db: await dbDeTeste(path.join(tmpDir, "arquivos.sqlite")),
    autoSeed: false, silent: true, whatsappDir: tmpDir, examesDir, midiaDir: path.join(tmpDir, "midia"), storage,
  });
  db = created.db;
  jobs = created.jobs;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setupToken: "token-de-teste", name: "Dono", email: "dono@teste.com", password: "senha-bem-forte-123" }),
  });
  assert.equal(res.status, 201);
  cookie = res.headers.get("set-cookie").split(";")[0];
  const { user } = await res.json();
  const now = new Date().toISOString();
  await inserirClinica(db, { id: "cli_a", name: "Clinica A", now });
  await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, 'cli_a', 'owner', ?)", [user.id, now]);
  await db.run("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES ('pac_a', 'cli_a', 'Paciente A', '11999990000', ?, ?)", [now, now]);
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db.close(); } catch {}
  await apagarDbsDeTeste();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const api = (rota, metodo = "GET", corpo) =>
  fetch(`${base}/api/admin${rota}`, {
    method: metodo,
    headers: { "Content-Type": "application/json", Cookie: cookie, "X-Clinic-Id": "cli_a" },
    ...(corpo ? { body: JSON.stringify(corpo) } : {}),
  });
const pdf = (texto) => ({ name: "resultado.pdf", mime: "application/pdf", dataBase64: Buffer.from(`%PDF-1.4 ${texto}`).toString("base64") });

async function novoExame() {
  const r = await api("/exames", "POST", { patientId: "pac_a", names: ["Hemograma"] });
  assert.equal(r.status, 201);
  return (await r.json()).exams[0].id;
}

test("exame: o resultado vai para o storage na chave da clínica e volta por stream com a caixa de areia", async () => {
  const id = await novoExame();
  const r = await api(`/exames/${id}/chegou`, "POST", { file: pdf("hemoglobina 13") });
  assert.equal(r.status, 200);
  const row = await db.one("SELECT file_path FROM exames WHERE id = ?", [id]);
  assert.match(row.file_path, new RegExp(`^clinics/cli_a/exames/${id}_[0-9a-f]{12}\\.pdf$`));
  assert.ok(chamadas.put.includes(row.file_path));
  assert.equal(await storage.exists(row.file_path), true);
  const arq = await api(`/exames/${id}/arquivo`);
  assert.equal(arq.status, 200);
  assert.equal(await arq.text(), "%PDF-1.4 hemoglobina 13");
  assert.equal(arq.headers.get("content-type"), "application/pdf");
  assert.match(arq.headers.get("content-security-policy") || "", /sandbox/);
  assert.equal(arq.headers.get("cache-control"), "private, no-store");
  assert.ok(!fs.existsSync(examesDir), "nada gravado na pasta antiga de exames");

  // Trocar o resultado: chave nova, a antiga sai do storage depois do commit.
  const r2 = await api(`/exames/${id}/chegou`, "POST", { file: pdf("hemoglobina 14") });
  assert.equal(r2.status, 200);
  const nova = (await db.one("SELECT file_path FROM exames WHERE id = ?", [id])).file_path;
  assert.notEqual(nova, row.file_path);
  assert.ok(chamadas.del.includes(row.file_path));
  assert.equal(await storage.exists(row.file_path), false);
  assert.equal(await (await api(`/exames/${id}/arquivo`)).text(), "%PDF-1.4 hemoglobina 14");
});

test("exame: arquivo que não é o que diz ser não chega ao storage; exame entregue não aceita arquivo", async () => {
  const id = await novoExame();
  const antes = chamadas.put.length;
  const falso = await api(`/exames/${id}/chegou`, "POST", { file: { name: "x.pdf", mime: "application/pdf", dataBase64: Buffer.from("<html>").toString("base64") } });
  assert.equal(falso.status, 400);
  assert.equal(chamadas.put.length, antes, "magic bytes conferidos antes de subir");
  await db.run("UPDATE exames SET status = 'entregue' WHERE id = ?", [id]);
  assert.equal((await api(`/exames/${id}/chegou`, "POST", { file: pdf("x") })).status, 409);
  assert.equal(chamadas.put.length, antes);
});

test("storage fora do ar: 503 sem gravar o exame; objeto sumido: 404", async () => {
  const id = await novoExame();
  falhar = true;
  try {
    const r = await api(`/exames/${id}/chegou`, "POST", { file: pdf("x") });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, "STORAGE_UNAVAILABLE");
    assert.equal((await db.one("SELECT status, file_path FROM exames WHERE id = ?", [id])).status, "pedido", "nada mudou no exame");
  } finally {
    falhar = false;
  }
  assert.equal((await api(`/exames/${id}/chegou`, "POST", { file: pdf("y") })).status, 200);
  const key = (await db.one("SELECT file_path FROM exames WHERE id = ?", [id])).file_path;
  await real.del(key);
  assert.equal((await api(`/exames/${id}/arquivo`)).status, 404);
});

test("anexo: sobe para o storage, baixa por stream, apagar tira do storage", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const up = await api("/anexos", "POST", { patientId: "pac_a", file: { name: "../ferida.png", mime: "image/png", dataBase64: png.toString("base64") } });
  assert.equal(up.status, 201);
  const { anexo } = await up.json();
  const key = (await db.one("SELECT file_path FROM anexos WHERE id = ?", [anexo.id])).file_path;
  assert.equal(key, `clinics/cli_a/anexos/${anexo.id}.png`);
  const arq = await api(`/anexos/${anexo.id}/arquivo`);
  assert.equal(arq.status, 200);
  assert.ok(Buffer.from(await arq.arrayBuffer()).equals(png));
  assert.equal(arq.headers.get("content-length"), String(png.length));
  assert.equal((await api(`/anexos/${anexo.id}`, "DELETE")).status, 200);
  assert.equal(await storage.exists(key), false);
  assert.equal((await api(`/anexos/${anexo.id}/arquivo`)).status, 404);
});

test("arquivo gravado em disco antes do M4 continua legível (só leitura, dentro da pasta antiga)", async () => {
  const id = await novoExame();
  const dir = path.join(examesDir, "cli_a");
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, `${id}.pdf`);
  fs.writeFileSync(fp, "%PDF-1.4 antigo");
  await db.run("UPDATE exames SET status = 'chegou', file_path = ?, file_name = 'antigo.pdf', file_mime = 'application/pdf' WHERE id = ?", [fp, id]);
  const arq = await api(`/exames/${id}/arquivo`);
  assert.equal(arq.status, 200);
  assert.equal(await arq.text(), "%PDF-1.4 antigo");
  // Caminho fora da pasta antiga nunca é lido.
  await db.run("UPDATE exames SET file_path = ? WHERE id = ?", [process.env.PULSO_SECRET_KEY_FILE, id]);
  assert.equal((await api(`/exames/${id}/arquivo`)).status, 404);
});

test("revisão do M4, I2: chamadas simultâneas de /chegou não deixam arquivo órfão (linha do exame travada)", async () => {
  const id = await novoExame();
  const rs = await Promise.all([1, 2, 3, 4].map((i) => api(`/exames/${id}/chegou`, "POST", { file: pdf(`versao ${i}`) })));
  for (const r of rs) assert.equal(r.status, 200);
  const e = await db.one("SELECT file_path FROM exames WHERE id = ?", [id]);
  const pasta = path.join(tmpDir, "storage", "clinics", "cli_a", "exames");
  const sobra = fs.readdirSync(pasta).filter((n) => n.startsWith(id));
  assert.deepEqual(sobra, [path.basename(e.file_path)], "só o arquivo que o banco aponta fica no storage");
});

async function ate(cond, ms = 15_000) {
  const limite = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > limite) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

test("revisão do M4, M1: del que falha depois do commit vira job storage.del e a fila apaga depois", async () => {
  const id = await novoExame();
  assert.equal((await api(`/exames/${id}/chegou`, "POST", { file: pdf("um") })).status, 200);
  const antigo = (await db.one("SELECT file_path FROM exames WHERE id = ?", [id])).file_path;
  falharDel = true;
  try {
    assert.equal((await api(`/exames/${id}/chegou`, "POST", { file: pdf("dois") })).status, 200);
  } finally {
    falharDel = false;
  }
  const job = await db.one("SELECT id FROM pgboss.job WHERE name = 'storage.del' AND data->>'key' = ? AND data->>'seSemUso' IS NULL", [antigo]);
  assert.ok(job, "o del que falhou virou job");
  // Espera o job chegar a um estado final (com o Postgres compartilhado carregado, o worker pode
  // demorar mais que 15 s para pegar o job, e uma falha passageira volta com retryDelay de 30 s).
  const FINAIS = ["completed", "failed", "cancelled"];
  const estadoDoJob = async () => (await db.one("SELECT state FROM pgboss.job WHERE id = ?", [job.id]))?.state;
  assert.ok(await ate(async () => FINAIS.includes(await estadoDoJob()), 180_000), `o job storage.del nao terminou (estado: ${await estadoDoJob()})`);
  assert.equal(await estadoDoJob(), "completed", "o job storage.del terminou sem erro");
  assert.ok(!(await real.exists(antigo)), "a fila apagou o arquivo trocado");
});

test("revisão do M4, M1: cada upload agenda a guarda; ela só apaga objeto que nada no banco referencia", async () => {
  const id = await novoExame();
  assert.equal((await api(`/exames/${id}/chegou`, "POST", { file: pdf("guarda") })).status, 200);
  const key = (await db.one("SELECT file_path FROM exames WHERE id = ?", [id])).file_path;
  const guarda = await db.one("SELECT start_after FROM pgboss.job WHERE name = 'storage.del' AND data->>'key' = ? AND (data->>'seSemUso')::boolean", [key]);
  assert.ok(guarda, "guarda agendada");
  assert.ok(new Date(guarda.start_after).getTime() > Date.now() + (GUARDA_UPLOAD_S - 60) * 1000, "para daqui a ~15 min");
  const handler = createStorageDelHandler({ db, storage: real });
  assert.deepEqual(await handler({ key, seSemUso: true }), { emUso: true });
  assert.equal(await real.exists(key), true);
  // Objeto subido cuja tx não chegou ao commit (processo caiu): ninguém aponta para ele.
  const orfao = "clinics/cli_a/exames/orfao_1.pdf";
  await real.put(orfao, Buffer.from("%PDF-1.4 orfao"));
  assert.deepEqual(await handler({ key: orfao, seSemUso: true }), { apagado: true });
  assert.equal(await real.exists(orfao), false);
  // Mídia do site e do WhatsApp: referência pela URL / pelo meta_json.
  await db.run("UPDATE clinics SET logo_url = '/midia/cli_a/img_logo1.png' WHERE id = 'cli_a'");
  assert.deepEqual(await handler({ key: "clinics/cli_a/site/img_logo1.png", seSemUso: true }), { emUso: true });
  assert.deepEqual(await handler({ key: "clinics/cli_a/site/img_outra.png", seSemUso: true }), { apagado: true });
  assert.deepEqual(await handler({ key: "clinics/cli_a/whatsapp/wa_X1.jpg", seSemUso: true }), { apagado: true });
  await assert.rejects(handler({ key: "../fora" }), TypeError);
  void jobs;
});

test("revisão do M5a, I-1: a guarda da mídia do WhatsApp não apaga enquanto o wa.inbound não gravou (reagenda)", async () => {
  const key = "clinics/cli_a/whatsapp/wa_PENDENTE1.jpg";
  await real.put(key, Buffer.from("jpg"));
  // wa.inbound ainda na fila (em retentativa, por exemplo): a mensagem com a mídia não foi gravada.
  const msg = { phone: "5511988887777", text: "📷 Imagem", waId: "PENDENTE1", meta: { media: { kind: "image", file: "wa_PENDENTE1.jpg", mimetype: "image/jpeg" } } };
  const idJob = await jobs.enqueue("wa.inbound", { clinicId: "cli_a", messages: [msg] }, { startAfter: 3600 });
  const handler = createStorageDelHandler({ db, storage: real });
  assert.deepEqual(await handler({ key, seSemUso: true }), { adiado: true });
  assert.equal(await real.exists(key), true);
  const nova = await db.all("SELECT start_after FROM pgboss.job WHERE name = 'storage.del' AND data->>'key' = ? AND state = 'created'", [key]);
  assert.equal(nova.length, 1, "a guarda foi reagendada");
  // Revisão da M5b (M-7): `_` no nome não é curinga (wa_PENDENTE_.jpg não é wa_PENDENTE1.jpg).
  await real.put("clinics/cli_a/whatsapp/wa_PENDENTE_.jpg", Buffer.from("jpg"));
  assert.deepEqual(await handler({ key: "clinics/cli_a/whatsapp/wa_PENDENTE_.jpg", seSemUso: true }), { apagado: true });
  // Outra clínica com o mesmo nome de arquivo não segura a chave desta.
  assert.deepEqual(await handler({ key: "clinics/cli_b/whatsapp/wa_PENDENTE1.jpg", seSemUso: true }), { apagado: true });
  // O job saiu da fila sem gravar (ex.: foi para a fila de falhas): a guarda seguinte apaga.
  await db.run("DELETE FROM pgboss.job WHERE id = ?", [idJob]);
  assert.deepEqual(await handler({ key, seSemUso: true }), { apagado: true });
  assert.equal(await real.exists(key), false);
});

test("revisão do M4, M7: download só abre chave com o prefixo da clínica ativa", async () => {
  const id = await novoExame();
  const alheia = "clinics/cli_b/exames/exm_alheio.pdf";
  await real.put(alheia, Buffer.from("%PDF-1.4 de outra clinica"));
  await db.run("UPDATE exames SET status = 'chegou', file_path = ?, file_name = 'x.pdf', file_mime = 'application/pdf' WHERE id = ?", [alheia, id]);
  const r = await api(`/exames/${id}/arquivo`);
  assert.equal(r.status, 404);
  assert.ok(!(await r.text()).includes("outra clinica"));
  await real.del(alheia);
});
