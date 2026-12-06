// M8-T3: configuracao dinamica do Traefik. Snapshot do YAML, escrita atomica, handler do
// domains.sync, registro no pg-boss e o disparo ao ativar e remover um dominio.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ARQUIVO_TRAEFIK, gravarAtomico, nomeDoRouter, registerDomainJobs, renderTraefikDomains, sincronizarDominios } from "../server/dominios-traefik.mjs";
import { lockResource } from "../server/data/locks.mjs";
import { subirApp } from "./helpers/plataforma.mjs";

const dirTraefik = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-traefik-"));
process.env.PULSO_ROOT_DOMAIN = "localhost";
process.env.PULSO_PUBLIC_URL = "http://app.localhost:4320";
process.env.PULSO_TRAEFIK_DYNAMIC_DIR = dirTraefik;
process.env.PULSO_TRAEFIK_SERVICE_URL = "http://pulso-app:4320";

const txt = new Map();
let A, dona;
before(async () => {
  A = await subirApp("dominios-traefik", {
    hostPadrao: "app.localhost:4320",
    // O desafio HTTP chega no proprio app (o dominio "aponta" para a plataforma).
    verificarHttp: async (dominio, token) => (await A.http("GET", `/.well-known/pulso/${token}`, { host: dominio })).json._texto,
    resolverTxt: async (nome) => {
      if (!txt.has(nome)) throw Object.assign(new Error("x"), { code: "ENOTFOUND" });
      return [[txt.get(nome)]];
    },
  });
  const u = await A.criarUsuario("dona@traefik.com");
  await A.criarClinicaComDono("cli_tr", u);
  await A.db.run("UPDATE clinics SET slug = 'clinica-tr' WHERE id = 'cli_tr'");
  dona = await A.login("dona@traefik.com");
});
after(async () => {
  await A?.fechar();
  fs.rmSync(dirTraefik, { recursive: true, force: true });
});

const SNAPSHOT = `# Gerado pelo Bio Leitura (M8-T3, job domains.sync). Nao edite: o arquivo e regravado a cada mudanca.
# Dominios ativos: 2; so desafio (pendentes): 1
http:
  routers:
    bioleitura-dominio-clinica-com-br:
      rule: "Host(\`clinica.com.br\`)"
      entryPoints:
        - https
      service: bioleitura-dominios
      tls:
        certResolver: letsencrypt
    bioleitura-dominio-clinica-com-br-desafio:
      rule: "Host(\`clinica.com.br\`) && PathPrefix(\`/.well-known/pulso/\`)"
      entryPoints:
        - http
      service: bioleitura-dominios
    bioleitura-dominio-pendente-com-br-desafio:
      rule: "Host(\`pendente.com.br\`) && PathPrefix(\`/.well-known/pulso/\`)"
      entryPoints:
        - http
      service: bioleitura-dominios
    bioleitura-dominio-www-dra--ana-com:
      rule: "Host(\`www.dra-ana.com\`)"
      entryPoints:
        - https
      service: bioleitura-dominios
      tls:
        certResolver: letsencrypt
    bioleitura-dominio-www-dra--ana-com-desafio:
      rule: "Host(\`www.dra-ana.com\`) && PathPrefix(\`/.well-known/pulso/\`)"
      entryPoints:
        - http
      service: bioleitura-dominios
  services:
    bioleitura-dominios:
      loadBalancer:
        passHostHeader: true
        servers:
          - url: "http://pulso-app:4320"
`;

test("renderTraefikDomains: snapshot (HTTPS para ativo, so o desafio HTTP para pendente; ordem alfabetica, sem repetidos nem invalidos)", () => {
  const yaml = renderTraefikDomains(
    [
      { domain: "www.dra-ana.com" },
      { domain: "clinica.com.br", status: "active" },
      { domain: "CLINICA.com.br", status: "pending" },
      { domain: "pendente.com.br", status: "pending" },
      { domain: "nao valido`) || Host(`x" },
      { domain: "" },
    ],
    "http://pulso-app:4320/qualquer",
  );
  assert.equal(yaml, SNAPSHOT);
  assert.notEqual(nomeDoRouter("a.b.com"), nomeDoRouter("a-b.com"));
  const vazio = renderTraefikDomains([], "http://pulso-app:4320");
  assert.match(vazio, /^ {2}routers: \{\}$/m);
  assert.match(vazio, /bioleitura-dominios:/);
  assert.throws(() => renderTraefikDomains([], "ftp://x"), /http/);
  assert.throws(() => renderTraefikDomains([], "http://x", { entrypoint: "a b" }), /entrypoint/);
});

