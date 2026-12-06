// Revisao M11 (dados I-2): remover uma clinica pelo Modo Agencia tambem desliga o WhatsApp
// gerenciado dela (logout e remocao da instancia na Evolution, por melhor esforco) e apaga os
// arquivos dela no storage pela fila (`storage.del` com o prefixo da clinica), como o purge.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { subirApp } from "./helpers/plataforma.mjs";
import { criarEvolutionFalsa } from "./helpers/evolution-falso.mjs";
import { createEvolutionClient, nomeDaInstancia } from "../server/wa/evolution-client.mjs";
import { storageKey } from "../server/storage/index.mjs";
import { QUEUES } from "../server/jobs/boss.mjs";

let S;
let evo;
let dono;
let cookie;

before(async () => {
  evo = await criarEvolutionFalsa();
  S = await subirApp("agencia-limpeza", { evolution: createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey }) });
  dono = await S.criarUsuario("dono@limpeza.test");
  await S.criarClinicaComDono("cli_matriz", dono);
  cookie = await S.login("dono@limpeza.test");
});
after(async () => {
  await S?.fechar();
  await evo?.fechar?.();
});

async function esperar(cond, ms = 30_000) {
  const ate = Date.now() + ms;
  while (Date.now() < ate) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const existe = async (key) => S.storage.exists(key);

test("remover clinica (Agencia): instancia gerenciada sai da Evolution e os arquivos saem do storage", async () => {
  const nova = await S.http("POST", "/api/admin/agency/clinics", { cookie, headers: { "X-Clinic-Id": "cli_matriz" }, body: { name: "Filial" } });
  assert.equal(nova.status, 201, JSON.stringify(nova.json));
  const id = nova.json.clinic.id;
  const nome = nomeDaInstancia(id);

  // WhatsApp gerenciado conectado e arquivos da clinica (site, exame) no storage.
  await createEvolutionClient({ baseUrl: evo.url, apiKey: evo.apiKey }).createInstance(nome, "http://127.0.0.1:1/webhook");
  evo.abrir(nome);
  const agora = new Date().toISOString();
  await S.db.run(
    "INSERT INTO wa_connections (clinic_id, provider, config_enc, managed_state, updated_at, webhook_token) VALUES (?, 'evolution_managed', '', 'open', ?, ?)",
    [id, agora, `tok_${id}`],
  );
  const chaves = [storageKey(id, "site", "img_capa.png"), storageKey(id, "exames", "exm_1.pdf")];
  for (const k of chaves) await S.storage.put(k, Buffer.from("x"), { contentType: "application/octet-stream" });
  // Arquivo de outra clinica com prefixo parecido nao pode sair.
  const vizinha = storageKey(`${id}x`, "site", "img_capa.png");
  await S.storage.put(vizinha, Buffer.from("x"), { contentType: "image/png" });
  const daMatriz = storageKey("cli_matriz", "site", "img_logo.png");
  await S.storage.put(daMatriz, Buffer.from("x"), { contentType: "image/png" });

  const del = await S.http("DELETE", `/api/admin/agency/clinics/${id}`, { cookie, headers: { "X-Clinic-Id": "cli_matriz" } });
  assert.equal(del.status, 200, JSON.stringify(del.json));

  assert.ok(evo.chamadas.some((c) => c.method === "DELETE" && c.path.startsWith("/instance/logout") && c.path.includes(nome)), "logout na Evolution");
  assert.ok(!evo.instancias.has(nome), "instancia removida da Evolution");

  assert.ok(await esperar(async () => !(await existe(chaves[0])) && !(await existe(chaves[1]))), "arquivos da clinica removida saem do storage");
  assert.equal(await existe(vizinha), true);
  assert.equal(await existe(daMatriz), true);
});

test("storage.del por prefixo nao apaga nada de clinica que ainda existe", async () => {
  const k = storageKey("cli_matriz", "site", "img_viva.png");
  await S.storage.put(k, Buffer.from("x"), { contentType: "image/png" });
  const jobId = await S.jobs.enqueue(QUEUES.STORAGE_DEL, { prefixo: "clinics/cli_matriz/" });
  assert.ok(jobId);
  assert.ok(await esperar(async () => {
    const j = await S.db.one("SELECT state FROM pgboss.job WHERE id = ?", [jobId]);
    return j?.state === "completed" || j?.state === "failed";
  }));
  assert.equal(await existe(k), true);
});
