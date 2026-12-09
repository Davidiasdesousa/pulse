import { readVerComo, stopVerComo } from "./lib/ver-como";
import { Eye } from "lucide-react";
import React, { useMemo, Suspense, lazy, useCallback, useEffect, useState } from "react";
import {
  api,
  getStoredClinicId,
  setStoredClinicId,
  type AdminContextResponse,
  type AuthMeResponse,
  type OverviewResponse,
} from "./lib/api";
import { navigate, useRoute } from "./lib/router";
import { ehSiteDaPlataforma } from "./lib/host-da-pagina"; // [trilha B] M8-T6
import { SPACES, accessesOf, professionalIdOf, readSpace, saveSpace, sectionAllowed, type Access } from "./lib/spaces";
import { AdminShell, type AdminShellBadges } from "./components/AdminShell";
import { AuthGate } from "./components/AuthGate";
import { PulsoLogo } from "./components/PulsoLogo";
import { PrimeiroAcesso } from "./components/PrimeiroAcesso";
import { NovidadesPortao } from "./components/novidades/NovidadesPortao"; // [upstream-esp]
import type { PrimeiroAcesso as PrimeiroAcessoStatus } from "./lib/api";
import { ClinicLandingPage } from "./pages/ClinicLandingPage";
import { contaRotaDe } from "./lib/conta-rotas"; // [trilha B] M6
import type { AuthMeConta } from "./lib/api-conta"; // [trilha B] M6
import { AvisoEmailNaoConfirmado } from "./components/AvisoEmail"; // [trilha B] M6
const ContaPaginas = lazy(() => import("./pages/Conta").then((m) => ({ default: m.ContaPaginas }))); // [trilha B] M6
import { FaixaSuporte } from "./components/FaixaSuporte"; // [trilha B] M6-T9
import type { Impersonacao } from "./lib/api-platform"; // [trilha B] M6-T9
import { SuporteEncerrado } from "./components/SuporteEncerrado"; // [trilha B] M6-T9
import { FaixaCobranca } from "./components/FaixaCobranca"; // [trilha B] M7-T8
import { SessionLockOverlay } from "./components/SessionLockOverlay"; // [upstream-seg]
import { AvisoDoisFatores } from "./components/AvisoDoisFatores"; // [upstream-seg]
import { useBloqueioSessao } from "./lib/bloqueio-sessao"; // [upstream-seg]
const MinhaConta = lazy(() => import("./pages/MinhaConta").then((m) => ({ default: m.MinhaConta }))); // [trilha B] M6-T10
const SuperadminApp = lazy(() => import("./superadmin/Shell").then((m) => ({ default: m.SuperadminApp }))); // [trilha B] M6-T8
const SitePlataforma = lazy(() => import("./pages/SitePlataforma").then((m) => ({ default: m.SitePlataforma }))); // [trilha B] M8-T6

