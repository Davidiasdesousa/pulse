#!/usr/bin/env node
// Prova de API sem estado (M3-T9, spec D8). Sobe, no mesmo Postgres e sem docker, duas instâncias
// da API (PULSO_ROLE=api) e um worker em portas efêmeras e confere:
//   - login numa instância vale na outra (sessão no banco);
//   - 50 requisições alternando as instâncias, 0 erros;
//   - job enfileirado pela API A é processado pelo worker e acompanhado pela API B;
//   - reserva concorrente do mesmo horário, uma em cada instância: 1 aceita, 1 recusada (409).
//
// Uso:
//   DATABASE_URL=postgres://... node scripts/stateless-smoke.mjs        (banco já existente)
//   PULSO_TEST_DATABASE_URL=postgres://.../postgres node scripts/stateless-smoke.mjs
//     (cria um banco descartável e apaga no fim)
// Login: demo-login (fora de produção) ou PULSO_SMOKE_EMAIL + PULSO_SMOKE_PASSWORD.
// Sai 1 se houver erro ou se a reserva concorrente não terminar com exatamente 1 aceita.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @param {{ databaseUrl: string, log?: any, email?: string, password?: string }} opts
 */
export async function runStatelessSmoke({ databaseUrl, log = console, email = process.env.PULSO_SMOKE_EMAIL, password = process.env.PULSO_SMOKE_PASSWORD }) {
  const { createApp } = await import("../server/index.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-stateless-"));
  process.env.PULSO_SECRET_KEY_FILE ??= path.join(tmp, ".secret.key");
  const comum = {
    databaseUrl, silent: true, whatsappDir: tmp,
    examesDir: path.join(tmp, "exames"), midiaDir: path.join(tmp, "midia"),
    // Pasta DATASUS vazia: o job sus.sync falha rápido e sem rede ("nenhum pacote local").
    datasusDir: path.join(tmp, "datasus"), susDbPath: path.join(tmp, "sus", "sus.sqlite"),
  };
  fs.mkdirSync(comum.datasusDir, { recursive: true });
  const fechar = [];
  const resultado = { requisicoes: 0, erros: /** @type {string[]} */ ([]), reservas: 0, conflitos: 0, reservasNoBanco: 0, job: /** @type {any} */ (null) };
  try {
    // Em sequência: o primeiro boot migra e semeia; os outros encontram tudo pronto.
    const worker = await createApp({ ...comum, role: "worker", jobsOptions: { pollingIntervalSeconds: 0.5 } });
    fechar.push(() => worker.db.close());
    const bases = [];
    for (let i = 0; i < 2; i += 1) {
      const api = await createApp({ ...comum, role: "api", autoSeed: false });
      fechar.push(() => api.db.close());
      const server = api.app.listen(0, "127.0.0.1");
      await new Promise((r) => server.once("listening", r));
      fechar.unshift(() => new Promise((r) => server.close(() => r(undefined))));
      bases.push(`http://127.0.0.1:${/** @type {any} */ (server.address()).port}`);
    }
    const [A, B] = bases;
    const json = { "Content-Type": "application/json" };

    // Login na A.
    const login = email
      ? await fetch(`${A}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email, password }) })
      : await fetch(`${A}/api/auth/demo-login`, { method: "POST", headers: json, body: "{}" });
    if (login.status !== 200) throw new Error(`login falhou na instância A: HTTP ${login.status}`);
    const cookie = String(login.headers.get("set-cookie") || "").split(";")[0];
    const H = { ...json, Cookie: cookie };

    // Prontidão nas duas.
    for (const b of bases) {
      const r = await fetch(`${b}/api/ready`);
      if (r.status !== 200) resultado.erros.push(`/api/ready em ${b}: HTTP ${r.status} ${await r.text()}`);
    }

    // 50 requisições alternando as instâncias com a mesma sessão.
    const rotas = ["/api/auth/me", "/api/admin/overview", "/api/admin/whatsapp/conversations", "/api/admin/sus/status", "/api/public/clinic/default"];
    for (let i = 0; i < 50; i += 1) {
      const b = bases[i % 2];
      const rota = rotas[i % rotas.length];
      const r = await fetch(`${b}${rota}`, { headers: H });
      resultado.requisicoes += 1;
      const corpo = await r.text();
      if (r.status !== 200) resultado.erros.push(`${rota} em ${b === A ? "A" : "B"}: HTTP ${r.status}`);
      else if (rota === "/api/auth/me" && !JSON.parse(corpo).authenticated) resultado.erros.push(`/api/auth/me em ${b === A ? "A" : "B"}: sessão não reconhecida`);
    }

    // Job: a API A enfileira, o worker processa, a API B acompanha.
    const pedido = await fetch(`${A}/api/admin/sus/sync`, { method: "POST", headers: H, body: JSON.stringify({ source: "local" }) });
    if (pedido.status !== 202) resultado.erros.push(`POST /api/admin/sus/sync: HTTP ${pedido.status}`);
    else {
      const { jobId } = await pedido.json();
      const limite = Date.now() + 20_000;
      for (;;) {
        const j = await (await fetch(`${B}/api/admin/sus/sync/${jobId}`, { headers: H })).json();
        if (j.status === "done" || j.status === "failed") {
          resultado.job = j;
          break;
        }
        if (Date.now() > limite) {
          resultado.erros.push(`job ${jobId} não terminou no worker em 20 s (${j.status})`);
          break;
        }
        await new Promise((ok) => setTimeout(ok, 200));
      }
    }

    // Reserva concorrente: o mesmo horário pedido nas duas instâncias ao mesmo tempo.
    const info = await (await fetch(`${A}/api/public/clinic/default`)).json();
    const service = info.services?.[0];
    const prof = info.professionals?.[0];
    const slots = (await (await fetch(`${B}/api/public/clinic/default/slots?days=7&serviceId=${service.id}&professionalId=${prof.id}`)).json()).slots || [];
    const alvo = slots[slots.length - 1];
    if (!alvo) throw new Error("nenhum horário livre para a reserva concorrente");
    const sufixo = String(Date.now()).slice(-6);
    const reservar = (b, i) =>
      fetch(`${b}/api/public/clinic/default/book`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({
          serviceId: service.id, professionalId: prof.id, startsAt: alvo.startsAt, pagarNaClinica: true,
          patient: { name: `Smoke ${i}`, phone: `1197${sufixo}${i}` },
        }),
      });
    const status = (await Promise.all([reservar(A, 1), reservar(B, 2)])).map((r) => r.status);
    resultado.reservas = status.filter((s) => s >= 200 && s < 300).length;
    resultado.conflitos = status.filter((s) => s === 409).length;
    for (const s of status) if (!(s >= 200 && s < 300) && s !== 409) resultado.erros.push(`reserva: HTTP ${s}`);
    resultado.reservasNoBanco = Number(
      (await worker.db.one(
        "SELECT COUNT(*) AS n FROM appointments WHERE professional_id = ? AND starts_at = ? AND status NOT IN ('cancelled', 'no_show')",
        [prof.id, alvo.startsAt],
      )).n,
    );
    log.log?.(`[stateless] ${resultado.requisicoes} requisições, ${resultado.erros.length} erro(s); job ${resultado.job?.status ?? "-"}; reservas ${resultado.reservas} aceita(s), ${resultado.conflitos} recusada(s), ${resultado.reservasNoBanco} no banco`);
    return resultado;
  } finally {
    for (const f of fechar) await f().catch(() => {});
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  let databaseUrl = process.env.DATABASE_URL;
  let banco = null;
  if (!databaseUrl && process.env.PULSO_TEST_DATABASE_URL) {
    const { criarBancoDeTeste } = await import("../test/helpers/pg.mjs");
    banco = await criarBancoDeTeste();
    databaseUrl = banco.url;
  }
  if (!databaseUrl) {
    console.error("Defina DATABASE_URL (ou PULSO_TEST_DATABASE_URL para um banco descartável).");
    process.exit(1);
  }
  let r;
  try {
    r = await runStatelessSmoke({ databaseUrl });
  } finally {
    if (banco) await banco.apagar().catch(() => {});
  }
  for (const e of r.erros) console.error(`  erro: ${e}`);
  const ok = r.erros.length === 0 && r.reservas === 1 && r.reservasNoBanco === 1;
  console.log(ok ? "OK: API sem estado" : "FALHOU");
  process.exit(ok ? 0 : 1);
}
