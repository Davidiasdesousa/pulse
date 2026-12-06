// WhatsApp gerenciado (M5-T2): a Evolution é da plataforma e a clínica só lê o QR. Conectar cria
// a instância e devolve o primeiro QR; a tela consulta GET /api/admin/whatsapp/qr a cada 3 s até
// conectar.
import { ApiError, getStoredClinicId, type WaStatus } from "./api";

export const PROVEDOR_GERENCIADO = "evolution_managed";

export type WaStatusGerenciado = Omit<WaStatus, "provider"> & { provider: string; updatedAt?: string | null };

async function chamar<T>(caminho: string, method: "GET" | "POST", body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const clinicId = getStoredClinicId();
  if (clinicId) headers["X-Clinic-Id"] = clinicId;
  const res = await fetch(caminho, { method, headers, credentials: "same-origin", body: body !== undefined ? JSON.stringify(body) : undefined });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const message = (json && typeof json.error === "string" && json.error) || `Falha na requisicao (HTTP ${res.status}).`;
    throw new ApiError(message, res.status, (json && typeof json.code === "string" && json.code) || `HTTP_${res.status}`);
  }
  return json as unknown as T;
}

export const whatsappGerenciado = {
  conectar: () => chamar<WaStatusGerenciado>("/api/admin/whatsapp/connect", "POST", { provider: PROVEDOR_GERENCIADO }),
  qr: () => chamar<WaStatusGerenciado>("/api/admin/whatsapp/qr", "GET"),
  desconectar: (wipe: boolean) => chamar<WaStatusGerenciado>("/api/admin/whatsapp/disconnect", "POST", { wipe }),
};
