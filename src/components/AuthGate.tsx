import React, { useEffect, useState } from "react";
import {
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  ExternalLink,
  Moon,
  ShieldCheck,
  Sun,
} from "lucide-react";
import { api, ApiError, type AuthMeResponse } from "../lib/api";
import { navigate } from "../lib/router";
import { PulsoLogo } from "./PulsoLogo";

const MIN_PASSWORD_LENGTH = 10;

interface AuthGateProps {
  needsSetup: boolean;
  setupTokenRequired?: boolean;
  demoAvailable: boolean;
  /** Modo SaaS: mostra "Criar conta" (M6-T3). */
  signupOpen?: boolean;
  /** Mostra "Esqueci minha senha" quando há e-mail configurado (M6-T4). */
  passwordResetAvailable?: boolean;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onAuthenticated: (payload: AuthMeResponse) => void;
}

function passwordStrengthLabel(pwd: string): { text: string; tone: "err" | "warn" | "ok" } {
  if (!pwd) return { text: "", tone: "warn" };
  let score = 0;
  if (pwd.length >= MIN_PASSWORD_LENGTH) score += 1;
  if (pwd.length >= 14) score += 1;
  if (/[A-Za-zÀ-ÿ]/.test(pwd) && /\d/.test(pwd)) score += 1;
  if (/[^A-Za-zÀ-ÿ0-9]/.test(pwd)) score += 1;
  if (pwd.length < MIN_PASSWORD_LENGTH) return { text: `Use pelo menos ${MIN_PASSWORD_LENGTH} caracteres`, tone: "err" };
  if (score <= 1) return { text: "Senha fraca — misture letras, numeros e simbolos", tone: "err" };
  if (score === 2) return { text: "Forca moderada", tone: "warn" };
  return { text: "Senha forte", tone: "ok" };
}

