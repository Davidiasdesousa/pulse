// Ponto de entrada único da imagem (spec §4.2). PULSO_ROLE escolhe o papel:
//   all     (padrão) API e worker no mesmo processo (dev, instalação local)
//   api     só HTTP; enfileira os jobs
//   worker  só consome as filas
//   migrate aplica as migrações e sai (pre-deployment command do Coolify)
const ROLES = new Set(["all", "api", "worker", "migrate"]);
const role = String(process.env.PULSO_ROLE || "all").trim().toLowerCase();

if (!process.env.PULSO_ROLE && process.env.NODE_ENV === "production") {
  console.warn("[entry] PULSO_ROLE nao definida em producao: rodando API e worker no mesmo processo (all). Defina api ou worker em cada servico.");
}

if (!ROLES.has(role)) {
  console.error(`PULSO_ROLE invalido: ${role} (use all, api, worker ou migrate)`);
  process.exit(1);
}

if (role === "migrate") {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL nao definida");
    process.exit(1);
  }
  const { createPgDb } = await import("./data/pg.mjs");
  const { migrate } = await import("./migrate.mjs");
  const db = createPgDb(url, { max: 2 });
  try {
    const { applied } = await migrate(db);
    console.log(applied.length ? `aplicadas: ${applied.join(", ")}` : "nada a aplicar");
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
} else if (role === "worker") {
  const { startWorker } = await import("./worker.mjs");
  await startWorker();
} else {
  const { startServer } = await import("./index.mjs");
  await startServer({ role });
}
