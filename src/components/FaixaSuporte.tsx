/* Faixa "Suporte acessando" (M6-T9): aparece no painel durante a impersonação, com o tempo restante. */
import React, { useCallback, useEffect, useState } from "react";
import { Headset } from "lucide-react";
import { setStoredClinicId } from "../lib/api";
import { apiPlatform, type Impersonacao } from "../lib/api-platform";
import "../styles/superadmin.css";

function restante(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export const FaixaSuporte: React.FC<{ impersonation?: Impersonacao | null }> = ({ impersonation }) => {
  const fim = impersonation ? new Date(impersonation.expiresAt).getTime() : 0;
  const [agora, setAgora] = useState(() => Date.now());
  const [saindo, setSaindo] = useState(false);

  const encerrar = useCallback(async () => {
    setSaindo(true);
    await apiPlatform.endImpersonation().catch(() => null);
    setStoredClinicId(null);
    window.location.assign(impersonation ? `/superadmin/contas?q=${encodeURIComponent(impersonation.clinicId)}` : "/superadmin");
  }, [impersonation]);

  useEffect(() => {
    if (!impersonation) return;
    const t = window.setInterval(() => setAgora(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [impersonation]);

  useEffect(() => {
    if (impersonation && !saindo && agora >= fim) void encerrar();
  }, [impersonation, agora, fim, saindo, encerrar]);

  if (!impersonation) return null;
  return (
    <div className="suporte-faixa" role="status">
      <Headset size={16} strokeWidth={2} aria-hidden="true" />
      <span>
        <strong>Suporte acessando</strong> a {impersonation.clinicName || "clínica"} com acesso de recepção. Prontuário oculto. O acesso termina em{" "}
        <strong className="sa-mono">{restante(fim - agora)}</strong>.
      </span>
      <button type="button" className="btn btn-sm btn-primary" onClick={() => void encerrar()} disabled={saindo}>
        {saindo ? "Encerrando…" : "Encerrar acesso"}
      </button>
    </div>
  );
};
