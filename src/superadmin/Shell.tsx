/* Superadmin (/superadmin, M6-T8): shell próprio, login do painel + TOTP, páginas sob demanda. */
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import { Activity, Building2, CreditCard, Layers, LogOut, Menu, Moon, ScrollText, ServerCog, Sun } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { apiPlatform, type PlatformStatus } from "../lib/api-platform";
import { AuthGate } from "../components/AuthGate";
import { ContaMoldura } from "../components/ContaMoldura";
import { PulsoLogo } from "../components/PulsoLogo";
import { Mfa } from "./Mfa";
import { Carregando, Ir, SuperadminContexto } from "./comum";
import "../styles/superadmin.css";

const VisaoGeral = lazy(() => import("./pages/VisaoGeral").then((m) => ({ default: m.VisaoGeral })));
const Contas = lazy(() => import("./pages/Contas").then((m) => ({ default: m.Contas })));
const Conta = lazy(() => import("./pages/Conta").then((m) => ({ default: m.Conta })));
const Planos = lazy(() => import("./pages/Planos").then((m) => ({ default: m.Planos })));
const Cobranca = lazy(() => import("./pages/Cobranca").then((m) => ({ default: m.Cobranca })));
const Auditoria = lazy(() => import("./pages/Auditoria").then((m) => ({ default: m.Auditoria })));
const Sistema = lazy(() => import("./pages/Sistema").then((m) => ({ default: m.Sistema })));

type Pagina = "visao-geral" | "contas" | "conta" | "planos" | "cobranca" | "auditoria" | "sistema";

const NAV: { id: Exclude<Pagina, "conta">; label: string; icon: React.ComponentType<{ size?: number; strokeWidth?: number }> }[] = [
  { id: "visao-geral", label: "Visão geral", icon: Activity },
  { id: "contas", label: "Contas", icon: Building2 },
  { id: "planos", label: "Planos", icon: Layers },
  { id: "cobranca", label: "Cobrança", icon: CreditCard },
  { id: "auditoria", label: "Auditoria", icon: ScrollText },
  { id: "sistema", label: "Sistema", icon: ServerCog },
];

function rotaDe(pathname: string): { pagina: Pagina; id?: string } {
  const partes = pathname.replace(/\/+$/, "").split("/").filter(Boolean).slice(1);
  const [a, b] = partes;
  if (!a) return { pagina: "visao-geral" };
  if (a === "contas" && b) return { pagina: "conta", id: decodeURIComponent(b) };
  if (NAV.some((n) => n.id === a)) return { pagina: a as Pagina };
  return { pagina: "visao-geral" };
}

function usePathname() {
  const [p, setP] = useState(() => window.location.pathname);
  useEffect(() => {
    const sync = () => setP(window.location.pathname);
    window.addEventListener("popstate", sync);
    window.addEventListener("pulso:navigate", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("pulso:navigate", sync);
    };
  }, []);
  return p;
}

type Estado =
  | { fase: "carregando" }
  | { fase: "login" }
  | { fase: "proibido"; email: string }
  | { fase: "mfa"; status: PlatformStatus }
  | { fase: "pronto"; status: PlatformStatus }
  | { fase: "erro"; texto: string };

interface Props {
  theme: "light" | "dark";
  onToggleTheme: () => void;
}

export const SuperadminApp: React.FC<Props> = ({ theme, onToggleTheme }) => {
  const [estado, setEstado] = useState<Estado>({ fase: "carregando" });

  const conferir = useCallback(async () => {
    try {
      const st = await apiPlatform.status();
      setEstado(st.mfaValid ? { fase: "pronto", status: st } : { fase: "mfa", status: st });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return setEstado({ fase: "login" });
      if (e instanceof ApiError && e.status === 403) {
        const me = await api.auth.me().catch(() => null);
        return setEstado({ fase: "proibido", email: me?.user?.email || "" });
      }
      setEstado({ fase: "erro", texto: e instanceof Error ? e.message : "Não deu para abrir a plataforma." });
    }
  }, []);

  useEffect(() => {
    void conferir();
  }, [conferir]);

  const sair = useCallback(async () => {
    await api.auth.logout().catch(() => null);
    setEstado({ fase: "login" });
  }, []);

  if (estado.fase === "carregando") return <Carregando texto="Abrindo a plataforma…" />;
  if (estado.fase === "erro")
    return (
      <ContaMoldura eyebrow="Plataforma" titulo="Algo deu errado." subtitulo={estado.texto} theme={theme} onToggleTheme={onToggleTheme}>
        <button type="button" className="btn btn-primary btn-lg" onClick={() => void conferir()}>
          Tentar de novo
        </button>
      </ContaMoldura>
    );
  if (estado.fase === "login")
    return (
      <AuthGate
        needsSetup={false}
        demoAvailable={false}
        theme={theme}
        onToggleTheme={onToggleTheme}
        onAuthenticated={() => {
          setEstado({ fase: "carregando" });
          void conferir();
        }}
      />
    );
  if (estado.fase === "proibido")
    return (
      <ContaMoldura
        eyebrow="Plataforma"
        titulo="Área da equipe Bio Leitura."
        subtitulo={`${estado.email ? `${estado.email} não` : "Esta conta não"} faz parte da equipe da plataforma. O painel da sua clínica continua em /admin.`}
        theme={theme}
        onToggleTheme={onToggleTheme}
      >
        <div className="auth-links-row">
          <a className="btn btn-primary btn-lg" href="/admin">
            Ir para o painel da clínica
          </a>
          <button type="button" className="auth-text-link sa-link-btn" onClick={() => void sair()}>
            Entrar com outra conta
          </button>
        </div>
      </ContaMoldura>
    );
  if (estado.fase === "mfa")
    return (
      <Mfa
        totpEnabled={estado.status.totpEnabled}
        email={estado.status.user.email}
        theme={theme}
        onToggleTheme={onToggleTheme}
        onOk={() => void conferir()}
        onSair={() => void sair()}
      />
    );
  return <Casca status={estado.status} theme={theme} onToggleTheme={onToggleTheme} onSair={sair} onSessaoCaiu={conferir} />;
};

