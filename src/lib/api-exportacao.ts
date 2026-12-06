/* Cliente da exportação total (M10-T3): "Minha conta" pede e lista os pacotes; o superadmin pede
   com motivo. Rotas: /api/admin/conta/exportacao e /api/platform/accounts/:id/export. */
import { ApiError, getStoredClinicId } from "./api";

export interface Exportacao {
  id: string;
  clinicId: string;
  clinicName: string | null;
  status: "pending" | "ready" | "failed" | "purged" | "expired";
  origin: "owner" | "platform" | "offboarding";
  createdAt: string;
  readyAt: string | null;
  expiresAt: string | null;
  sizeBytes: number | null;
  files: number | null;
  downloads: number;
  error: string | null;
  /** Revisão M10y: `EXPORT_TOO_LARGE` (passou do teto; fale com o suporte) ou `EXPORT_FAILED`. */
  errorCode?: "EXPORT_TOO_LARGE" | "EXPORT_FAILED" | null;
  /** Só para o dono da conta, enquanto o link vale (72 h). */
  link?: string;
}

async function chamar<T>(path: string, { method = "GET", body, clinica = false }: { method?: string; body?: unknown; clinica?: boolean } = {}): Promise<T> {
  const clinicId = clinica ? getStoredClinicId() : null;
  const res = await fetch(path, {
    method,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(clinicId ? { "X-Clinic-Id": clinicId } : {}),
    },
    credentials: "same-origin",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  if (!res.ok) throw new ApiError(String(json.error || `Falha na requisição (HTTP ${res.status}).`), res.status, String(json.code || `HTTP_${res.status}`), json);
  return json as T;
}

export const apiExportacao = {
  listar: () => chamar<{ exports: Exportacao[] }>("/api/admin/conta/exportacao", { clinica: true }),
  pedir: () => chamar<{ ok: true; exports: Exportacao[] }>("/api/admin/conta/exportacao", { method: "POST", clinica: true }),
  pedirPelaPlataforma: (accountId: string, reason: string) =>
    chamar<{ ok: true; exports: Exportacao[] }>(`/api/platform/accounts/${encodeURIComponent(accountId)}/export`, { method: "POST", body: { reason } }),
};

export function tamanho(bytes: number | null): string {
  if (bytes == null) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
}

export const STATUS_EXPORTACAO: Record<Exportacao["status"], string> = {
  pending: "Gerando",
  ready: "Pronta",
  failed: "Falhou",
  purged: "Apagada com a conta",
  expired: "Vencida (arquivo apagado)",
};
