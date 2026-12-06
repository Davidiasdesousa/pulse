import React, { useEffect, useState } from "react";
import { ArrowRight, Eye, EyeOff } from "lucide-react";
import { ApiError } from "../lib/api";
import { apiConta, tokenDoLink } from "../lib/api-conta";
import { ContaMoldura } from "../components/ContaMoldura";

const MIN_PASSWORD_LENGTH = 10;

interface Props {
  theme: "light" | "dark";
  onToggleTheme: () => void;
}

export const RedefinirSenha: React.FC<Props> = ({ theme, onToggleTheme }) => {
  const [token] = useState(() => tokenDoLink());
  const [senha, setSenha] = useState("");
  const [confirma, setConfirma] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [erro, setErro] = useState(token ? "" : "Link incompleto. Peça um novo em “Esqueci minha senha”.");

  // O token já está no estado: sai da barra de endereço (histórico, captura de tela, extensões).
  useEffect(() => {
    if (window.location.hash) window.history.replaceState({}, "", window.location.pathname);
  }, []);

  async function enviar(e: React.FormEvent) {
    e.preventDefault();
    setErro("");
    if (senha.length < MIN_PASSWORD_LENGTH) return setErro(`A senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`);
    if (senha !== confirma) return setErro("As senhas digitadas não coincidem.");
    setBusy(true);
    try {
      await apiConta.reset(token, senha);
      window.location.assign("/admin");
    } catch (err) {
      setErro(err instanceof ApiError ? err.message : "Não foi possível trocar a senha. Tente de novo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ContaMoldura
      eyebrow="Acesso"
      titulo="Criar uma senha nova."
      subtitulo="Ao salvar, as outras sessões abertas da sua conta são encerradas."
      theme={theme}
      onToggleTheme={onToggleTheme}
    >
      {erro && <div className="auth-error" role="alert">{erro}</div>}
      <form className="auth-form" onSubmit={enviar} noValidate>
        <div className="field">
          <label className="field-label" htmlFor="red-senha">Senha nova</label>
          <div className="auth-pwd-wrap">
            <input id="red-senha" className="input" type={showPwd ? "text" : "password"} autoComplete="new-password" placeholder={`Mínimo de ${MIN_PASSWORD_LENGTH} caracteres`} value={senha} onChange={(e) => setSenha(e.target.value)} required />
            <button type="button" className="auth-pwd-toggle" onClick={() => setShowPwd((v) => !v)} aria-label={showPwd ? "Ocultar senha" : "Mostrar senha"}>
              {showPwd ? <EyeOff size={18} strokeWidth={1.8} /> : <Eye size={18} strokeWidth={1.8} />}
            </button>
          </div>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="red-confirma">Confirmar senha</label>
          <input id="red-confirma" className="input" type={showPwd ? "text" : "password"} autoComplete="new-password" placeholder="Repita a senha" value={confirma} onChange={(e) => setConfirma(e.target.value)} required />
        </div>
        <button type="submit" className="btn btn-primary btn-lg" disabled={busy || !token}>
          <span>{busy ? "Salvando..." : "Salvar senha e entrar"}</span>
          <ArrowRight size={18} strokeWidth={2} />
        </button>
      </form>
      <div className="auth-links-row">
        <a className="auth-text-link" href="/esqueci-senha">Pedir outro link</a>
        <a className="auth-text-link" href="/admin">Entrar</a>
      </div>
    </ContaMoldura>
  );
};