const ConfirmPage = lazy(() =>
  import("./pages/ConfirmPage").then((m) => ({ default: m.ConfirmPage })),
);
const TriagePage = lazy(() =>
  import("./pages/TriagePage").then((m) => ({ default: m.TriagePage })),
);
const ProposalPage = lazy(() =>
  import("./pages/ProposalPage").then((m) => ({ default: m.ProposalPage })),
);
const TvPanelPage = lazy(() =>
  import("./pages/TvPanelPage").then((m) => ({ default: m.TvPanelPage })),
);
const AdminDashboard = lazy(() =>
  import("./pages/AdminDashboard").then((m) => ({ default: m.AdminDashboard })),
);
const AdminAgenda = lazy(() =>
  import("./pages/AdminAgenda").then((m) => ({ default: m.AdminAgenda })),
);
const AdminCrm = lazy(() =>
  import("./pages/AdminCrm").then((m) => ({ default: m.AdminCrm })),
);
const AdminRadar = lazy(() =>
  import("./pages/AdminRadar").then((m) => ({ default: m.AdminRadar })),
);
const AdminSusRadar = lazy(() =>
  import("./pages/AdminSusRadar").then((m) => ({ default: m.AdminSusRadar })),
);
// [upstream-sus] BPA automático
const AdminBpa = lazy(() => import("./pages/AdminBpa").then((m) => ({ default: m.AdminBpa })));
const AdminFinance = lazy(() =>
  import("./pages/AdminFinance").then((m) => ({ default: m.AdminFinance })),
);
const AdminSiteStudio = lazy(() =>
  import("./pages/AdminSiteStudio").then((m) => ({ default: m.AdminSiteStudio })),
);
const AdminAgency = lazy(() =>
  import("./pages/AdminAgency").then((m) => ({ default: m.AdminAgency })),
);
const ConsultaSus = lazy(() => import("./pages/ConsultaSus").then((m) => ({ default: m.ConsultaSus })));
const MeuPerfil = lazy(() => import("./pages/MeuPerfil").then((m) => ({ default: m.MeuPerfil })));
const AdminPacientes = lazy(() =>
  import("./pages/AdminPacientes").then((m) => ({ default: m.AdminPacientes })),
);
const AdminConversas = lazy(() =>
  import("./pages/AdminConversas").then((m) => ({ default: m.AdminConversas })),
);
const AdminConexoes = lazy(() =>
  import("./pages/AdminConexoes").then((m) => ({ default: m.AdminConexoes })),
);
const AdminServicos = lazy(() => import("./pages/AdminServicos").then((m) => ({ default: m.AdminServicos })));
const AdminRelatorios = lazy(() => import("./pages/AdminRelatorios").then((m) => ({ default: m.AdminRelatorios })));
const AdminContratos = lazy(() => import("./pages/AdminContratos").then((m) => ({ default: m.AdminContratos })));
const AdminAtendimentos = lazy(() =>
  import("./pages/AdminAtendimentos").then((m) => ({ default: m.AdminAtendimentos })),
);
const AdminIa = lazy(() => import("./pages/AdminIa").then((m) => ({ default: m.AdminIa })));

const THEME_STORAGE_KEY = "pulso_theme";
/** "Fazer depois" vale até fechar a aba: no próximo acesso o assistente volta, até terminar. */
const PRIMEIRO_ACESSO_DEPOIS = "pulso.primeiroAcesso.depois";

function readInitialTheme(): "light" | "dark" {
  if (typeof window === "undefined") return "light";
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // ignore
  }
  return "light";
}

function applyThemeToDom(theme: "light" | "dark"): void {
  const html = document.documentElement;
  html.classList.add("sem-transicao");
  html.setAttribute("data-theme", theme);
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      html.classList.remove("sem-transicao");
    });
  });
}

const ModuleFallback: React.FC = () => (
  <div className="panel" style={{ padding: 28 }}>
    <p className="panel-title">Carregando módulo...</p>
    <p className="panel-sub">Sincronizando dados em tempo real.</p>
  </div>
);

