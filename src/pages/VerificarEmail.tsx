import React, { useEffect, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { ApiError } from "../lib/api";
import { apiConta, tokenDoLink } from "../lib/api-conta";
import { ContaMoldura } from "../components/ContaMoldura";

interface Props {
  theme: "light" | "dark";
  onToggleTheme: () => void;
}

/** Abre pelo link do e-mail (/verificar-email#t=...) e confirma o endereço na hora. */
export const VerificarEmail: React.FC<Props> = ({ theme, onToggleTheme }) => {
  const [estado, setEstado] = useState<"conferindo" | "ok" | "erro">("conferindo");
  const [erro, setErro] = useState("");
  const feito = useRef(false);

  useEffect(() => {
    if (feito.current) return;
    feito.current = true;
    const token = tokenDoLink();
    if (!token) {
      setEstado("erro");
      setErro("Link incompleto. Abra o link do e-mail de novo ou peça outro no painel.");
      return;
    }
    // Tira o token da barra de endereço (histórico e capturas de tela).
    window.history.replaceState({}, "", window.location.pathname);
    apiConta
      .verifyEmail(token)
      .then(() => setEstado("ok"))
      .catch((e) => {
        setEstado("erro");
        setErro(e instanceof ApiError ? e.message : "Não foi possível confirmar agora. Tente de novo.");
      });
  }, []);

  return (
    <ContaMoldura
      eyebrow="Confirmação de e-mail"
      titulo={estado === "ok" ? "E-mail confirmado." : estado === "erro" ? "Não deu para confirmar." : "Confirmando seu e-mail..."}
      subtitulo={estado === "ok" ? "Pronto. Os avisos da conta chegam neste endereço." : "Leva só um instante."}
      theme={theme}
      onToggleTheme={onToggleTheme}
    >
      {estado === "ok" && <div className="auth-ok" role="status">Seu e-mail foi confirmado.</div>}
      {estado === "erro" && <div className="auth-error" role="alert">{erro}</div>}
      <a className="btn btn-primary btn-lg" href="/admin">
        <span>Abrir o painel</span>
        <ArrowRight size={18} strokeWidth={2} />
      </a>
    </ContaMoldura>
  );
};