export const AuthGate: React.FC<AuthGateProps> = ({
  needsSetup,
  setupTokenRequired = false,
  demoAvailable,
  signupOpen = false,
  passwordResetAvailable = false,
  theme,
  onToggleTheme,
  onAuthenticated,
}) => {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  // [upstream-seg] verificação em duas etapas: o campo aparece quando o servidor pede o código.
  const [totpRequired, setTotpRequired] = useState(false);
  const [totpCode, setTotpCode] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [demoBusy, setDemoBusy] = useState<false | "gestao" | "recepcao" | "enfermagem" | "medico">(false);
  const [error, setError] = useState("");

  const strength = passwordStrengthLabel(password);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");

    if (needsSetup) {
      if (name.trim().length < 2) {
        setError("Informe seu nome completo para criar a conta administradora.");
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        setError("Informe um e-mail valido.");
        return;
      }
      if (password.length < MIN_PASSWORD_LENGTH) {
        setError(`A senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`);
        return;
      }
      if (setupTokenRequired && !setupToken.trim()) {
        setError("Informe o código de instalação que aparece no log do servidor.");
        return;
      }
      if (password !== confirmPassword) {
        setError("As senhas digitadas nao coincidem.");
        return;
      }
    } else {
      if (!email.trim() || !password) {
        setError("Informe seu login e sua senha para entrar.");
        return;
      }
    }

    setBusy(true);
    try {
      const payload = needsSetup
        ? await api.auth.setup({
            name: name.trim(),
            email: email.trim(),
            password,
            setupToken: setupTokenRequired ? setupToken.trim() : undefined,
          })
        : await api.auth.login({ email: email.trim(), password, totpCode: totpRequired ? totpCode.trim() : undefined });
      onAuthenticated(payload);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "TOTP_REQUIRED" || err.code === "INVALID_TOTP") setTotpRequired(true); // [upstream-seg]
        setError(err.message);
      } else {
        setError("Nao foi possivel concluir o acesso. Tente novamente.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleDemoLogin(as?: "recepcao" | "enfermagem" | "medico") {
    setError("");
    setDemoBusy(as || "gestao");
    try {
      const payload = await api.auth.demoLogin(as);
      onAuthenticated(payload);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Nao foi possivel abrir o ambiente demonstrativo.");
      }
    } finally {
      setDemoBusy(false);
    }
  }

  // Sem botão de demo na tela. Para entrar na demo local (só fora de produção): /admin?demo ou ?demo=medico.
  useEffect(() => {
    if (!demoAvailable || needsSetup) return;
    const q = new URLSearchParams(window.location.search);
    if (!q.has("demo")) return;
    const as = q.get("demo");
    void handleDemoLogin(as === "recepcao" || as === "enfermagem" || as === "medico" ? as : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="auth-stage">
      <div className="auth-shell">
        <aside className="auth-rail" aria-label="Resumo do Bio Leitura">
          <div className="auth-rail-top">
            <div className="auth-rail-brand">
              <span className="auth-rail-mark">
                <PulsoLogo size={22} />
              </span>
              <span>Bio Leitura</span>
            </div>

            <h1 className="auth-rail-title">
              Cadeira cheia no particular. Zero glosa no SUS.
            </h1>

            <p className="auth-rail-desc">
              Agenda blindada com sinal no Pix, CRM de orçamentos parados, prontuário CID-10/SIGTAP
              e inteligência mensal DATASUS para credenciamento em Prefeituras.
            </p>

            <ul className="auth-rail-list">
              <li>
                <Check size={16} strokeWidth={2.2} style={{ flex: "none", marginTop: 2 }} />
                <span>Sinal no Pix padrão BACEN gerado na hora do agendamento no site.</span>
              </li>
              <li>
                <Check size={16} strokeWidth={2.2} style={{ flex: "none", marginTop: 2 }} />
                <span>Radar de Recuperação com fila de no-show, orçamentos parados e retornos.</span>
              </li>
              <li>
                <Check size={16} strokeWidth={2.2} style={{ flex: "none", marginTop: 2 }} />
                <span>Base oficial DATASUS/SIGTAP com diff mensal, anti-glosa e dossiê A4.</span>
              </li>
            </ul>
          </div>

          <div className="auth-rail-foot">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <ShieldCheck size={14} strokeWidth={2} />
              Sessão HttpOnly · senha scrypt · proteção anti-força-bruta
            </span>
            <span>Open-source MIT · roda 100% local em SQLite</span>
          </div>
        </aside>

        <main className="auth-form-pane">
          <div className="auth-form-top">
            <div>
              <p className="page-eyebrow">
                {needsSetup ? "Instalação inicial" : "Painel administrativo"}
              </p>
              <h2 className="auth-form-title">
                {needsSetup ? "Criar conta administradora." : "Entrar na operação."}
              </h2>
              <p className="auth-form-sub">
                {needsSetup
                  ? "Defina o responsável da instalação. Leva menos de 30 segundos."
                  : "Acesse o Raio-X, a Agenda Blindada, o CRM e o Radar SUS."}
              </p>
            </div>

            <button
              type="button"
              className="pulso-icon-btn"
              onClick={onToggleTheme}
              aria-label={theme === "dark" ? "Ativar tema claro" : "Ativar tema escuro"}
              title={theme === "dark" ? "Tema claro" : "Tema escuro"}
            >
              {theme === "dark" ? <Sun size={18} strokeWidth={1.8} /> : <Moon size={18} strokeWidth={1.8} />}
            </button>
          </div>

          {error && (
            <div className="auth-error" role="alert">
              {error}
            </div>
          )}

          <form className="auth-form" onSubmit={handleSubmit} noValidate>
            {needsSetup && setupTokenRequired && (
              <div className="field">
                <label className="field-label" htmlFor="auth-setup-token">
                  Código de instalação
                </label>
                <input
                  id="auth-setup-token"
                  className="input"
                  type="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="Aparece no log do servidor ao iniciar"
                  value={setupToken}
                  onChange={(e) => setSetupToken(e.target.value)}
                  required
                />
                <span className="field-hint">
                  Garante que só quem administra o servidor cria a conta dona.
                </span>
              </div>
            )}

            {needsSetup && (
              <div className="field">
                <label className="field-label" htmlFor="auth-name">
                  Seu nome
                </label>
                <input
                  id="auth-name"
                  className="input"
                  type="text"
                  autoComplete="name"
                  placeholder="Ex.: Dra. Helena Vilar"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>
            )}

            <div className="field">
              <label className="field-label" htmlFor="auth-email">
                {needsSetup ? "E-mail de acesso" : "E-mail ou usuário"}
              </label>
              <input
                id="auth-email"
                className="input"
                type={needsSetup ? "email" : "text"}
                autoComplete={needsSetup ? "email" : "username"}
                autoCapitalize="none"
                spellCheck={false}
                placeholder={needsSetup ? "voce@suaclinica.com.br" : "Seu e-mail ou usuário"}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="auth-password">
                Senha
              </label>
              <div className="auth-pwd-wrap">
                <input
                  id="auth-password"
                  className="input"
                  type={showPwd ? "text" : "password"}
                  autoComplete={needsSetup ? "new-password" : "current-password"}
                  placeholder={needsSetup ? `Mínimo de ${MIN_PASSWORD_LENGTH} caracteres` : "Digite sua senha"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
                <button
                  type="button"
                  className="auth-pwd-toggle"
                  onClick={() => setShowPwd((v) => !v)}
                  aria-label={showPwd ? "Ocultar senha" : "Mostrar senha"}
                >
                  {showPwd ? <EyeOff size={18} strokeWidth={1.8} /> : <Eye size={18} strokeWidth={1.8} />}
                </button>
              </div>
              {needsSetup && strength.text && (
                <span className="field-hint">{strength.text}</span>
              )}
            </div>

            {!needsSetup && totpRequired && (
              <div className="field">
                <label className="field-label" htmlFor="auth-totp">
                  Código de verificação
                </label>
                <input
                  id="auth-totp"
                  className="input"
                  type="text"
                  inputMode="text"
                  autoComplete="one-time-code"
                  autoCapitalize="characters"
                  spellCheck={false}
                  autoFocus
                  placeholder="000000"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  maxLength={14}
                  required
                />
                <span className="field-hint">
                  Os 6 números do aplicativo autenticador ou um dos códigos de recuperação (XXXXX-XXXXX).
                </span>
              </div>
            )}

            {needsSetup && (
              <div className="field">
                <label className="field-label" htmlFor="auth-password-confirm">
                  Confirmar senha
                </label>
                <input
                  id="auth-password-confirm"
                  className="input"
                  type={showPwd ? "text" : "password"}
                  autoComplete="new-password"
                  placeholder="Repita a senha"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                />
              </div>
            )}

            <button
              type="submit"
              className="btn btn-primary btn-lg"
              disabled={busy || Boolean(demoBusy)}
            >
              <span>
                {busy
                  ? needsSetup
                    ? "Criando conta..."
                    : "Entrando..."
                  : needsSetup
                    ? "Criar conta e abrir o Bio Leitura"
                    : "Entrar com e-mail e senha"}
              </span>
              <ArrowRight size={18} strokeWidth={2} />
            </button>
          </form>

          <p className="auth-legal">
            Ao usar o Bio Leitura você concorda com os{" "}
            <a href="/legal/termos-de-uso.html" target="_blank" rel="noopener noreferrer">termos de uso</a> e a{" "}
            <a href="/legal/politica-de-privacidade.html" target="_blank" rel="noopener noreferrer">política de privacidade</a>.
          </p>

          {!needsSetup && (signupOpen || passwordResetAvailable) && (
            <div className="auth-links-row">
              {signupOpen ? (
                <a className="auth-text-link" href="/cadastro">
                  <span>Criar conta grátis</span>
                </a>
              ) : (
                <span />
              )}
              {passwordResetAvailable && (
                <a className="auth-text-link" href="/esqueci-senha">
                  <span>Esqueci minha senha</span>
                </a>
              )}
            </div>
          )}

          <div className="auth-links-row">
            <a
              className="auth-text-link"
              href="/"
              onClick={(e) => {
                e.preventDefault();
                navigate("/");
              }}
            >
              <ExternalLink size={15} strokeWidth={1.9} />
              <span>Ver Landing Page pública</span>
            </a>
          </div>
        </main>
      </div>
    </div>
  );
};