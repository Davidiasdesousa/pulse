import React from "react";
import { Check, Moon, ShieldCheck, Sun } from "lucide-react";
import { PulsoLogo } from "./PulsoLogo";
import "../styles/conta.css";

interface ContaMolduraProps {
  eyebrow: string;
  titulo: string;
  subtitulo: string;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  children: React.ReactNode;
}

/** Mesma moldura da tela de login (AuthGate) para cadastro, verificação e redefinição de senha. */
export const ContaMoldura: React.FC<ContaMolduraProps> = ({ eyebrow, titulo, subtitulo, theme, onToggleTheme, children }) => (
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
          <h1 className="auth-rail-title">Sua clínica no ar hoje, sem cadeira vazia.</h1>
          <p className="auth-rail-desc">
            Site com agendamento e sinal no Pix, agenda, prontuário e radar de recuperação na mesma conta.
          </p>
          <ul className="auth-rail-list">
            <li>
              <Check size={16} strokeWidth={2.2} style={{ flex: "none", marginTop: 2 }} />
              <span>Teste grátis, sem cartão. A clínica abre pronta para configurar.</span>
            </li>
            <li>
              <Check size={16} strokeWidth={2.2} style={{ flex: "none", marginTop: 2 }} />
              <span>Várias clínicas na mesma conta pelo Modo Agência.</span>
            </li>
            <li>
              <Check size={16} strokeWidth={2.2} style={{ flex: "none", marginTop: 2 }} />
              <span>Prontuário só para quem atende. O suporte nunca vê dado clínico.</span>
            </li>
          </ul>
        </div>
        <div className="auth-rail-foot">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <ShieldCheck size={14} strokeWidth={2} />
            Sessão HttpOnly · senha scrypt · proteção anti-força-bruta
          </span>
        </div>
      </aside>

      <main className="auth-form-pane">
        <div className="auth-form-top">
          <div>
            <p className="page-eyebrow">{eyebrow}</p>
            <h2 className="auth-form-title">{titulo}</h2>
            <p className="auth-form-sub">{subtitulo}</p>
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
        {children}
      </main>
    </div>
  </div>
);
