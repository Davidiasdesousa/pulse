#!/usr/bin/env node
// HEALTHCHECK da imagem, ciente do papel (PULSO_ROLE):
//   all/api  GET http://127.0.0.1:$PORT/api/ready (prontidao: Postgres, fila e storage; 503 se um
//            falhar). O /api/health continua leve para quem so quer saber se o processo responde.
//   worker   sem HTTP: o batimento deste container (host) em `worker_heartbeats` no Postgres de
//            DATABASE_URL, com menos de 2 min (revisao M11, filas, menor 6). Worker travado (event
//            loop preso, fila parada) deixa de bater e o container fica unhealthy.
//   migrate  roda e sai; nada a conferir
// Sai 0 se saudável, 1 se não. Tempo máximo 4 s (o Docker espera 5).
const role = String(process.env.PULSO_ROLE || "all").trim().toLowerCase();
const limite = setTimeout(() => {
  console.error("healthcheck: tempo esgotado");
  process.exit(1);
}, 4000);
limite.unref();

async function checar() {
  if (role === "migrate") return;
  if (role === "worker") {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL nao definida");
    const { default: pg } = await import("pg");
    const { urlDoBanco } = await import("../server/data/pg.mjs");
    const c = new pg.Client({ connectionString: urlDoBanco(url), connectionTimeoutMillis: 3000 });
    try {
      await c.connect();
      const { hostname } = await import("node:os");
      const r = await c.query("SELECT MAX(seen_at) AS t FROM worker_heartbeats WHERE host = $1", [hostname()]);
      const t = Date.parse(String(r.rows[0]?.t || ""));
      if (!Number.isFinite(t)) throw new Error("sem batimento deste worker");
      // Mesmo limite do /api/ready (BATIMENTO_VELHO_MS em server/jobs/batimento.mjs).
      if (Date.now() - t > 2 * 60_000) throw new Error(`batimento velho (${new Date(t).toISOString()})`);
    } finally {
      await c.end().catch(() => {});
    }
    return;
  }
  const port = Number(process.env.PORT || 4320);
  const res = await fetch(`http://127.0.0.1:${port}/api/ready`, { signal: AbortSignal.timeout(3500) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

try {
  await checar();
  process.exit(0);
} catch (e) {
  console.error(`healthcheck (${role}): ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
