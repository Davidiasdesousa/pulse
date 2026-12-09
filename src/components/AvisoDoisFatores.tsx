import React from "react";
import { ShieldAlert } from "lucide-react";
import type { AuthUser, ClinicBrief } from "../lib/api";
import { navigate } from "../lib/router";
import "../styles/conta.css";

/**
 * [upstream-seg] Faixa no painel quando a clínica exige a verificação em duas etapas de quem vê
 * prontuário e a pessoa ainda não ligou a dela. O servidor já barra o resto (403
 * TOTP_REQUIRED_BY_POLICY); aqui só se mostra o caminho.
 */
export const AvisoDoisFatores: React.FC<{ clinic?: ClinicBrief | null; user?: AuthUser | null; accesses: string[] }> = ({ clinic, user, accesses }) => {
  if (!clinic?.require2faClinical || !user || user.totpEnabled) return null;
  if (!accesses.some((a) => a === "gestao" || a === "profissional" || a === "enfermagem")) return null;
  return (
    <div className="conta-aviso" role="status">
      <ShieldAlert size={16} strokeWidth={2} aria-hidden="true" />
      <span>Esta clínica exige a verificação em duas etapas para abrir prontuário e pacientes. Ative a sua em Meu perfil.</span>
      <button type="button" className="btn btn-sm" onClick={() => navigate("/admin/perfil")}>
        Ativar agora
      </button>
    </div>
  );
};
