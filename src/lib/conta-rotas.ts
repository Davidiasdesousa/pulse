/** Rotas das telas de conta (cadastro, verificação de e-mail e senha). Fora do router principal. */
export type ContaRota = "cadastro" | "verificar-email" | "esqueci-senha" | "redefinir-senha";

const ROTAS: Record<string, ContaRota> = {
  "/cadastro": "cadastro",
  "/criar-conta": "cadastro",
  "/verificar-email": "verificar-email",
  "/esqueci-senha": "esqueci-senha",
  "/redefinir-senha": "redefinir-senha",
};

export function contaRotaDe(pathname: string): ContaRota | null {
  const limpo = (pathname || "/").replace(/\/+$/, "").toLowerCase() || "/";
  return ROTAS[limpo] || null;
}