export const App: React.FC = () => {
  const { route } = useRoute();
  const [theme, setTheme] = useState<"light" | "dark">(readInitialTheme);
  const [auth, setAuth] = useState<AuthMeResponse | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [adminCtx, setAdminCtx] = useState<AdminContextResponse | null>(null);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [adminError, setAdminError] = useState<string>("");
  const [adminRefreshing, setAdminRefreshing] = useState<boolean>(false);
  const [primeiroAcesso, setPrimeiroAcesso] = useState<PrimeiroAcessoStatus | null>(null);
  const [configPendente, setConfigPendente] = useState(false);
  // [upstream-seg] tela de bloqueio (inatividade, Alt+L, ou o servidor respondeu 423)
  const [sessionLocked, setSessionLocked] = useState(false);
  const marcarBloqueada = useCallback(() => setSessionLocked(true), []);
  useBloqueioSessao(
    route.kind === "admin" && Boolean(auth?.authenticated) && !sessionLocked && !(auth as (AuthMeResponse & { impersonation?: unknown }) | null)?.impersonation,
    Number(adminCtx?.clinic?.clinicalIdleTimeoutMin ?? 15),
    marcarBloqueada,
  );
  const [paChecado, setPaChecado] = useState(false); // [upstream-esp] novidades esperam o primeiro acesso

  useEffect(() => {
    applyThemeToDom(theme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === "dark" ? "light" : "dark"));
  }, []);

  // Espacos por equipe: o menu mostra so o espaco escolhido; a rota respeita a soma dos acessos.
  const verComo = useMemo(() => readVerComo(), []);
  const accesses = useMemo<Access[]>(() => accessesOf(adminCtx?.clinics, adminCtx?.clinic?.id), [adminCtx]);
  const [space, setSpaceState] = useState<Access>("gestao");
  useEffect(() => {
    if (adminCtx?.clinic?.id) setSpaceState(readSpace(adminCtx.clinic.id, accesses));
  }, [adminCtx?.clinic?.id, accesses]);
  const changeSpace = useCallback(
    (next: Access) => {
      setSpaceState(next);
      saveSpace(adminCtx?.clinic?.id, next);
      if (route.kind === "admin" && !SPACES[next].sections.includes(route.section)) navigate(`/admin/${SPACES[next].home}`);
    },
    [adminCtx?.clinic?.id, route],
  );
  useEffect(() => {
    if (route.kind !== "admin" || !adminCtx || !accesses.includes(space)) return;
    if (SPACES[space].sections.includes(route.section)) return;
    const other = accesses.find((a) => SPACES[a].sections.includes(route.section));
    if (other) {
      setSpaceState(other);
      saveSpace(adminCtx.clinic?.id, other);
    } else if (!sectionAllowed(accesses, route.section)) {
      navigate(`/admin/${SPACES[space].home}`, { replace: true });
    }
  }, [route, adminCtx, accesses, space]);

  const loadAdminState = useCallback(async (preferredClinicId?: string | null) => {
    setAdminError("");
    setAdminRefreshing(true);
    if (preferredClinicId) {
      setStoredClinicId(preferredClinicId);
    }
    try {
      const [ctx, ov] = await Promise.all([
        api.admin.getContext(preferredClinicId || undefined),
        // Atendente nao ve o resumo (financeiro): o painel abre mesmo sem ele.
        api.admin.getOverview().catch(() => null),
      ]);
      setStoredClinicId(ctx.clinic.id);
      setAdminCtx(ctx);
      setOverview(ov);
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : "Falha ao carregar o painel.");
    } finally {
      setAdminRefreshing(false);
    }
  }, []);

  const verPrimeiroAcesso = useCallback(async () => {
    const st = await api.growth.primeiroAcesso().catch(() => null);
    // O atalho "Configuração inicial" do menu aparece mesmo depois de "Fazer depois".
    setConfigPendente(Boolean(st?.pendente));
    let adiado = false;
    try {
      adiado = Boolean(window.sessionStorage.getItem(PRIMEIRO_ACESSO_DEPOIS));
    } catch {
      // ignore
    }
    if (st?.mostrar && !adiado) setPrimeiroAcesso(st);
    setPaChecado(true); // [upstream-esp]
  }, []);

  /** Menu: abre o assistente de novo, concluído ou não. */
  const abrirConfiguracao = useCallback(async () => {
    try {
      window.sessionStorage.removeItem(PRIMEIRO_ACESSO_DEPOIS);
    } catch {
      // ignore
    }
    const st = await api.growth.primeiroAcesso({ reabrir: true }).catch(() => null);
    if (st?.mostrar) setPrimeiroAcesso(st);
  }, []);

  useEffect(() => {
    if (route.kind !== "admin") return;

    let cancelled = false;
    setAuthLoading(true);
    api.auth
      .me()
      .then(async (me) => {
        if (cancelled) return;
        setAuth(me);
        setSessionLocked(Boolean(me.locked)); // [upstream-seg]
        if (me.authenticated && !me.locked) {
          const initialClinic =
            getStoredClinicId() || me.activeClinicId || me.clinics?.[0]?.id || null;
          await loadAdminState(initialClinic);
          void verPrimeiroAcesso();
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAuth({
            authenticated: false,
            user: null,
            needsSetup: false,
            demoAvailable: true,
          });
        }
      })
      .finally(() => {
        if (!cancelled) setAuthLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [route.kind, loadAdminState, verPrimeiroAcesso]);

  const handleAuthenticated = useCallback(
    async (payload: AuthMeResponse) => {
      setAuth(payload);
      setSessionLocked(false); // [upstream-seg]
      const nextClinic = payload.activeClinicId || payload.clinics?.[0]?.id || null;
      await loadAdminState(nextClinic);
      void verPrimeiroAcesso();
    },
    [loadAdminState, verPrimeiroAcesso],
  );

  const handleSelectClinic = useCallback(
    (clinicId: string) => {
      // O atalho "Configuração inicial" é da clínica: confere de novo na troca.
      void loadAdminState(clinicId).then(() => verPrimeiroAcesso());
    },
    [loadAdminState, verPrimeiroAcesso],
  );

  const handleLogout = useCallback(async () => {
    try {
      await api.auth.logout();
    } catch {
      // ignore
    }
    setSessionLocked(false); // [upstream-seg]
    setAdminCtx(null);
    setOverview(null);
    setAuth((prev) => ({
      authenticated: false,
      user: null,
      needsSetup: prev?.needsSetup ?? false,
      demoAvailable: prev?.demoAvailable ?? true,
    }));
  }, []);

  const fecharPrimeiroAcesso = (concluiu: boolean) => {
    setPrimeiroAcesso(null);
    if (concluiu) setConfigPendente(false);
    if (!concluiu) {
      try {
        window.sessionStorage.setItem(PRIMEIRO_ACESSO_DEPOIS, "1");
      } catch {
        // ignore
      }
    }
  };

  // [trilha B] M6: cadastro, verificação de e-mail e redefinição de senha (fora do router principal).
  const contaRota = contaRotaDe(typeof window === "undefined" ? "/" : window.location.pathname);
  if (contaRota) {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <ContaPaginas rota={contaRota} theme={theme} onToggleTheme={toggleTheme} />
      </Suspense>
    );
  }
  // [trilha B] M6-T8: superadmin com shell próprio (login do painel + TOTP).
  if (typeof window !== "undefined" && /^\/superadmin(\/|$)/.test(window.location.pathname)) {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <SuperadminApp theme={theme} onToggleTheme={toggleTheme} />
      </Suspense>
    );
  }
  // [trilha B] M8-T6: na raiz do dominio (marca pulso-host=root no HTML), o site da plataforma.
  if (route.kind === "landing" && ehSiteDaPlataforma()) {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <SitePlataforma />
      </Suspense>
    );
  }
  if (route.kind === "landing") {
    return <ClinicLandingPage slug={route.slug} />;
  }
  if (route.kind === "confirm") {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <ConfirmPage token={route.token} />
      </Suspense>
    );
  }
  if (route.kind === "triage") {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <TriagePage token={route.token} />
      </Suspense>
    );
  }
  if (route.kind === "proposal") {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <ProposalPage token={route.token} />
      </Suspense>
    );
  }
  if (route.kind === "tv") {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <TvPanelPage slug={route.slug} />
      </Suspense>
    );
  }

  if (authLoading || !auth) {
    return (
      <div className="auth-stage">
        <div className="panel" style={{ width: "min(420px, 100%)", alignItems: "center" }}>
          <span className="pulso-brand-mark">
            <PulsoLogo size={22} />
          </span>
          <p className="panel-title">Abrindo o Bio Leitura...</p>
          <p className="panel-sub">Verificando sessão e contexto da clínica ativa.</p>
        </div>
      </div>
    );
  }

  // [trilha B] M6-T9: o acesso de suporte acabou; volta para a plataforma em vez do login da clínica.
  if (!auth.authenticated && (auth as AuthMeResponse & { suporteEncerrado?: boolean }).suporteEncerrado) {
    return <SuporteEncerrado theme={theme} onToggleTheme={toggleTheme} />;
  }
  if (!auth.authenticated || !auth.user) {
    return (
      <AuthGate
        needsSetup={auth.needsSetup}
        setupTokenRequired={Boolean(auth.setupTokenRequired)}
        demoAvailable={auth.demoAvailable}
        signupOpen={Boolean((auth as AuthMeConta).signupOpen)}
        passwordResetAvailable={Boolean((auth as AuthMeConta).passwordResetAvailable)}
        theme={theme}
        onToggleTheme={toggleTheme}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  // [upstream-seg] sessão bloqueada: nada do painel aparece até a senha (e o código, com 2FA).
  if (sessionLocked) {
    return (
      <SessionLockOverlay
        user={adminCtx?.user || auth.user}
        clinicName={adminCtx?.clinic?.name || auth.clinics?.[0]?.name}
        onUnlocked={() => {
          setSessionLocked(false);
          const guardada = getStoredClinicId();
          const proxima = adminCtx?.clinic?.id || (guardada && auth.clinics?.some((c) => c.id === guardada) ? guardada : null) || auth.activeClinicId || auth.clinics?.[0]?.id || null;
          void loadAdminState(proxima);
        }}
        onLogout={() => void handleLogout()}
      />
    );
  }

  const badges: AdminShellBadges = {
    riskCount: overview?.immediateActions?.length || 0,
    // Só o que pede ação na clínica (código revogado, preço caiu, regra mudou).
    susChangesCount: overview?.susClinicAlerts || 0,
  };

  const refreshActive = () => {
    if (adminCtx?.clinic?.id) void loadAdminState(adminCtx.clinic.id);
  };

  return (
    <AdminShell
      section={route.section}
      user={adminCtx?.user || auth.user}
      clinic={adminCtx?.clinic || auth.clinics?.[0] || null}
      clinics={adminCtx?.clinics || auth.clinics || []}
      space={space}
      accesses={accesses}
      onSpaceChange={changeSpace}
      onAbrirConfiguracao={accesses.includes("gestao") ? () => void abrirConfiguracao() : undefined}
      configuracaoPendente={configPendente}
      theme={theme}
      badges={badges}
      onSelectClinic={handleSelectClinic}
      onToggleTheme={toggleTheme}
      onLogout={handleLogout}
    >
      {verComo && verComo.clinicId === adminCtx?.clinic?.id && (
        <div className="ver-como-bar" role="status">
          <Eye size={16} aria-hidden="true" />
          <span>
            <strong>Modo visitante:</strong> você está vendo o Bio Leitura como <strong>{SPACES[verComo.access].label}</strong>. Só para ver, nada é gravado.
          </span>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => {
              stopVerComo();
              window.location.assign("/admin/configuracoes#acessos");
            }}
          >
            Sair do modo visitante
          </button>
        </div>
      )}
      <AvisoEmailNaoConfirmado user={auth.user} />
      <FaixaSuporte impersonation={(auth as AuthMeResponse & { impersonation?: Impersonacao }).impersonation} />
      <FaixaCobranca clinicId={adminCtx?.clinic?.id} />
      <AvisoDoisFatores clinic={adminCtx?.clinic} user={adminCtx?.user || auth.user} accesses={accesses} />
      {adminError && (
        <div className="auth-error" role="alert">
          {adminError}
        </div>
      )}

      {adminCtx ? (
        <Suspense fallback={<ModuleFallback />}>
          {route.section === "dashboard" && (
            <AdminDashboard
              ctx={adminCtx}
              overview={overview}
              refreshing={adminRefreshing}
              onRefresh={refreshActive}
            />
          )}
          {route.section === "agenda" && (
            <AdminAgenda
              ctx={adminCtx}
              onRefreshGlobal={refreshActive}
              initialProfessionalId={space === "profissional" ? professionalIdOf(adminCtx.clinics, adminCtx.clinic?.id) : null}
              consultorio={space === "profissional" || space === "enfermagem"}
            />
          )}
          {route.section === "crm" && (
            <AdminCrm context={adminCtx} onRefreshContext={refreshActive} />
          )}
          {route.section === "radar" && (
            <AdminRadar context={adminCtx} onRefreshContext={refreshActive} />
          )}
          {route.section === "sus" && <AdminSusRadar context={adminCtx} />}
          {route.section === "bpa" && <AdminBpa context={adminCtx} /> /* [upstream-sus] */}
          {route.section === "financeiro" && (
            <AdminFinance context={adminCtx} onRefreshContext={refreshActive} />
          )}
          {route.section === "site" && (
            <AdminSiteStudio context={adminCtx} onRefreshContext={refreshActive} />
          )}
          {route.section === "agencia" && (
            <AdminAgency
              context={adminCtx}
              onSelectClinic={handleSelectClinic}
              onRefreshContext={refreshActive}
            />
          )}
          {route.section === "pacientes" && (
            <AdminPacientes key={route.id || "lista"} context={adminCtx} onRefreshContext={refreshActive} initialOpenId={route.id || null} />
          )}
          {route.section === "consulta" && <ConsultaSus code={route.id} />}
          {route.section === "conta" && <MinhaConta />}
          {route.section === "perfil" && <MeuPerfil theme={theme} onToggleTheme={toggleTheme} onSaved={refreshActive} />}
          {route.section === "conversas" && <AdminConversas context={adminCtx} />}
          {route.section === "configuracoes" && <AdminConexoes context={adminCtx} />}
          {route.section === "ia" && <AdminIa />}
          {route.section === "servicos" && <AdminServicos context={adminCtx} />}
          {route.section === "relatorios" && <AdminRelatorios context={adminCtx} />}
          {route.section === "contratos" && <AdminContratos context={adminCtx} soPaciente={space === "recepcao"} />}
          {route.section === "atendimentos" && <AdminAtendimentos context={adminCtx} space={space} accesses={accesses} />}
        </Suspense>
      ) : (
        <div className="panel">
          <p className="panel-title">Carregando clínica ativa...</p>
          <p className="panel-sub">Sincronizando equipe, agenda, financeiro e inteligência SUS.</p>
        </div>
      )}

      {primeiroAcesso?.mostrar && (
        <PrimeiroAcesso
          status={primeiroAcesso}
          onTrocarClinica={async (id) => {
            await loadAdminState(id);
            const me = await api.auth.me().catch(() => null);
            if (me) setAuth(me);
          }}
          onFechar={fecharPrimeiroAcesso}
        />
      )}
      {/* [upstream-esp] Novidades da versao: uma vez por versao, ou pelo botao da barra */}
      <NovidadesPortao
        // Suporte da plataforma dentro da clinica nao recebe a tela sozinha (so pelo botao).
        userId={(auth as AuthMeResponse & { impersonation?: unknown }).impersonation ? "" : adminCtx?.user?.id || auth.user?.id || ""}
        nome={adminCtx?.user?.name || auth.user?.name || ""}
        accesses={accesses}
        primeiroAcessoAberto={Boolean(primeiroAcesso?.mostrar)}
        primeiroAcessoChecado={paChecado}
      />
    </AdminShell>
  );
};
