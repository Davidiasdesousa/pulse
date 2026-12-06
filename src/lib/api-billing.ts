/* Cliente da cobrança (M7-T5..T8): assinatura no painel, status para as faixas e a página
   Cobrança do superadmin. Rotas: /api/admin/billing/* e /api/platform/billing/*. */
import { ApiError, getStoredClinicId } from "./api";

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
  if (!res.ok) {
    throw new ApiError(String(json.error || `Falha na requisição (HTTP ${res.status}).`), res.status, String(json.code || `HTTP_${res.status}`), json);
  }
  return json as T;
}

export type StatusConta = "trial" | "active" | "overdue" | "read_only" | "suspended" | "cancelled";
export type MotivoSoLeitura = "read_only" | "suspended" | "cancelled" | "trial_expired" | "grace_expired" | null;

/** Status da conta da clínica ativa (faixas e botões em somente leitura). */
export interface StatusCobranca {
  billing: boolean;
  status: StatusConta;
  readOnly: boolean;
  readOnlyReason: MotivoSoLeitura;
  trialEndsAt: string | null;
  graceUntil: string | null;
  planId: string | null;
  features: string[] | null;
  isOwner: boolean;
}

export interface PlanoVenda {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  billingInterval: "month" | "year";
  features: string[];
  limits: Record<string, number>;
  purchasable: boolean;
}

export interface AssinaturaResumo {
  id: string;
  planId: string;
  status: "pending" | "active" | "overdue" | "cancelled";
  invoiceUrl: string | null;
  nextDueDate: string | null;
  /** Upgrade esperando o pagamento da fatura com o valor novo (revisão M7b, I4). */
  pendingPlanId?: string | null;
  linked: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Assinatura {
  account: {
    id: string;
    status: StatusConta;
    planId: string | null;
    trialEndsAt: string | null;
    graceUntil: string | null;
    cancelledAt: string | null;
    hasCustomer: boolean;
  };
  plans: PlanoVenda[];
  subscription: AssinaturaResumo | null;
  asaasConfigured: boolean;
}

/* ===== Superadmin: página Cobrança ===== */

export interface EventoCobranca {
  id: string;
  eventId: string;
  type: string;
  accountId: string | null;
  accountName: string | null;
  eventAt: string | null;
  receivedAt: string;
  processedAt: string | null;
  error: string | null;
}

export interface ContaCobranca {
  id: string;
  name: string;
  status: StatusConta;
  planId: string | null;
  trialEndsAt: string | null;
  graceUntil: string | null;
  cancelledAt: string | null;
  subscription: { planId: string; status: string; nextDueDate: string | null; invoiceUrl: string | null; lastError: string | null } | null;
}

export interface PainelCobranca {
  counts: Record<StatusConta, number>;
  attention: ContaCobranca[];
  events: EventoCobranca[];
  asaas: { configured: boolean; environment: string; webhookConfigured: boolean };
}

export const apiBilling = {
  status: () => chamar<StatusCobranca>("/api/admin/billing/status", { clinica: true }),
  assinatura: () => chamar<Assinatura>("/api/admin/billing", { clinica: true }),
  contratar: (planId: string, cpfCnpj?: string) =>
    chamar<{ ok: boolean; mode: "create" | "change"; pending?: boolean; subscription: AssinaturaResumo }>("/api/admin/billing/checkout", {
      method: "POST",
      body: { planId, ...(cpfCnpj ? { cpfCnpj } : {}) },
      clinica: true,
    }),
  painel: () => chamar<PainelCobranca>("/api/platform/billing"),
  forcarStatus: (accountId: string, status: StatusConta, reason: string, graceDays?: number) =>
    chamar<{ ok: boolean; asaasCancel?: "none" | "done" | "failed" | "not_configured"; status?: StatusConta; trialEndsAt?: string }>(`/api/platform/accounts/${encodeURIComponent(accountId)}/billing-status`, {
      method: "POST",
      body: { status, reason, ...(graceDays !== undefined ? { graceDays } : {}) },
    }),
};

export const STATUS_CONTA_LABEL: Record<StatusConta, string> = {
  trial: "Em teste grátis",
  active: "Ativa",
  overdue: "Pagamento atrasado",
  read_only: "Somente leitura",
  suspended: "Suspensa",
  cancelled: "Cancelada",
};

export const MOTIVO_SO_LEITURA: Record<Exclude<MotivoSoLeitura, null>, string> = {
  read_only: "o pagamento não foi identificado dentro da carência",
  suspended: "a conta está suspensa",
  cancelled: "a assinatura foi cancelada",
  trial_expired: "o teste grátis acabou",
  grace_expired: "o prazo para pagar a fatura acabou",
};

/** Dias inteiros até a data (arredonda para cima; negativo se já passou). */
export function diasAte(iso: string | null | undefined, agora = Date.now()): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : Math.ceil((t - agora) / 86_400_000);
}

export function precoPlano(p: Pick<PlanoVenda, "priceCents" | "billingInterval">): string {
  const v = (p.priceCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  return `${v}/${p.billingInterval === "year" ? "ano" : "mês"}`;
}
