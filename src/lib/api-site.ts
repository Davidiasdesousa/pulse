/* Site da plataforma na raiz (M8-T6): GET /api/public/site devolve a vitrine com os planos
   publicos e ativos, o cadastro e o login no app. */
export interface PlanoVitrine {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  billingInterval: "month" | "year";
  features: string[];
  limits: Record<string, number>;
}

export interface SitePlataformaPayload {
  kind: "platform";
  brand: { name: string; logoUrl: string };
  signupUrl: string;
  loginUrl: string;
  plans: PlanoVitrine[];
}

export async function carregarSitePlataforma(): Promise<SitePlataformaPayload> {
  const res = await fetch("/api/public/site", { headers: { Accept: "application/json" }, credentials: "same-origin" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as SitePlataformaPayload;
  if (json.kind !== "platform") throw new Error("resposta inesperada");
  return json;
}
