/* Cliente do domínio próprio da clínica (M8-T2). Rotas: /api/admin/domains/*. */
import { ApiError, getStoredClinicId } from "./api";

async function chamar<T>(path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}): Promise<T> {
  const clinicId = getStoredClinicId();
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
  if (!res.ok) {
    throw new ApiError(String(json.error || `Falha na requisição (HTTP ${res.status}).`), res.status, String(json.code || `HTTP_${res.status}`), json);
  }
  return json as T;
}

export interface DominioClinica {
  domain: string;
  status: "pending" | "active";
  verifiedAt: string | null;
  lastCheckAt: string | null;
  lastError: "TXT_NOT_FOUND" | "TXT_MISMATCH" | "DNS_ERROR" | "DOMAIN_TAKEN" | "HTTP_NOT_ROUTED" | null;
  /** Ativo e ja com o router no Traefik (so entao vai para os links). */
  routed: boolean;
  createdAt: string;
  dns: { txt: { name: string; value: string }; cname: { name: string; value: string } };
}

export interface ListaDominios {
  enabled: boolean;
  subdomain: string | null;
  max: number;
  domains: DominioClinica[];
}

const enc = encodeURIComponent;

export const apiDominios = {
  listar: () => chamar<ListaDominios>("/api/admin/domains"),
  adicionar: (domain: string) => chamar<{ domain: DominioClinica }>("/api/admin/domains", { method: "POST", body: { domain } }),
  remover: (domain: string) => chamar<{ ok: boolean }>(`/api/admin/domains/${enc(domain)}`, { method: "DELETE" }),
  verificar: (domain: string) =>
    chamar<{ verified: boolean; reason: string | null; domain: DominioClinica }>(`/api/admin/domains/${enc(domain)}/verify`, { method: "POST" }),
};