test("gravarAtomico: grava, nao regrava igual, nao deixa temporario e escritas simultaneas deixam um arquivo inteiro", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-atomico-"));
  try {
    assert.equal(await gravarAtomico(dir, "x.yaml", "a: 1\n"), true);
    assert.equal(await gravarAtomico(dir, "x.yaml", "a: 1\n"), false);
    const conteudos = Array.from({ length: 12 }, (_, i) => `v: ${i}\n${"x".repeat(50_000)}\n`);
    await Promise.all(conteudos.map((c) => gravarAtomico(dir, "x.yaml", c).catch(() => null)));
    assert.ok(conteudos.includes(fs.readFileSync(path.join(dir, "x.yaml"), "utf8")), "um dos conteudos inteiro");
    assert.deepEqual(fs.readdirSync(dir), ["x.yaml"], "sem temporario sobrando");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("disparo: cadastrar poe o desafio; ativar poe o router HTTPS; remover tira; pendente nunca ganha HTTPS", async () => {
  const arquivo = path.join(dirTraefik, ARQUIVO_TRAEFIK);
  const r = await A.http("POST", "/api/admin/domains", { cookie: dona, body: { domain: "clinicatr.com.br" } });
  assert.equal(r.status, 201);
  await A.http("POST", "/api/admin/domains", { cookie: dona, body: { domain: "pendente-tr.com.br" } });
  txt.set("_pulso.clinicatr.com.br", r.json.domain.dns.txt.value);
  assert.equal((await A.http("POST", "/api/admin/domains/clinicatr.com.br/verify", { cookie: dona })).json.verified, true);
  const esperar = async (cond) => {
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(arquivo) && cond(fs.readFileSync(arquivo, "utf8"))) return fs.readFileSync(arquivo, "utf8");
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.fail("o YAML nao chegou ao estado esperado");
  };
  const yaml = await esperar((t) => t.includes('rule: "Host(`clinicatr.com.br`)"'));
  assert.ok(!yaml.includes('rule: "Host(`pendente-tr.com.br`)"'));
  assert.ok(yaml.includes("Host(`pendente-tr.com.br`) && PathPrefix"));
  assert.equal((await A.http("DELETE", "/api/admin/domains/clinicatr.com.br", { cookie: dona })).status, 200);
  await esperar((t) => !t.includes("clinicatr") && t.includes("Dominios ativos: 0"));
  // O sync marcou routed_at no ativo enquanto ele existiu (o pendente nunca).
  assert.equal((await A.db.one("SELECT routed_at FROM clinic_domains WHERE domain = 'pendente-tr.com.br'")).routed_at, null);
  await A.db.run("DELETE FROM clinic_domains WHERE domain = 'pendente-tr.com.br'");
});

test("sincronizarDominios (handler do job) e registerDomainJobs (fila, cron a cada 10 min e handler)", async () => {
  // [integração] O app do teste consome a fila (papel all) com PULSO_TRAEFIK_DYNAMIC_DIR: um sync que
  // os testes anteriores dispararam e ainda esta na fila gravaria o arquivo no meio deste teste.
  await A.jobs.drain({ queues: ["domains.sync"] });
  const agora = new Date().toISOString();
  await A.db.run("INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, verified_at, created_at, updated_at) VALUES ('job.com.br', 'cli_tr', 'active', 't', ?, ?, ?)", [agora, agora, agora]);
  const r1 = await sincronizarDominios(A.db, { log: {} });
  assert.deepEqual(r1, { gravado: true, dominios: 1 });
  assert.deepEqual(await sincronizarDominios(A.db, { log: {} }), { gravado: false, dominios: 1 }, "sem mudanca, nao regrava");
  assert.equal((await sincronizarDominios(A.db, { env: {}, log: {} })).gravado, false, "sem diretorio, nao grava");
  // Fila do app (Jobs da trilha A): handler, cron e o sync do boot do worker.
  const chamadas = [];
  /** @type {any} */
  let handler;
  const jobs = {
    handle: (f, h) => chamadas.push(["handle", f, typeof h]) && (handler = h),
    schedule: async (f, cron, _dados, opts) => chamadas.push(["schedule", f, cron, opts]),
    enqueue: async (f, dados, opts) => chamadas.push(["enqueue", f, dados.motivo, opts.singletonKey]),
  };
  await registerDomainJobs(/** @type {any} */ (jobs), { db: A.db, log: {} });
  assert.deepEqual(chamadas, [
    ["handle", "domains.sync", "function"],
    // O cron tem chave propria: um disparo esperando na fila `stately` nao engole a reverificacao.
    ["schedule", "domains.sync", "*/10 * * * *", { singletonKey: "domains.sync:cron" }],
    ["enqueue", "domains.sync", "boot", "domains.sync"],
  ]);
  // Integracao com a revisao M8: so o job do cron (sem motivo) reverifica os ativos.
  assert.equal((await handler({ motivo: "verify" })).reverificacao, undefined, "disparo por mudanca nao reverifica");
  await A.db.run("DELETE FROM clinic_domains WHERE domain = 'job.com.br'");
  // Sem ativo, a reverificacao nao consulta DNS de verdade.
  assert.equal(Number((await A.db.one("SELECT COUNT(*) AS n FROM clinic_domains WHERE status = 'active'")).n), 0);
  assert.deepEqual((await handler({}))?.reverificacao, { ok: 0, falhas: 0, suspensos: 0 }, "cron reverifica");
});

test("sync serializado (revisao M8, menor 4): espera a trava domains-sync e le o banco depois dela", async () => {
  // [integração] O app do teste consome a fila (papel all) com PULSO_TRAEFIK_DYNAMIC_DIR: um sync que
  // os testes anteriores dispararam e ainda esta na fila gravaria o arquivo no meio deste teste.
  await A.jobs.drain({ queues: ["domains.sync"] });
  const arquivo = path.join(dirTraefik, ARQUIVO_TRAEFIK);
  await sincronizarDominios(A.db, { log: {} });
  let soltar;
  const segurando = new Promise((r) => (soltar = r));
  let travou;
  const travado = new Promise((r) => (travou = r));
  const outro = A.db.tx(async (tx) => {
    await lockResource(tx, "domains-sync", ARQUIVO_TRAEFIK);
    travou();
    await segurando;
  });
  await travado;
  const sync = sincronizarDominios(A.db, { log: {} });
  await new Promise((r) => setTimeout(r, 200));
  // Enquanto a trava esta com o outro, nada foi gravado; o dominio entra no banco nesse meio tempo.
  const agora = new Date().toISOString();
  await A.db.run("INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, verified_at, created_at, updated_at) VALUES ('serial.com.br', 'cli_tr', 'active', 't', ?, ?, ?)", [agora, agora, agora]);
  assert.ok(!fs.readFileSync(arquivo, "utf8").includes("serial.com.br"));
  soltar();
  await outro;
  assert.equal((await sync).dominios, 1);
  assert.ok(fs.readFileSync(arquivo, "utf8").includes('rule: "Host(`serial.com.br`)"'), "leu o banco depois da trava");
  await A.db.run("DELETE FROM clinic_domains WHERE domain = 'serial.com.br'");
});

test("remover a clinica dispara o sync: os routers dos dominios dela saem (revisao M8, menor 4)", async () => {
  const arquivo = path.join(dirTraefik, ARQUIVO_TRAEFIK);
  const conta = (await A.db.one("SELECT account_id FROM clinics WHERE id = 'cli_tr'")).account_id;
  const u = (await A.db.one("SELECT user_id FROM clinic_members WHERE clinic_id = 'cli_tr'")).user_id;
  await A.criarClinicaComDono("cli_tr2", u, { accountId: conta });
  const agora = new Date().toISOString();
  await A.db.run("INSERT INTO clinic_domains (domain, clinic_id, status, verification_token, verified_at, created_at, updated_at) VALUES ('removida.com.br', 'cli_tr2', 'active', 't', ?, ?, ?)", [agora, agora, agora]);
  await sincronizarDominios(A.db, { log: {} });
  assert.ok(fs.readFileSync(arquivo, "utf8").includes("removida.com.br"));
  const r = await A.http("DELETE", "/api/admin/agency/clinics/cli_tr2", { cookie: dona });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  for (let i = 0; i < 100 && fs.readFileSync(arquivo, "utf8").includes("removida.com.br"); i++) await new Promise((res) => setTimeout(res, 50));
  assert.ok(!fs.readFileSync(arquivo, "utf8").includes("removida.com.br"));
});
