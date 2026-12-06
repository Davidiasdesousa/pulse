/**
 * Medicao de desempenho local (M2-T8): cria um banco `pulso_perf_<rand>` no Postgres de
 * PULSO_TEST_DATABASE_URL (ou DATABASE_URL, apontando para um banco de manutencao como /postgres),
 * roda o popular-3-meses (que migra e semeia), sobe o app numa porta efemera, loga como demo e
 * mede as rotas principais (N chamadas cada, concorrencia 1 e 10). Imprime uma tabela Markdown
 * e apaga o banco.
 *   PULSO_TEST_DATABASE_URL=postgres://pulso:pulso@127.0.0.1:5434/postgres npm run perf:smoke
 * Opcoes: --n=200 (chamadas por rota), --conc=10 (concorrencia da 2a rodada).
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const RAIZ = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (nome, padrao) => {
  const a = process.argv.find((x) => x.startsWith(`--${nome}=`));
  return a ? Number(a.split("=")[1]) : padrao;
};
const N = arg("n", 200);
const CONC = arg("conc", 10);
// A medicao dispara centenas de pedidos do mesmo IP nas rotas publicas: sem o teto por IP.
process.env.PULSO_PUBLICO_CATALOGO_POR_MIN ||= "1000000";
const BASE_URL = process.env.PULSO_TEST_DATABASE_URL || process.env.DATABASE_URL || "";
if (!BASE_URL) {
  console.error("Defina PULSO_TEST_DATABASE_URL (ex.: postgres://pulso:pulso@127.0.0.1:5434/postgres).");
  process.exit(1);
}
const urlDoBanco = (nome) => {
  const u = new URL(BASE_URL);
  u.pathname = `/${nome}`;
  return u.toString();
};
async function admin(sql) {
  const c = new pg.Client({ connectionString: BASE_URL });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

const nome = `pulso_perf_${crypto.randomBytes(4).toString("hex")}`;
const url = urlDoBanco(nome);
let apagado = false;
async function apagar() {
  if (apagado) return;
  apagado = true;
  await admin(`DROP DATABASE IF EXISTS ${nome} WITH (FORCE)`).catch((e) => console.error("falha ao apagar o banco:", e.message));
}
process.on("SIGINT", () => apagar().finally(() => process.exit(130)));

const pct = (ordenado, p) => ordenado[Math.min(ordenado.length - 1, Math.ceil((p / 100) * ordenado.length) - 1)];
const fmt = (n) => n.toFixed(1);

let db;
let server;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-perf-"));
try {
  await admin(`CREATE DATABASE ${nome}`);
  console.error(`banco de perf: ${nome}`);

  const t0 = Date.now();
  const pop = spawnSync(process.execPath, [path.join(RAIZ, "scripts", "popular-3-meses.mjs")], {
    env: { ...process.env, DATABASE_URL: url },
    encoding: "utf8",
  });
  if (pop.status !== 0) throw new Error(`popular-3-meses falhou (${pop.status}):\n${pop.stdout}\n${pop.stderr}`);
  console.error(`popular-3-meses: ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  const { createApp } = await import("../server/index.mjs");
  let app;
  ({ app, db } = await createApp({
    databaseUrl: url,
    silent: true,
    whatsappDir: tmp,
    examesDir: path.join(tmp, "exames"),
    midiaDir: path.join(tmp, "midia"),
  }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const BASE = `http://127.0.0.1:${server.address().port}`;

  const json = async (rota, opts = {}) => {
    const res = await fetch(BASE + rota, opts);
    const text = await res.text();
    let corpo = null;
    try { corpo = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, headers: res.headers, json: corpo };
  };

  const login = await json("/api/auth/demo-login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  if (login.status !== 200) throw new Error(`demo-login ${login.status}`);
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  const H = { Cookie: cookie };
  const me = await json("/api/auth/me", { headers: H });
  const clinic = me.json.clinics[0];
  H["x-clinic-id"] = clinic.id;

  const chave = await json("/api/admin/api-keys", {
    method: "POST",
    headers: { ...H, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "perf", scopes: ["read"] }),
  });
  const HV1 = { Authorization: `Bearer ${chave.json.apiKey}` };

  // Dados do banco populado para montar as rotas
  const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  const soma = (ymd, n) => new Date(new Date(`${ymd}T12:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);
  const conversa = await db.one(
    "SELECT c.id FROM wa_contacts c WHERE c.clinic_id = ? ORDER BY (SELECT COUNT(*) FROM wa_messages m WHERE m.contact_id = c.id) DESC LIMIT 1",
    [clinic.id],
  );
  const slug = (await db.one("SELECT slug FROM clinics WHERE id = ?", [clinic.id])).slug;
  const contagens = {};
  for (const t of ["patients", "appointments", "wa_contacts", "wa_messages", "proposals", "contracts"]) {
    contagens[t] = Number((await db.one(`SELECT COUNT(*) AS n FROM ${t} WHERE clinic_id = ?`, [clinic.id]).catch(() => null))?.n ?? NaN);
  }
  contagens.wa_messages = Number((await db.one("SELECT COUNT(*) AS n FROM wa_messages").catch(() => null))?.n ?? NaN);

  const rotas = [
    ["Pacientes: lista", "GET /api/admin/patients", H],
    ["Pacientes: busca", "GET /api/admin/patients?search=ana", H],
    ["Agenda: dia", `GET /api/admin/appointments?date=${hoje}`, H],
    ["Agenda: semana", `GET /api/admin/appointments?from=${hoje}&to=${soma(hoje, 6)}`, H],
    ["CRM/funil (overview)", "GET /api/admin/overview", H],
    ["Fila do dia", "GET /api/admin/fila", H],
    ["Financeiro: resumo", "GET /api/admin/finance/summary", H],
    ["Financeiro: caixa (painel)", "GET /api/admin/finance/painel", H],
    ["Relatorio de gestao (mes)", "GET /api/admin/reports/month", H],
    ["Contratos", "GET /api/admin/contracts", H],
    ["WhatsApp: conversas", "GET /api/admin/whatsapp/conversations", H],
    ["WhatsApp: mensagens de uma conversa", conversa ? `GET /api/admin/whatsapp/conversations/${conversa.id}/messages` : null, H],
    ["Site publico da clinica", `GET /api/public/clinic/${slug}`, {}],
    ["Horarios livres publicos", `GET /api/public/clinic/${slug}/slots?date=${soma(hoje, 1)}&days=7`, {}],
    ["Propostas", "GET /api/admin/proposals", H],
    ["API v1: pacientes", "GET /api/v1/patients", HV1],
  ];

  async function rodada(rota, headers, total, conc) {
    const lat = [];
    let proximo = 0;
    let erros = 0;
    const trabalhador = async () => {
      while (proximo < total) {
        proximo += 1;
        const t = process.hrtime.bigint();
        let status = 0;
        try {
          const r = await fetch(BASE + rota, { headers });
          await r.arrayBuffer();
          status = r.status;
        } catch { status = 0; }
        lat.push(Number(process.hrtime.bigint() - t) / 1e6);
        if (status !== 200) erros += 1;
      }
    };
    await Promise.all(Array.from({ length: conc }, trabalhador));
    lat.sort((a, b) => a - b);
    return { p50: pct(lat, 50), p95: pct(lat, 95), max: lat[lat.length - 1], erros };
  }

  const linhas = [];
  for (const [rotulo, spec, headers] of rotas) {
    if (!spec) { linhas.push({ rotulo, rota: "(sem dados)", pulada: true }); continue; }
    const rota = spec.replace(/^GET /, "");
    for (let i = 0; i < 5; i += 1) await (await fetch(BASE + rota, { headers })).arrayBuffer(); // aquecimento
    const c1 = await rodada(rota, headers, N, 1);
    const c10 = await rodada(rota, headers, N, CONC);
    linhas.push({ rotulo, rota, c1, c10 });
    console.error(`  ${rotulo}: c1 p95 ${fmt(c1.p95)} ms | c${CONC} p95 ${fmt(c10.p95)} ms${c1.erros + c10.erros ? ` | ${c1.erros + c10.erros} respostas != 200` : ""}`);
  }

  console.log(`Banco: ${JSON.stringify(contagens)}`);
  console.log(`\n| Rota | Caminho | c1 p50 | c1 p95 | c1 max | c${CONC} p50 | c${CONC} p95 | c${CONC} max | != 200 |`);
  console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const l of linhas) {
    if (l.pulada) { console.log(`| ${l.rotulo} | ${l.rota} | - | - | - | - | - | - | - |`); continue; }
    const { c1, c10 } = l;
    console.log(`| ${l.rotulo} | \`${l.rota.split("?")[0]}\` | ${fmt(c1.p50)} | ${fmt(c1.p95)} | ${fmt(c1.max)} | ${fmt(c10.p50)} | ${fmt(c10.p95)} | ${fmt(c10.max)} | ${c1.erros + c10.erros} |`);
  }
  console.log("\n(tempos em ms)");
} finally {
  try { server?.close(); } catch {}
  try { await db?.close(); } catch {}
  await apagar();
  fs.rmSync(tmp, { recursive: true, force: true });
}
