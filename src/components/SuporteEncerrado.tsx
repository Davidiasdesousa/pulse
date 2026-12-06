/* Tela de quando o acesso de suporte (M6-T9) terminou: volta para a plataforma, sem pedir login da clínica. */
import React from "react";
import { setStoredClinicId } from "../lib/api";
import { ContaMoldura } from "./ContaMoldura";

export const SuporteEncerrado: React.FC<{ theme: "light" | "dark"; onToggleTheme: () => void }> = ({ theme, onToggleTheme }) => (
  <ContaMoldura
    eyebrow="Suporte"
    titulo="O acesso de suporte terminou."
    subtitulo="Cada acesso dura no máximo 30 minutos e fica no histórico do dono da clínica. Para continuar, abra um novo pela plataforma."
    theme={theme}
    onToggleTheme={onToggleTheme}
  >
    <a
      className="btn btn-primary btn-lg"
      href="/superadmin"
      onClick={() => setStoredClinicId(null)}
    >
      Voltar para a plataforma
    </a>
  </ContaMoldura>
);
