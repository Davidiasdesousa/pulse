/* Cliente das rotas de conta (M6-T3/T4): cadastro, verificação de e-mail e redefinição de senha. */
import { ApiError, getStoredClinicId, type AuthMeResponse } from "./api";

/** Campos do /api/auth/me ligados ao modo SaaS. */
export interface AuthMetaConta {
  signupOpen?: boolean;
  turnstileSiteKey?: string;
  passwordResetAvailable?: boolean;
}

export type AuthMeConta = AuthMeResponse & AuthMetaConta;

async function chamar<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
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
      String(json.error || "Não foi possível concluir. Tente de novo."),
      res.status,
      String(json.code || "API_ERROR"),
      json,
      typeof json.retryAfterSec === "number" ? json.retryAfterSec : undefined,
    );
  }
  return json as T;
}

export interface SignupInput {
  name: string;
  email: string;
  password: string;
  clinicName: string;
  captchaToken?: string;
}

export const apiConta = {
  meta: () => chamar<AuthMeConta>("/api/auth/me"),
  signup: (input: SignupInput) => chamar<AuthMeResponse>("/api/auth/signup", input),
  verifyEmail: (token: string) => chamar<{ ok: boolean }>("/api/auth/verify-email", { token }),
  resendVerification: () => chamar<{ ok: boolean; alreadyVerified?: boolean }>("/api/auth/verify-email/resend", {}),
  forgot: (email: string) => chamar<{ ok: boolean; message: string }>("/api/auth/forgot", { email }),
  reset: (token: string, password: string) =>
    chamar<AuthMeResponse & { ok: boolean }>("/api/auth/reset", { token, password }),
};

/** Token do link do e-mail: vem no fragmento (#t=...), que não vai para o servidor nem para logs. */
export function tokenDoLink(): string {
  if (typeof window === "undefined") return "";
  const h = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  return h.get("t") || "";
}

/* ===== Minha conta (M6-T10) ===== */

export interface MinhaConta {
  account: {
    id: string;
    name: string;
    status: "trial" | "active" | "overdue" | "read_only" | "suspended" | "cancelled";
    planId: string | null;
    trialEndsAt: string | null;
    graceUntil: string | null;
    createdAt: string;
    /** M10-T4: conta cancelada lê e exporta até esta data; depois os dados são apagados. */
    purgeAt?: string | null;
  };
  owner: { name: string; email: string; emailVerified: boolean };
  clinics: Array<{ id: string; slug: string; name: string; city: string; state: string; isDemo: boolean; createdAt: string; members: number }>;
  supportAccess: Array<{ id: string; clinicId: string; clinicName: string; reason: string; startedAt: string; endedAt: string | null; active: boolean; by: string }>;
  subscription: { available: boolean; status: string; planId: string | null; trialEndsAt: string | null };
}

export async function carregarMinhaConta(): Promise<MinhaConta> {
  const clinicId = getStoredClinicId();
  const res = await fetch("/api/admin/conta", {
    headers: { Accept: "application/json", ...(clinicId ? { "X-Clinic-Id": clinicId } : {}) },
    credentials: "same-origin",
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiError(String(json.error || "Não foi possível abrir a conta."), res.status, String(json.code || "API_ERROR"), json);
  return json as unknown as MinhaConta;
}
