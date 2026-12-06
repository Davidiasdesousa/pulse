import React from "react";
import type { ContaRota } from "../lib/conta-rotas";
import { Cadastro } from "./Cadastro";
import { EsqueciSenha } from "./EsqueciSenha";
import { RedefinirSenha } from "./RedefinirSenha";
import { VerificarEmail } from "./VerificarEmail";

interface Props {
  rota: ContaRota;
  theme: "light" | "dark";
  onToggleTheme: () => void;
}

/** Telas de conta fora do painel (M6-T3/T4), carregadas sob demanda pelo App. */
export const ContaPaginas: React.FC<Props> = ({ rota, theme, onToggleTheme }) => {
  if (rota === "cadastro") return <Cadastro theme={theme} onToggleTheme={onToggleTheme} />;
  if (rota === "verificar-email") return <VerificarEmail theme={theme} onToggleTheme={onToggleTheme} />;
  if (rota === "esqueci-senha") return <EsqueciSenha theme={theme} onToggleTheme={onToggleTheme} />;
  return <RedefinirSenha theme={theme} onToggleTheme={onToggleTheme} />;
};
