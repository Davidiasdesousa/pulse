import React, { useState } from "react";
import { MailCheck } from "lucide-react";
import { ApiError } from "../lib/api";
import { apiConta } from "../lib/api-conta";
import "../styles/conta.css";

/** Faixa no painel enquanto o e-mail da conta não foi confirmado (M6-T4). */
export const AvisoEmailNaoConfirmado: React.FC<{ user: unknown }> = ({ user }) => {
  const [estado, setEstado] = useState<"" | "enviando" | "enviado">("");
  const [erro, setErro] = useState("");
  const u = user as { email?: string; emailVerified?: boolean } | null;
  if (!u || u.emailVerified !== false) return null;

  async function reenviar() {
    setErro("");
    setEstado("enviando");
    try {
      await apiConta.resendVerification();
      setEstado("enviado");
    } catch (e) {
      setEstado("");
      setErro(e instanceof ApiError ? e.message : "Não foi possível reenviar agora.");
    }
  }

  return (
    <div className="conta-aviso" role="status">
      <MailCheck size={16} strokeWidth={2} aria-hidden="true" />
      <span>
        {estado === "enviado"
          ? `Enviamos um novo link para ${u.email}.`
          : erro || `Confirme seu e-mail (${u.email}) pelo link que enviamos. É por ele que chegam os avisos da conta e da cobrança.`}
      </span>
      {estado !== "enviado" && (
        <button type="button" className="btn btn-sm" onClick={reenviar} disabled={estado === "enviando"}>
          {estado === "enviando" ? "Enviando..." : "Reenviar e-mail"}
        </button>
      )}
    </div>
  );
};