const Casca: React.FC<{
  status: PlatformStatus;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onSair: () => void;
  onSessaoCaiu: () => void;
}> = ({ status, theme, onToggleTheme, onSair, onSessaoCaiu }) => {
  const pathname = usePathname();
  const rota = rotaDe(pathname);
  const [menuAberto, setMenuAberto] = useState(false);
  const ctx = useMemo(() => ({ role: status.role, sessaoCaiu: onSessaoCaiu }), [status.role, onSessaoCaiu]);
  const ativo = rota.pagina === "conta" ? "contas" : rota.pagina;
  const titulo = NAV.find((n) => n.id === ativo)?.label || "Plataforma";

  useEffect(() => {
    document.title = `${titulo} · Plataforma Bio Leitura`;
  }, [titulo]);

  return (
    <SuperadminContexto.Provider value={ctx}>
      <div className="pulso-shell fx-shell sa-shell">
        {menuAberto && <button type="button" className="pulso-mobile-backdrop" onClick={() => setMenuAberto(false)} aria-label="Fechar menu" />}
        <div className={`pulso-sidebar-wrap fx-sidebar-wrap${menuAberto ? " is-mobile-open" : ""}`}>
          <aside className="pulso-sidebar fx-sidebar" aria-label="Navegação da plataforma">
            <div className="fx-brand-row">
              <Ir para="/superadmin" className="fx-brand-btn">
                <span className="fx-brand-mark" aria-hidden="true">
                  <PulsoLogo size={18} />
                </span>
                <span className="fx-brand-name">Plataforma</span>
              </Ir>
            </div>
            <div className="px-user" title={status.user.email}>
              <span>
                <strong>{status.user.name}</strong> · {status.role === "owner" ? "dono" : "suporte"}
              </span>
            </div>
            <nav className="fx-nav" aria-label="Módulos da plataforma">
              <div className="fx-nav-group">
                {NAV.map((item) => {
                  const Icon = item.icon;
                  const sel = item.id === ativo;
                  return (
                    <span key={item.id} onClick={() => setMenuAberto(false)}>
                      <Ir para={item.id === "visao-geral" ? "/superadmin" : `/superadmin/${item.id}`} className={`fx-nav-item${sel ? " is-active" : ""}`}>
                        <span className="fx-nav-icon" aria-hidden="true">
                          <Icon size={18} strokeWidth={sel ? 2.1 : 1.75} />
                        </span>
                        <span className="fx-nav-label">{item.label}</span>
                      </Ir>
                    </span>
                  );
                })}
              </div>
            </nav>
            <div className="px-foot">
              <button
                type="button"
                className="px-icon-btn"
                onClick={onToggleTheme}
                title={theme === "dark" ? "Ativar tema claro" : "Ativar tema escuro"}
                aria-label={theme === "dark" ? "Ativar tema claro" : "Ativar tema escuro"}
              >
                {theme === "dark" ? <Sun size={16} strokeWidth={1.9} /> : <Moon size={16} strokeWidth={1.9} />}
              </button>
              <button type="button" className="px-icon-btn" onClick={onSair} title="Sair" aria-label="Sair">
                <LogOut size={16} strokeWidth={1.9} />
              </button>
            </div>
          </aside>
        </div>
        <div className="fx-content-col">
          <header className="px-mobile-bar">
            <button type="button" className="px-icon-btn" onClick={() => setMenuAberto(true)} aria-label="Abrir navegação">
              <Menu size={18} strokeWidth={1.9} />
            </button>
            <span className="px-mobile-title">{titulo}</span>
          </header>
          <main className="pulso-main fx-main">
            <div className="pulso-main-inner fx-main-inner">
              <Suspense fallback={<Carregando />}>
                {rota.pagina === "visao-geral" && <VisaoGeral />}
                {rota.pagina === "contas" && <Contas />}
                {rota.pagina === "conta" && rota.id && <Conta id={rota.id} />}
                {rota.pagina === "planos" && <Planos />}
                {rota.pagina === "cobranca" && <Cobranca />}
                {rota.pagina === "auditoria" && <Auditoria />}
                {rota.pagina === "sistema" && <Sistema />}
              </Suspense>
            </div>
          </main>
        </div>
      </div>
    </SuperadminContexto.Provider>
  );
};
