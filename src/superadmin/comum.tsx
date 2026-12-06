/* Peças comuns das páginas do superadmin. */
import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { ApiError } from "../lib/api";
import { STATUS_LABEL, STATUS_TOM, type AccountStatus } from "../lib/api-platform";

export interface SuperadminCtx {
  role: "owner" | "support";
  /** Chame quando a API responder 401 (2FA venceu ou sessão caiu): o shell pede o código de novo. */
  sessaoCaiu: () => void;
}

export const SuperadminContexto = createContext<SuperadminCtx>({ role: "support", sessaoCaiu: () => {} });
export const useSuperadmin = () => useContext(SuperadminContexto);

/** Carrega dados da API com estado de carregando/erro; 401 devolve o controle ao shell. */
export function useCarregar<T>(fn: () => Promise<T>, deps: React.DependencyList) {
  const { sessaoCaiu } = useSuperadmin();
  const [dados, setDados] = useState<T | null>(null);
  const [erro, setErro] = useState("");
  const [carregando, setCarregando] = useState(true);
  const [versao, setVersao] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const chamar = useCallback(fn, deps);
  useEffect(() => {
    let vivo = true;
    setCarregando(true);
    setErro("");
    chamar()
      .then((d) => vivo && setDados(d))
      .catch((e) => {
        if (!vivo) return;
        if (e instanceof ApiError && e.status === 401) return sessaoCaiu();
        setErro(e instanceof Error ? e.message : "Não foi possível carregar.");
      })
      .finally(() => vivo && setCarregando(false));
    return () => {
      vivo = false;
    };
  }, [chamar, versao, sessaoCaiu]);
  return { dados, erro, carregando, recarregar: () => setVersao((v) => v + 1) };
}

export const Cabecalho: React.FC<{ sobrelinha: string; titulo: string; sub: string; acoes?: React.ReactNode }> = ({ sobrelinha, titulo, sub, acoes }) => (
  <div className="page-head">
    <div className="page-head-copy">
      <span className="page-eyebrow">{sobrelinha}</span>
      <h1 className="page-title">{titulo}</h1>
      <p className="page-sub">{sub}</p>
    </div>
    {acoes && <div className="page-actions">{acoes}</div>}
  </div>
);

export const StatusConta: React.FC<{ status: AccountStatus }> = ({ status }) => (
  <span className={`badge badge-${STATUS_TOM[status] || "neutral"}`}>{STATUS_LABEL[status] || status}</span>
);

export const Carregando: React.FC<{ texto?: string }> = ({ texto = "Carregando…" }) => (
  <div className="panel sa-espera" role="status">
    <p className="panel-sub">{texto}</p>
  </div>
);

export const Erro: React.FC<{ texto: string; onTentar?: () => void }> = ({ texto, onTentar }) => (
  <div className="auth-error" role="alert">
    {texto}
    {onTentar && (
      <button type="button" className="btn btn-sm btn-secondary sa-erro-btn" onClick={onTentar}>
        Tentar de novo
      </button>
    )}
  </div>
);

/** Link interno do superadmin (sem recarregar a página). */
export const Ir: React.FC<{ para: string; className?: string; children: React.ReactNode }> = ({ para, className, children }) => (
  <a
    href={para}
    className={className}
    onClick={(e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      window.history.pushState({}, "", para);
      window.dispatchEvent(new CustomEvent("pulso:navigate"));
      window.scrollTo({ top: 0 });
    }}
  >
    {children}
  </a>
);
