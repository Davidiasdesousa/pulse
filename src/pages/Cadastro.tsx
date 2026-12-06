import React, { useEffect, useRef, useState } from "react";
import { ArrowRight, Eye, EyeOff } from "lucide-react";
import { ApiError } from "../lib/api";
import { apiConta } from "../lib/api-conta";
import { ContaMoldura } from "../components/ContaMoldura";

const MIN_PASSWORD_LENGTH = 10;
const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileApi {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  reset: (id?: string) => void;
}
declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

function carregarTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  return new Promise((resolve, reject) => {
    const existente = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SRC}"]`);
    const s = existente || document.createElement("script");
    s.addEventListener("load", () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile"))));
    s.addEventListener("error", () => reject(new Error("turnstile")));
    if (!existente) {
      s.src = TURNSTILE_SRC;
      s.async = true;
      document.head.appendChild(s);
    }
  });
}

interface Props {
  theme: "light" | "dark";
  onToggleTheme: () => void;
}

export const Cadastro: React.FC<Props> = ({ theme, onToggleTheme }) => {
  const [name, setName] = useState("");
  const [clinicName, setClinicName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [aberto, setAberto] = useState<boolean | null>(null);
  const [siteKey, setSiteKey] = useState("");
  const [captchaToken, setCaptchaToken] = useState("");
  const captchaRef = useRef<HTMLDivElement | null>(null);
  const widgetRef = useRef<string | null>(null);

  useEffect(() => {
    apiConta
      .meta()
      .then((m) => {
        if (m.authenticated) {
          window.location.assign("/admin");
          return;
        }
        setAberto(Boolean(m.signupOpen));
        setSiteKey(m.turnstileSiteKey || "");
      })
      .catch(() => setAberto(false));
  }, []);

  useEffect(() => {
    if (!siteKey || !captchaRef.current) return;
    let vivo = true;
    carregarTurnstile()
      .then((t) => {
        if (!vivo || !captchaRef.current || widgetRef.current) return;
        widgetRef.current = t.render(captchaRef.current, {
          sitekey: siteKey,
          language: "pt-br",
          theme: theme === "dark" ? "dark" : "light",
          callback: (tok: string) => setCaptchaToken(tok),
          "expired-callback": () => setCaptchaToken(""),
          "error-callback": () => setCaptchaToken(""),
        });
      })
      .catch(() => setError("Não deu para carregar a verificação anti-robô. Recarregue a página."));
    return () => {
      vivo = false;
    };
  }, [siteKey, aberto, theme]);

  async function enviar(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (name.trim().length < 2) return setError("Informe seu nome.");
    if (clinicName.trim().length < 2) return setError("Informe o nome da clínica.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setError("Informe um e-mail válido.");
    if (password.length < MIN_PASSWORD_LENGTH) return setError(`A senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`);
    if (siteKey && !captchaToken) return setError("Confirme que você não é um robô.");
    setBusy(true);
    try {
      await apiConta.signup({ name: name.trim(), clinicName: clinicName.trim(), email: email.trim(), password, captchaToken: captchaToken || undefined });
      window.location.assign("/admin");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Não foi possível criar a conta. Tente de novo.");
      if (siteKey && window.turnstile && widgetRef.current) {
        window.turnstile.reset(widgetRef.current);
        setCaptchaToken("");
      }
    } finally {
      setBusy(false);
    }
  }

  if (aberto === false) {
    return (
      <ContaMoldura eyebrow="Cadastro" titulo="Cadastro fechado." subtitulo="Esta instalação não aceita contas novas pela internet." theme={theme} onToggleTheme={onToggleTheme}>
        <div className="auth-links-row">
          <a className="auth-text-link" href="/admin">Entrar com uma conta existente</a>
        </div>
      </ContaMoldura>
    );
  }

  return (
    <ContaMoldura
      eyebrow="Teste grátis"
      titulo="Criar sua conta."
      subtitulo="Em um minuto a clínica abre no painel. Sem cartão de crédito."
      theme={theme}
      onToggleTheme={onToggleTheme}
    >
      {error && (
        <div className="auth-error" role="alert">
          {error}
        </div>
      )}
      <form className="auth-form" onSubmit={enviar} noValidate>
        <div className="field">
          <label className="field-label" htmlFor="cad-nome">Seu nome</label>
          <input id="cad-nome" className="input" type="text" autoComplete="name" placeholder="Ex.: Dra. Helena Vilar" value={name} onChange={(e) => setName(e.target.value)} required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="cad-clinica">Nome da clínica</label>
          <input id="cad-clinica" className="input" type="text" autoComplete="organization" placeholder="Ex.: Clínica Vilar" value={clinicName} onChange={(e) => setClinicName(e.target.value)} required />
          <span className="field-hint">Vira o endereço do site da clínica. Dá para mudar depois.</span>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="cad-email">E-mail</label>
          <input id="cad-email" className="input" type="email" autoComplete="email" autoCapitalize="none" spellCheck={false} placeholder="voce@suaclinica.com.br" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="cad-senha">Senha</label>
          <div className="auth-pwd-wrap">
            <input id="cad-senha" className="input" type={showPwd ? "text" : "password"} autoComplete="new-password" placeholder={`Mínimo de ${MIN_PASSWORD_LENGTH} caracteres`} value={password} onChange={(e) => setPassword(e.target.value)} required />
            <button type="button" className="auth-pwd-toggle" onClick={() => setShowPwd((v) => !v)} aria-label={showPwd ? "Ocultar senha" : "Mostrar senha"}>
              {showPwd ? <EyeOff size={18} strokeWidth={1.8} /> : <Eye size={18} strokeWidth={1.8} />}
            </button>
          </div>
        </div>
        {siteKey && <div className="conta-captcha" ref={captchaRef} />}
        <button type="submit" className="btn btn-primary btn-lg" disabled={busy || aberto === null}>
          <span>{busy ? "Criando a conta..." : "Criar conta e abrir o painel"}</span>
          <ArrowRight size={18} strokeWidth={2} />
        </button>
      </form>
      <p className="auth-legal">
        Ao criar a conta você concorda com os{" "}
        <a href="/legal/termos-de-uso.html" target="_blank" rel="noopener noreferrer">termos de uso</a> e a{" "}
        <a href="/legal/politica-de-privacidade.html" target="_blank" rel="noopener noreferrer">política de privacidade</a>.
      </p>
      <div className="auth-links-row">
        <span>Já tem conta?</span>
        <a className="auth-text-link" href="/admin">Entrar</a>
      </div>
    </ContaMoldura>
  );
};
