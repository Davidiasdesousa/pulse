// Sincronização DATASUS pela fila (M3-T7): o POST /api/admin/sus/sync devolve 202 { jobId } e o
// worker baixa e indexa o pacote; aqui acompanhamos o job até terminar.
import { ApiError, api, getStoredClinicId } from "./api";

export interface SusSyncJob {
  jobId: string;
  status: "queued" | "running" | "done" | "failed";
  createdAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  sync: Record<string, unknown> | null;
  error: string | null;
}

export async function getSusSyncJob(jobId: string): Promise<SusSyncJob> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const clinicId = getStoredClinicId();
  if (clinicId) headers["X-Clinic-Id"] = clinicId;
  const res = await fetch(`/api/admin/sus/sync/${encodeURIComponent(jobId)}`, { headers, credentials: "same-origin" });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const message = (json && typeof json.error === "string" && json.error) || `Falha na requisicao (HTTP ${res.status}).`;
    throw new ApiError(message, res.status, (json && typeof json.code === "string" && json.code) || `HTTP_${res.status}`);
  }
  return json as unknown as SusSyncJob;
}

const espera = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/**
 * Pede a sincronização e espera o worker terminar (consulta a cada 2 s, até 30 min). Devolve o
 * resultado do pacote; falha do job vira erro com a mensagem do worker. Servidor sem fila
 * (resposta antiga, síncrona) devolve o próprio resultado.
 */
export async function sincronizarSus(
  body: { filename?: string; source?: "auto" | "local" | "ftp"; force?: boolean } = { source: "auto" },
  { intervaloMs = 2000, limiteMs = 30 * 60_000 } = {},
): Promise<Record<string, unknown>> {
  const res = await api.sus.sync(body);
  const jobId = typeof res.jobId === "string" ? res.jobId : null;
  if (!jobId) return res;
  const fim = Date.now() + limiteMs;
  while (Date.now() < fim) {
    const job = await getSusSyncJob(jobId);
    if (job.status === "done") return job.sync || {};
    if (job.status === "failed") throw new Error(job.error || "Falha ao sincronizar pacote DATASUS.");
    await espera(intervaloMs);
  }
  throw new Error("A sincronização ainda está rodando. Volte em alguns minutos.");
}
