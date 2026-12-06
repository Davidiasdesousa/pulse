/* Cliente do superadmin (/api/platform, M6-T6..T9). Sessão do painel normal + código TOTP. */
import type { Exportacao } from "./api-exportacao";
import { ApiError, type AuthUser } from "./api";

async function chamar<T>(path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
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
    throw new ApiError(
      String(json.error || `Falha na requisição (HTTP ${res.status}).`),
      res.status,
      String(json.code || `HTTP_${res.status}`),
      json,
      typeof json.retryAfterSec === "number" ? json.retryAfterSec : undefined,
    );
  }
  return json as T;
}

function qs(params: Record<string, string | number | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
}

/** Impersonação de suporte ativa (vem no /api/auth/me da sessão de suporte, M6-T9). */
export interface Impersonacao {
  id: string;
  clinicId: string;
  clinicName: string;
  expiresAt: string;
}

export type AccountStatus = "trial" | "active" | "overdue" | "read_only" | "suspended" | "cancelled";

export const STATUS_LABEL: Record<AccountStatus, string> = {
  trial: "Em teste",
  active: "Ativa",
  overdue: "Pagamento atrasado",
  read_only: "Somente leitura",
  suspended: "Suspensa",
  cancelled: "Cancelada",
};

export const STATUS_TOM: Record<AccountStatus, "ok" | "warn" | "err" | "info" | "neutral"> = {
  trial: "info",
  active: "ok",
  overdue: "warn",
  read_only: "warn",
  suspended: "err",
  cancelled: "neutral",
};

export interface PlatformStatus {
  user: AuthUser;
  role: "owner" | "support";
  totpEnabled: boolean;
  mfaValid: boolean;
  mfaExpiresAt: string | null;
}

export interface TotpSetup {
  secret: string;
  uri: string;
  qrDataUrl: string;
}

export interface AccountSummary {
  id: string;
  name: string;
  status: AccountStatus;
  planId: string | null;
  trialEndsAt: string | null;
  graceUntil: string | null;
  createdAt: string;
  updatedAt: string;
  owner: { id: string; name: string; email: string; emailVerified: boolean } | null;
  clinics: number;
}

