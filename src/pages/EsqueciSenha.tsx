import React, { useState } from "react";
import { ArrowRight } from "lucide-react";
import { ApiError } from "../lib/api";
import { apiConta } from "../lib/api-conta";
import { ContaMoldura } from "../components/ContaMoldura";

interface Props {
  theme: "light" | "dark";
  onToggleTheme: () => void;
}

export const EsqueciSenha: React.FC<Props> = ({ theme, onToggleTheme }) => {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [erro, setErro] = useState("");
  const [enviado, setEnviado] = useState("");

  async function enviar(e: React.FormEvent) {
    e.preventDefault();
    setErro("");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setErro("Informe um e-mail válido.");
    setBusy(true);
    try {
      const r = await apiConta.forgot(email.trim());
      setEnviado(r.message);
    } catch (err) {
      setErro(err instanceof ApiError ? err.message : "Não foi possível enviar agora. Tente de novo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ContaMoldura
      eyebrow="Acesso"
      titulo="Esqueci minha senha."
      subtitulo="Mandamos um link para você criar uma senha nova. Ele vale por 1 hora."
      theme={theme}
      onToggleTheme={onToggleTheme}
    >
      {erro && <div className="auth-error" role="alert">{erro}</div>}
      {enviado ? (
        <div className="auth-ok" role="status">{enviado} Confira também a caixa de spam.</div>
      ) : (
        <form className="auth-form" onSubmit={enviar} noValidate>
          <div className="field">
            <label className="field-label" htmlFor="esq-email">E-mail da conta</label>
            <input id="esq-email" className="input" type="email" autoComplete="email" autoCapitalize="none" spellCheck={false} placeholder="voce@suaclinica.com.br" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </div>
          <button type="submit" className="btn btn-primary btn-lg" disabled={busy}>
            <span>{busy ? "Enviando..." : "Enviar link"}</span>
            <ArrowRight size={18} strokeWidth={2} />
          </button>
        </form>
      )}
      <div className="auth-links-row">
        <span>Lembrou a senha?</span>
        <a className="auth-text-link" href="/admin">Entrar</a>
      </div>
    </ContaMoldura>
  );
};