export interface Overview {
  accounts: { total: number; byStatus: Record<AccountStatus, number>; newLast30Days: number };
  clinics: number;
  users: number;
  trialsEndingSoon: AccountSummary[];
  mrr: { cents: number | null; accounts?: number; reason?: string };
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AuditEvent {
  id: string;
  action: string;
  targetType: string;
  targetId: string;
  reason: string;
  meta: Record<string, unknown>;
  ip: string;
  createdAt: string;
  admin: { id: string; name: string; email: string } | null;
}

export interface SupportAccess {
  id: string;
  clinicId: string;
  reason: string;
  startedAt: string;
  expiresAt: string;
  endedAt: string | null;
  active: boolean;
  admin: { id: string; name: string; email: string };
}

export interface AccountDetail {
  account: AccountSummary;
  subscription: { planId: string | null; status: AccountStatus; trialEndsAt: string | null; graceUntil: string | null; asaasCustomerId: string | null };
  overrides: { features: Record<string, boolean>; limits: Record<string, number> };
  clinics: Array<{
    id: string;
    slug: string;
    name: string;
    city: string;
    state: string;
    isDemo: boolean;
    createdAt: string;
    usage: { patients: number; professionals: number; members: number; appointments30d: number };
  }>;
  events: AuditEvent[];
  supportAccess: SupportAccess[];
  /** M10-T3/T4: exportações da conta (sem link) e o andamento da exclusão. */
  exports?: Exportacao[];
  purge?: { startedAt: string | null; purgedAt: string | null; cancelledAt: string | null };
}

export interface SystemInfo {
  /** Revisao M11 (filas, menor 6): batimento do worker (stale sem batimento ha mais de 2 min). */
  worker?: {
    status: "ok" | "stale";
    lastSeenAt: string | null;
    instances: Array<{ id: string; host: string; pid: number; role: string; startedAt: string; lastSeenAt: string; status: "ok" | "stale" }>;
    reason?: string;
  };
  queues: {
    queues: Array<{ name: string; pending: number; active: number; failed: number; dead: number | null }> | null;
    reason?: string;
  };
  evolution: {
    instances: Array<{ clinicId: string; status: string; stored: string | null; since: string | null; error: string | null; live: boolean }> | null;
    reason?: string;
    configured?: boolean;
  };
  email: {
    pending: number;
    sent: number;
    failed: number;
    recentFailures: Array<{ id: string; template: string; error: string; attempts: number; createdAt: string }>;
  };
  activeSupportSessions: SupportAccess[];
  time: string;
}

export const LIMITES = ["clinics", "professionals", "members", "whatsapp_numbers", "storage_mb"] as const;
export const LIMITE_LABEL: Record<(typeof LIMITES)[number], string> = {
  clinics: "Clínicas",
  professionals: "Profissionais",
  members: "Pessoas na equipe",
  whatsapp_numbers: "Números de WhatsApp",
  storage_mb: "Armazenamento (MB)",
};

/** Recursos (spec §5): os módulos do produto. */
export const FEATURES = [
  "site",
  "agenda",
  "recepcao",
  "prontuario",
  "whatsapp",
  "ia",
  "crm",
  "financeiro",
  "relatorios",
  "contratos",
  "sus",
  "agencia",
  "api",
] as const;
export type Feature = (typeof FEATURES)[number];
export const FEATURE_LABEL: Record<Feature, string> = {
  site: "Site da clínica",
  agenda: "Agenda",
  recepcao: "Recepção e fila",
  prontuario: "Prontuário",
  whatsapp: "WhatsApp",
  ia: "Assistente de IA",
  crm: "CRM e recuperação",
  financeiro: "Financeiro",
  relatorios: "Relatórios",
  contratos: "Contratos",
  sus: "SUS",
  agencia: "Modo Agência",
  api: "API e webhooks",
};

export type Limite = (typeof LIMITES)[number];

export interface Plano {
  id: string;
  code: string;
  name: string;
  description: string;
  priceCents: number;
  billingInterval: "month" | "year";
  features: Feature[];
  limits: Partial<Record<Limite, number>>;
  active: boolean;
  public: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  accounts?: number;
  activeSubscriptions?: number;
}

export interface PlanoEntrada {
  code?: string;
  name?: string;
  description?: string;
  priceCents?: number;
  billingInterval?: "month" | "year";
  features?: Feature[];
  limits?: Partial<Record<Limite, number | null>>;
  active?: boolean;
  public?: boolean;
  sortOrder?: number;
}

/** R$ 1.234,56 a partir de centavos. */
export function reais(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

type AcaoConta = "suspend" | "reactivate" | "extend-trial" | "change-plan";

export const apiPlatform = {
  status: () => chamar<PlatformStatus>("/api/platform/auth/status"),
  /** Exige o código de ativação da CLI. Devolve o segredo pendente; `novo` gera outro. */
  totpSetup: (activationCode: string, novo = false) =>
    chamar<TotpSetup>("/api/platform/auth/totp/setup", { method: "POST", body: { activationCode, novo } }),
  totpConfirm: (code: string) => chamar<{ ok: boolean; mfaExpiresAt: string }>("/api/platform/auth/totp/confirm", { method: "POST", body: { code } }),
  mfa: (code: string) => chamar<{ ok: boolean; mfaExpiresAt: string }>("/api/platform/auth/mfa", { method: "POST", body: { code } }),
  overview: () => chamar<Overview>("/api/platform/overview"),
  accounts: (p: { q?: string; status?: string; page?: number }) => chamar<Paged<AccountSummary>>(`/api/platform/accounts${qs(p)}`),
  account: (id: string) => chamar<AccountDetail>(`/api/platform/accounts/${encodeURIComponent(id)}`),
  acao: (id: string, acao: AcaoConta, body: { reason: string; days?: number; planId?: string | null }) =>
    chamar<{ ok: boolean; account: AccountSummary }>(`/api/platform/accounts/${encodeURIComponent(id)}/${acao}`, { method: "POST", body }),
  overrides: (id: string, body: { reason: string; features: Record<string, boolean>; limits: Record<string, number | null> }) =>
    chamar<{ ok: boolean; account: AccountSummary }>(`/api/platform/accounts/${encodeURIComponent(id)}/overrides`, { method: "PUT", body }),
  plans: () => chamar<{ items: Plano[] }>("/api/platform/plans"),
  createPlan: (body: PlanoEntrada & { code: string; name: string; reason: string }) =>
    chamar<{ ok: boolean; plan: Plano }>("/api/platform/plans", { method: "POST", body }),
  updatePlan: (id: string, body: PlanoEntrada & { reason: string }) =>
    chamar<{ ok: boolean; plan: Plano }>(`/api/platform/plans/${encodeURIComponent(id)}`, { method: "PUT", body }),
  deletePlan: (id: string, reason: string) =>
    chamar<{ ok: boolean }>(`/api/platform/plans/${encodeURIComponent(id)}`, { method: "DELETE", body: { reason } }),
  audit: (p: { page?: number; action?: string; targetId?: string }) => chamar<Paged<AuditEvent>>(`/api/platform/audit${qs(p)}`),
  system: () => chamar<SystemInfo>("/api/platform/system"),
  impersonate: (clinicId: string, reason: string) =>
    chamar<{ ok: boolean; impersonation: { id: string; clinicId: string; clinicName: string; expiresAt: string }; redirect: string }>(
      "/api/platform/impersonate",
      { method: "POST", body: { clinicId, reason } },
    ),
  endImpersonation: () => chamar<{ ok: boolean; ended: string | null }>("/api/platform/impersonate/end", { method: "POST", body: {} }),
};

/** Data e hora curtas em pt-BR. */
export function quando(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function dia(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("pt-BR");
}

/** Nome legível das ações da trilha de auditoria. */
export const ACAO_LABEL: Record<string, string> = {
  "account.suspend": "Conta suspensa",
  "account.reactivate": "Conta reativada",
  "account.extend_trial": "Teste estendido",
  "account.change_plan": "Plano trocado",
  "account.overrides": "Recursos e limites",
  "plan.create": "Plano criado",
  "plan.update": "Plano alterado",
  "plan.delete": "Plano apagado",
  "view.plans": "Viu os planos",
  "impersonate.start": "Acesso de suporte aberto",
  "impersonate.end": "Acesso de suporte encerrado",
  "mfa.setup": "Autenticador gerado",
  "mfa.activation_failed": "Código de ativação recusado",
  "admin.activation_code": "Código de ativação gerado (CLI)",
  "mfa.enroll": "Autenticador ativado",
  "mfa.enroll_failed": "Código errado no cadastro",
  "mfa.ok": "Entrou com o código",
  "mfa.failed": "Código errado",
  "admin.create": "Superadmin criado (CLI)",
  "admin.role": "Papel trocado (CLI)",
  "admin.reset_totp": "Autenticador reiniciado (CLI)",
  "admin.remove": "Superadmin removido (CLI)",
  "view.overview": "Viu a visão geral",
  "view.accounts": "Listou contas",
  "view.account": "Abriu uma conta",
  "view.audit": "Viu a auditoria",
  "view.system": "Viu o sistema",
  "view.billing": "Viu a cobrança",
  "account.billing_status": "Status da cobrança forçado",
};
