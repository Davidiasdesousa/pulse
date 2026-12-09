import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ClinicStat, type ClinicTone } from "../components/ClinicStat";
import type { ClinicIconName } from "../lib/clinic-icons";

const DIFF_ICON: Record<string, [ClinicIconName, ClinicTone]> = {
  priceUp: ["trendUp", "menta"],
  revogados: ["xCircle", "ambar"],
  novos: ["sparkle", "azul"],
  priceDown: ["trendDown", "rosa"],
  ruleChanges: ["scales", "lilas"],
};
import {
  AlertTriangle,
  Building2,
  Calculator,
  CheckCircle2,
  Download,
  Landmark,
  Link2,
  MapPin,
  Printer,
  Search,
  ShieldAlert,
  ShieldCheck,
  Stethoscope,
  Trash2,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";
import {
  api,
  ApiError,
  formatCompetencia,
  formatCurrency,
  type AdminContextResponse,
  type SusClinicRadar,
  type SusClinicService,
  type SusClinicStatus,
} from "../lib/api";
import { SigtapPicker } from "../components/SigtapPicker";
import { navigate } from "../lib/router"; // [upstream-sus]
import { buildExecutiveReportHtml } from "../lib/relatorio-executivo";
import { openHtmlPrintWindow } from "../lib/a4-print";
import { sincronizarSus } from "../lib/sus-sync";
import "../styles/sus-radar.css";

type SusTab = "meus" | "diff" | "validator" | "simulator" | "municipios";

const STATUS_INFO: Record<SusClinicStatus, { label: string; tone: "ok" | "warn" | "err" | "info" | "neutral" }> = {
  ok: { label: "Sem mudança", tone: "neutral" },
  subiu: { label: "Preço subiu", tone: "ok" },
  caiu: { label: "Preço caiu", tone: "warn" },
  regra: { label: "Regra mudou", tone: "warn" },
  novo: { label: "Novo na tabela", tone: "info" },
  revogado: { label: "Saiu da tabela", tone: "err" },
  nao_encontrado: { label: "Código não existe", tone: "err" },
  sem_codigo: { label: "Sem código SUS", tone: "neutral" },
  sem_base: { label: "Tabela não baixada", tone: "neutral" },
};

const pctLabel = (pct: number | null | undefined) =>
  typeof pct === "number" && pct !== 0 ? `${pct > 0 ? "+" : ""}${pct.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%` : "";

/** O que o dono precisa fazer com cada alerta, em uma frase. */
function alertText(s: SusClinicService, radar: SusClinicRadar): string {
  if (s.status === "revogado")
    return `O código ${s.sigtapCodeFormatted} saiu da tabela do SUS (última vez em ${s.lastSeenLabel}). Faturar com ele dá glosa: troque o código.`;
  if (s.status === "nao_encontrado") return `O código ${s.sigtapCodeFormatted} não existe na tabela do SUS. Confira e troque.`;
  if (s.status === "caiu")
    return `O SUS passou a pagar ${formatCurrency(s.susCents)} (era ${formatCurrency(s.prevCents)}, ${pctLabel(s.pct)}) em ${radar.competenciaLabel}.`;
  if (s.status === "regra") return `Mudou a regra em ${radar.competenciaLabel}: ${s.changes.join("; ")}.`;
  return "";
}
type DiffBucket = "novos" | "revogados" | "priceUp" | "priceDown" | "ruleChanges";

interface SusCompetenciaItem {
  code: string;
  label: string;
}

interface SusStatusReal {
  indexed?: boolean;
  latestCompetencia?: string;
  previousCompetencia?: string;
  competencias?: SusCompetenciaItem[];
  counts?: {
    procedimentosAtual?: number;
    procedimentosTotal?: number;
    cids?: number;
    cbos?: number;
    municipios?: number;
  };
}

interface SusDiffItemReal {
  codigo: string;
  codigoFormatado?: string;
  descricao?: string;
  grupoLabel?: string;
  financiamentoLabel?: string;
  valorTotalCents?: number;
  valorAmbCents?: number;
  oldCents?: number;
  newCents?: number;
  diffCents?: number;
  pctChange?: number | null;
  alert?: string;
  changes?: string[];
}

interface SusDiffReal {
  from: string;
  to: string;
  summary?: {
    novosCount?: number;
    revogadosCount?: number;
    priceUpCount?: number;
    priceDownCount?: number;
    ruleChangesCount?: number;
    maxIncreasePct?: number;
  };
  novos?: SusDiffItemReal[];
  revogados?: SusDiffItemReal[];
  reajustes?: { altas?: SusDiffItemReal[]; quedas?: SusDiffItemReal[] };
  mudancasRegras?: SusDiffItemReal[];
}

interface SusValidateReal {
  verdict: string;
  riskScore?: number;
  estimatedValueCents?: number;
  procedure?: {
    codigo: string;
    codigoFormatado?: string;
    descricao?: string;
    valorTotalCents?: number;
    sexoLabel?: string;
    idadeMin?: number;
    idadeMax?: number;
  } | null;
  checks?: Array<{
    code?: string;
    rule?: string;
    status: "ok" | "warn" | "error" | "fail";
    title?: string;
    message?: string;
    detail?: string;
  }>;
}

interface SusSimulateReal {
  competencia?: string;
  totals?: {
    procedimentosCount?: number;
    totalUnidadesMes?: number;
    monthlySus1xCents?: number;
    monthlyCustomCents?: number;
    annualCustomCents?: number;
    monthlyNetCents?: number;
  };
  items?: Array<{
    codigo: string;
    codigoFormatado?: string;
    descricao?: string;
    quantidadeMensal?: number;
    unitSusCents?: number;
    unitCustomCents?: number;
    subtotalSusMonthlyCents?: number;
    subtotalCustomMonthlyCents?: number;
  }>;
}

interface MunicipioItem {
  codigoIbge: string;
  uf: string;
  nome: string;
  condicao: string;
  condicaoLabel?: string;
  tetoPabCents: number;
}

interface BasketItem {
  codigo: string;
  descricao: string;
  valorUnitCents: number;
  qtyMonthly: number;
}

export const AdminSusRadar: React.FC<{
  context: AdminContextResponse | null;
}> = ({ context }) => {
  const [tab, setTab] = useState<SusTab>("meus");
  const [radar, setRadar] = useState<SusClinicRadar | null>(null);
  const [radarErr, setRadarErr] = useState("");
  const [linking, setLinking] = useState<SusClinicService | null>(null);
  const [linkMsg, setLinkMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [onlyMine, setOnlyMine] = useState(false);
  const [status, setStatus] = useState<SusStatusReal | null>(null);
  const [fromComp, setFromComp] = useState("202610");
  const [toComp, setToComp] = useState("202611");
  const [diff, setDiff] = useState<SusDiffReal | null>(null);
  const [diffBucket, setDiffBucket] = useState<DiffBucket>("priceUp");
  const [diffSearch, setDiffSearch] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState("");
  const [loadingDiff, setLoadingDiff] = useState(false);

  // Validator state
  const [valProc, setValProc] = useState("0301010072");
  const [valCbo, setValCbo] = useState("225125");
  const [valCid, setValCid] = useState("I10");
  const [valAge, setValAge] = useState("45");
  const [valSex, setValSex] = useState<"M" | "F">("F");
  const [valResult, setValResult] = useState<SusValidateReal | null>(null);
  const [valBusy, setValBusy] = useState(false);

  // Simulator state
  const [simSearch, setSimSearch] = useState("");
  const [simMatches, setSimMatches] = useState<
    Array<{ codigo: string; codigoFormatado: string; descricao: string; valorTotalCents: number }>
  >([]);
  const [basket, setBasket] = useState<BasketItem[]>([
    {
      codigo: "0301010072",
      descricao: "CONSULTA MEDICA EM ATENCAO ESPECIALIZADA",
      valorUnitCents: 1000,
      qtyMonthly: 320,
    },
    {
      codigo: "0211020036",
      descricao: "ELETROCARDIOGRAMA",
      valorUnitCents: 515,
      qtyMonthly: 180,
    },
  ]);
  const [multiplier, setMultiplier] = useState("2");
  const [municipalityName, setMunicipalityName] = useState(
    "Prefeitura Municipal (Edital Credenciamento)",
  );
  const [simResult, setSimResult] = useState<SusSimulateReal | null>(null);
  const [simBusy, setSimBusy] = useState(false);

  // Municipios state
  const [munQuery, setMunQuery] = useState("");
  const [munUf, setMunUf] = useState("SP");
  const [munSort, setMunSort] = useState("teto_desc");
  const [munData, setMunData] = useState<{ total: number; items: MunicipioItem[] } | null>(null);
  const [loadingMun, setLoadingMun] = useState(false);

  const loadStatusAndDiff = useCallback(async (f?: string, t?: string, q?: string) => {
    setLoadingDiff(true);
    try {
      const st = (await api.sus.getStatus()) as unknown as SusStatusReal;
      setStatus(st);
      const useFrom = f || st.previousCompetencia || "202610";
      const useTo = t || st.latestCompetencia || "202611";
      setFromComp(useFrom);
      setToComp(useTo);
      const d = (await api.sus.getDiff({
        from: useFrom,
        to: useTo,
        q: q || undefined,
        limit: 80,
      })) as unknown as SusDiffReal;
      setDiff(d);
    } finally {
      setLoadingDiff(false);
    }
  }, []);

  useEffect(() => {
    loadStatusAndDiff();
  }, [loadStatusAndDiff]);

  const loadRadar = useCallback(async () => {
    try {
      setRadar(await api.sus.clinic());
      setRadarErr("");
    } catch (e) {
      setRadarErr(e instanceof ApiError ? e.message : "Não foi possível ler a tabela do SUS.");
    }
  }, []);

  useEffect(() => {
    void loadRadar();
  }, [loadRadar, context?.clinic?.id]);

  const linked = useMemo(() => (radar?.services || []).filter((x) => x.sigtapCode), [radar]);
  const myCodes = useMemo(() => new Set(linked.map((x) => x.sigtapCode)), [linked]);
  const alerts = useMemo(() => linked.filter((x) => ["revogado", "nao_encontrado", "caiu", "regra"].includes(x.status)), [linked]);

  // Com serviços ligados ao SUS, as ferramentas já começam com eles.
  useEffect(() => {
    const usable = linked.filter((x) => x.susCents > 0);
    if (!usable.length) return;
    setValProc((v) => (v === "0301010072" ? usable[0].sigtapCode : v));
  }, [linked]);

  const fillBasketWithMyServices = () => {
    const usable = linked.filter((x) => x.susCents > 0);
    setBasket(
      usable.map((x) => ({
        codigo: x.sigtapCode,
        descricao: x.procName || x.sigtapName || x.name,
        valorUnitCents: x.susCents,
        qtyMonthly: Math.max(x.doneLast30, 10),
      })),
    );
    setSimResult(null);
  };

  async function saveLink(svc: SusClinicService, code: string, name: string) {
    try {
      await api.growth.updateService(svc.serviceId, { sigtapCode: code, sigtapName: name });
      setLinkMsg({ kind: "ok", text: code ? `${svc.name} ligado ao código do SUS.` : `${svc.name} ficou sem código do SUS.` });
      setLinking(null);
      await loadRadar();
    } catch (e) {
      setLinkMsg({ kind: "err", text: e instanceof ApiError ? e.message : "Não foi possível salvar o código." });
    }
  }

  const handleSyncFtp = async () => {
    setSyncing(true);
    setSyncMsg("");
    try {
      // O worker baixa e indexa (pode levar minutos); a tela acompanha o job.
      const res = await sincronizarSus({ source: "auto" });
      setSyncMsg(
        String(
          res.message ||
            `Base DATASUS sincronizada (${String(res.competenciaLabel || "competência mais recente")}).`,
        ),
      );
      await loadStatusAndDiff(fromComp, toComp, diffSearch);
      await loadRadar();
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : "Erro ao sincronizar pacote DATASUS.");
    } finally {
      setSyncing(false);
    }
  };

  const handleValidate = async (e: React.FormEvent) => {
    e.preventDefault();
    setValBusy(true);
    try {
      const res = (await api.sus.validate({
        codigo: valProc.replace(/\D/g, ""),
        cbo: valCbo.trim() || undefined,
        cid: valCid.trim().toUpperCase() || undefined,
        idade: Number(valAge) || undefined,
        sexo: valSex,
        competencia: toComp,
      })) as unknown as SusValidateReal;
      setValResult(res);
    } finally {
      setValBusy(false);
    }
  };

  useEffect(() => {
    const q = simSearch.trim();
    if (q.length < 2) {
      setSimMatches([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const res = (await api.sus.search({
          q,
          type: "sigtap",
          competencia: toComp,
          limit: 8,
        })) as unknown as {
          procedures?: Array<Record<string, unknown>>;
          sigtap?: Array<Record<string, unknown>>;
        };
        const rows = res.procedures || res.sigtap || [];
        setSimMatches(
          rows.map((r) => ({
            codigo: String(r.codigo || ""),
            codigoFormatado: String(r.codigoFormatado || r.codigo || ""),
            descricao: String(r.descricao || ""),
            valorTotalCents: Number(r.valorTotalCents || r.valorAmbCents || 0),
          })),
        );
      } catch {
        setSimMatches([]);
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [simSearch, toComp]);

  const handleSimulate = async () => {
    if (basket.length === 0) return;
    setSimBusy(true);
    try {
      const payload = {
        competencia: toComp,
        customMultiplier: parseFloat(multiplier) || 1,
        multiplicadorTabela: parseFloat(multiplier) || 1,
        items: basket.map((b) => ({ codigo: b.codigo, quantidadeMensal: b.qtyMonthly })),
      };
      const res = (await api.sus.simulate(payload)) as unknown as SusSimulateReal;
      setSimResult(res);
    } finally {
      setSimBusy(false);
    }
  };

  /** Proposta para a prefeitura no mesmo modelo do Relatório Executivo (zapflow). */
  const printProposal = () => {
    if (!simResult) return;
    const t = simResult.totals || {};
    const items = simResult.items || [];
    const mult = multiplier.replace(".", ",");
    const html = buildExecutiveReportHtml({
      workspaceName: context?.clinic?.name || "Clínica",
      reportTitle: "Proposta de Credenciamento SUS",
      subtitle: `Proposta técnica e financeira para ${municipalityName}, com valores da tabela SIGTAP do SUS.`,
      periodLabel: `Tabela SIGTAP ${formatCompetencia(simResult.competencia || toComp)}`,
      sections: [
        {
          kicker: "Proposta",
          title: "Valores e capacidade por mês",
          kpis: [
            { label: "Valor por mês", value: formatCurrency(t.monthlyCustomCents || 0), sub: `${mult}× a tabela SUS` },
            { label: "Valor em 12 meses", value: formatCurrency(t.annualCustomCents || 0), sub: "Contrato de um ano" },
            { label: "Procedimentos", value: String(t.procedimentosCount ?? items.length), sub: "Tipos oferecidos" },
            { label: "Atendimentos por mês", value: (t.totalUnidadesMes || items.reduce((n, i) => n + (i.quantidadeMensal || 0), 0)).toLocaleString("pt-BR"), sub: "Capacidade ofertada" },
          ],
          bars: {
            title: "Valor por procedimento (mês)",
            items: items.slice(0, 8).map((i) => ({
              label: (i.descricao || i.codigo).slice(0, 28),
              value: i.subtotalCustomMonthlyCents || 0,
              formatted: formatCurrency(i.subtotalCustomMonthlyCents || 0),
            })),
          },
          table: {
            title: "Procedimentos ofertados",
            columns: ["Código SUS", "Procedimento", "Qtd/mês", "Tabela SUS (un.)", "Proposta (un.)", "Valor/mês"],
            rows: items.map((i) => [
              i.codigoFormatado || i.codigo,
              i.descricao || "",
              String(i.quantidadeMensal || 0),
              formatCurrency(i.unitSusCents || 0),
              formatCurrency(i.unitCustomCents || 0),
              formatCurrency(i.subtotalCustomMonthlyCents || 0),
            ]),
          },
          insights: [
            `${context?.clinic?.name || "A clínica"} oferece ${(t.totalUnidadesMes || 0).toLocaleString("pt-BR")} atendimentos por mês em ${items.length} procedimento(s).`,
            `Valor proposto: ${mult}× a tabela SIGTAP do SUS, ${formatCurrency(t.monthlyCustomCents || 0)} por mês.`,
            "Os valores seguem a tabela oficial do SUS (DATASUS) da competência indicada.",
          ],
        },
      ],
    });
    if (!openHtmlPrintWindow(html)) setSyncMsg("O navegador bloqueou a janela da proposta. Libere janelas deste site e tente de novo.");
  };

  const loadMunicipios = useCallback(async () => {
    setLoadingMun(true);
    try {
      const res = (await api.sus.listMunicipios({
        q: munQuery.trim() || undefined,
        uf: munUf || undefined,
        sort: munSort,
        limit: 40,
      })) as unknown as { total: number; items: MunicipioItem[] };
      setMunData(res);
    } finally {
      setLoadingMun(false);
    }
  }, [munQuery, munUf, munSort]);

  useEffect(() => {
    if (tab === "municipios") loadMunicipios();
  }, [tab, loadMunicipios]);

  const activeDiffItems: SusDiffItemReal[] = !diff
    ? []
    : diffBucket === "priceUp"
      ? diff.reajustes?.altas || []
      : diffBucket === "priceDown"
        ? diff.reajustes?.quedas || []
        : diffBucket === "ruleChanges"
          ? diff.mudancasRegras || []
          : diff[diffBucket] || [];
  const shownDiffItems = onlyMine ? activeDiffItems.filter((it) => myCodes.has(it.codigo)) : activeDiffItems;

  const isApproved = valResult?.verdict === "APROVADO";

  return (
    <div style={{ display: "grid", gap: 20 }}>
      <div className="page-head">
        <div className="page-head-copy">
          <h1 className="page-title">Radar SUS</h1>
          <p className="page-sub">
            Quanto o SUS paga pelos serviços da clínica, o que mudou na tabela e o que dá glosa.
            {radar?.competenciaLabel ? ` Tabela de ${radar.competenciaLabel}.` : ""}
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-secondary" disabled={syncing} onClick={handleSyncFtp}>
            <Download size={15} />
            {syncing ? "Buscando no DATASUS..." : "Atualizar tabela do SUS"}
          </button>
        </div>
      </div>

      {syncMsg && (
        <div className="p360-feedback-ok" role="status">
          {syncMsg}
        </div>
      )}

      <div className="seg-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "meus"}
          className={`seg-tab${tab === "meus" ? " is-active" : ""}`}
          onClick={() => setTab("meus")}
        >
          <Stethoscope size={15} /> Meus serviços {alerts.length > 0 && <span className="sr-tab-count">{alerts.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "diff"}
          className={`seg-tab${tab === "diff" ? " is-active" : ""}`}
          onClick={() => setTab("diff")}
        >
          <TrendingUp size={15} /> O que mudou no SUS
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "validator"}
          className={`seg-tab${tab === "validator" ? " is-active" : ""}`}
          onClick={() => setTab("validator")}
        >
          <ShieldCheck size={15} /> Conferir antes de faturar
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "simulator"}
          className={`seg-tab${tab === "simulator" ? " is-active" : ""}`}
          onClick={() => setTab("simulator")}
        >
          <Calculator size={15} /> Simular edital
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "municipios"}
          className={`seg-tab${tab === "municipios" ? " is-active" : ""}`}
          onClick={() => setTab("municipios")}
        >
          <MapPin size={15} /> Municípios
        </button>
      </div>

      {tab === "meus" && (
        <div className="sr-page">
          {radarErr && <p className="sr-notice is-err">{radarErr}</p>}
          {linkMsg && (
            <p className={`sr-notice ${linkMsg.kind === "ok" ? "is-ok" : "is-err"}`} role="status">
              {linkMsg.text}
              <button type="button" aria-label="Fechar aviso" onClick={() => setLinkMsg(null)}>
                <X size={14} />
              </button>
            </p>
          )}
          {!radar ? (
            !radarErr && <div className="empty-state">Lendo a tabela do SUS…</div>
          ) : !radar.indexed ? (
            <div className="empty-state">
              <div className="empty-state-title">A tabela do SUS ainda não foi baixada</div>
              <p className="empty-state-desc">Clique em "Atualizar tabela do SUS" para buscar a tabela oficial no DATASUS.</p>
            </div>
          ) : (
            <>
              <div className="sr-kpis">
                <ClinicStat
                  icon="stethoscope"
                  tone="azul"
                  label="Serviços com código SUS"
                  value={radar.summary.linked}
                  total={radar.summary.services}
                  ring={radar.summary.services ? radar.summary.linked / radar.summary.services : 0}
                  ringLabel={radar.summary.services ? `${Math.round((radar.summary.linked / radar.summary.services) * 100)}%` : "0%"}
                  sub={radar.summary.unlinked ? `${radar.summary.unlinked} sem código: ligue abaixo` : "Todos ligados"}
                />
                <ClinicStat
                  icon={radar.summary.alerts ? "warningCircle" : "sealCheck"}
                  tone={radar.summary.alerts ? "ambar" : "menta"}
                  label="Pedem atenção"
                  value={radar.summary.alerts}
                  sub={radar.summary.alerts ? "Código fora da tabela, preço caiu ou regra mudou" : "Nada a fazer agora"}
                />
                <ClinicStat
                  icon="trendUp"
                  tone="menta"
                  label="Preço SUS subiu"
                  value={radar.summary.priceUp}
                  sub={radar.previousLabel ? `${radar.previousLabel} → ${radar.competenciaLabel}` : radar.competenciaLabel}
                />
                <ClinicStat
                  icon="buildings"
                  tone="lilas"
                  label="Contratos com prefeitura"
                  value={radar.summary.prefeituraContracts}
                  sub="Ativos ou em rascunho, em Contratos"
                />
              </div>

              {alerts.length > 0 && (
                <section className="sr-alerts" aria-label="Pedem atenção">
                  {alerts.map((a) => (
                    <div key={a.serviceId} className={`sr-alert is-${STATUS_INFO[a.status].tone}`}>
                      <AlertTriangle size={17} aria-hidden="true" />
                      <div>
                        <strong>{a.name}</strong>
                        <p>{alertText(a, radar)}</p>
                      </div>
                      {(a.status === "revogado" || a.status === "nao_encontrado") && (
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setLinking(a)}>
                          Trocar código
                        </button>
                      )}
                    </div>
                  ))}
                </section>
              )}

              <div className="data-table-wrap">
                <table className="data-table sr-table">
                  <thead>
                    <tr>
                      <th>Serviço</th>
                      <th className="is-right">Particular</th>
                      <th className="is-right">SUS paga</th>
                      <th>Situação</th>
                      <th>Regras do SUS</th>
                      <th className="is-right">Feitos em 30 dias</th>
                      <th aria-label="Ações" />
                    </tr>
                  </thead>
                  <tbody>
                    {radar.services.map((x) => {
                      const info = STATUS_INFO[x.status];
                      return (
                        <tr key={x.serviceId}>
                          <td>
                            <div className="data-table-title">{x.name}</div>
                            <div className="data-table-sub">
                              {x.sigtapCode ? (
                                <>
                                  <span className="mono">{x.sigtapCodeFormatted}</span> · {x.procName || x.sigtapName}
                                </>
                              ) : (
                                "Sem código do SUS"
                              )}
                            </div>
                          </td>
                          <td className="mono is-right">{formatCurrency(x.priceCents)}</td>
                          <td className="mono is-right">
                            {x.susCents > 0 ? (
                              <>
                                <strong>{formatCurrency(x.susCents)}</strong>
                                {x.susVsPricePct != null && <small className="sr-sub">{x.susVsPricePct.toLocaleString("pt-BR")}% do particular</small>}
                              </>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>
                            <span className={`badge badge-${info.tone === "err" ? "err" : info.tone === "warn" ? "warn" : info.tone === "ok" ? "ok" : info.tone === "info" ? "info" : "neutral"}`}>
                              {x.status === "subiu" ? <TrendingUp size={12} /> : x.status === "caiu" ? <TrendingDown size={12} /> : null}
                              {info.label}
                              {(x.status === "subiu" || x.status === "caiu") && pctLabel(x.pct) ? ` ${pctLabel(x.pct)}` : ""}
                            </span>
                            {x.history.length > 1 && x.history.some((h) => h.cents !== x.susCents) && (
                              <small className="sr-sub">
                                {x.history
                                  .filter((h, i, all) => i === 0 || h.cents !== all[i - 1].cents)
                                  .map((h) => `${h.cents == null ? "—" : formatCurrency(h.cents)} (${h.label})`)
                                  .join(" → ")}
                              </small>
                            )}
                          </td>
                          <td>
                            {x.rules.length ? (
                              <ul className="sr-rules">
                                {x.rules.map((r) => (
                                  <li key={r}>{r}</li>
                                ))}
                              </ul>
                            ) : (
                              <span className="sr-sub">{x.sigtapCode && x.susCents > 0 ? "Sem restrição" : ""}</span>
                            )}
                          </td>
                          <td className="mono is-right">{x.doneLast30}</td>
                          <td className="is-right">
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setLinking(x)}>
                              <Link2 size={14} /> {x.sigtapCode ? "Trocar" : "Ligar ao SUS"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {radar.services.length === 0 && (
                      <tr>
                        <td colSpan={7} className="sr-empty">Nenhum serviço ativo. Cadastre em Serviços.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <section className="sr-section">
                <h2 className="sr-h2">
                  <Building2 size={16} aria-hidden="true" /> Contratos com prefeitura e convênio × tabela SUS
                </h2>
                {radar.contracts.length === 0 ? (
                  <p className="sr-sub">
                    Nenhum contrato com prefeitura ou convênio. Crie em Contratos → Convênios e prefeituras para comparar o valor do contrato com a
                    tabela do SUS.
                  </p>
                ) : (
                  radar.contracts.map((c) => (
                    <div key={c.id} className="data-table-wrap">
                      <div className="sr-contract-head">
                        <strong>{c.clientName}</strong>
                        <span className="sr-sub">
                          {c.number} · {c.title} · {c.status === "ativo" ? "Ativo" : "Rascunho"}
                          {c.monthlyCapCents > 0 ? ` · teto ${formatCurrency(c.monthlyCapCents)}/mês` : ""}
                        </span>
                      </div>
                      <table className="data-table sr-table">
                        <thead>
                          <tr>
                            <th>Serviço</th>
                            <th className="is-right">Contrato paga</th>
                            <th className="is-right">SUS paga</th>
                            <th className="is-right">Vezes a tabela</th>
                            <th>Situação</th>
                          </tr>
                        </thead>
                        <tbody>
                          {c.items.map((it, i) => (
                            <tr key={`${c.id}-${i}`}>
                              <td>
                                <div className="data-table-title">{it.name}</div>
                                <div className="data-table-sub">{it.sigtapCode ? it.procName || it.sigtapCode : "Sem código do SUS"}</div>
                              </td>
                              <td className="mono is-right">{formatCurrency(it.unitCents)}</td>
                              <td className="mono is-right">{it.susCents > 0 ? formatCurrency(it.susCents) : "—"}</td>
                              <td className="mono is-right">
                                {it.multiplier != null ? (
                                  <strong className={it.multiplier < 1 ? "sr-low" : ""}>{it.multiplier.toLocaleString("pt-BR")}×</strong>
                                ) : (
                                  "—"
                                )}
                              </td>
                              <td>
                                <span className={`badge badge-${STATUS_INFO[it.status].tone === "err" ? "err" : STATUS_INFO[it.status].tone === "warn" ? "warn" : "neutral"}`}>
                                  {STATUS_INFO[it.status].label}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))
                )}
              </section>
            </>
          )}
        </div>
      )}

      {tab === "diff" && (
        <div style={{ display: "grid", gap: 16 }}>
          <div className="filter-bar">
            <div className="filter-field">
              <label className="field-label">Tabela de</label>
              <select
                className="select mono"
                value={fromComp}
                onChange={(e) => {
                  setFromComp(e.target.value);
                  loadStatusAndDiff(e.target.value, toComp, diffSearch);
                }}
              >
                {(status?.competencias || []).map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="filter-field">
              <label className="field-label">Comparar com</label>
              <select
                className="select mono"
                value={toComp}
                onChange={(e) => {
                  setToComp(e.target.value);
                  loadStatusAndDiff(fromComp, e.target.value, diffSearch);
                }}
              >
                {(status?.competencias || []).map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="filter-field is-grow">
              <label className="field-label">Filtrar código ou descrição</label>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  className="input"
                  placeholder="Ex: ressonância, quimioterapia, 0205..."
                  value={diffSearch}
                  onChange={(e) => setDiffSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") loadStatusAndDiff(fromComp, toComp, diffSearch);
                  }}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => loadStatusAndDiff(fromComp, toComp, diffSearch)}
                  aria-label="Filtrar procedimentos"
                >
                  <Search size={15} />
                </button>
              </div>
            </div>
            <label className="sr-check">
              <input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} disabled={myCodes.size === 0} />
              Só os meus serviços
            </label>
          </div>

          <div className="kpi-strip-5">
            {[
              {
                key: "priceUp" as DiffBucket,
                label: "Preço subiu",
                count: diff?.summary?.priceUpCount || 0,
                hint: diff?.summary?.maxIncreasePct
                  ? `Até +${diff.summary.maxIncreasePct.toFixed(0)}%`
                  : "Reajuste positivo",
                toneClass: "is-ok",
              },
              {
                key: "revogados" as DiffBucket,
                label: "Saíram da tabela",
                count: diff?.summary?.revogadosCount || 0,
                hint: "Faturar dá glosa",
                toneClass: "is-err",
              },
              {
                key: "novos" as DiffBucket,
                label: "Novos no SUS",
                count: diff?.summary?.novosCount || 0,
                hint: "Procedimentos novos",
                toneClass: "",
              },
              {
                key: "priceDown" as DiffBucket,
                label: "Preço caiu",
                count: diff?.summary?.priceDownCount || 0,
                hint: "SUS paga menos",
                toneClass: "is-warn",
              },
              {
                key: "ruleChanges" as DiffBucket,
                label: "Regra mudou",
                count: diff?.summary?.ruleChangesCount || 0,
                hint: "Idade / Sexo / Qtd",
                toneClass: "",
              },
            ].map((b) => (
              <ClinicStat
                key={b.key}
                icon={DIFF_ICON[b.key]?.[0] || "chartUp"}
                tone={DIFF_ICON[b.key]?.[1] || "azul"}
                label={b.label}
                value={b.count}
                sub={b.hint}
                active={diffBucket === b.key}
                onClick={() => setDiffBucket(b.key)}
              />
            ))}
          </div>

          <div className="data-table-wrap">
            {loadingDiff ? (
              <div className="empty-state">Comparando as tabelas...</div>
            ) : shownDiffItems.length === 0 ? (
              <div className="empty-state">
                {onlyMine ? "Nenhum dos seus serviços mudou nesta parte da tabela." : "Nenhum procedimento encontrado neste filtro."}
              </div>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Código SUS</th>
                    <th>Procedimento</th>
                    <th className="is-right">Anterior</th>
                    <th className="is-right">Atual</th>
                    <th className="is-right">Variação</th>
                  </tr>
                </thead>
                <tbody>
                  {shownDiffItems.map((it) => {
                    const prevVal = Number(it.oldCents ?? it.valorTotalCents ?? 0);
                    const curVal = Number(it.newCents ?? it.valorTotalCents ?? it.valorAmbCents ?? 0);
                    const pct = typeof it.pctChange === "number" ? it.pctChange : null;
                    return (
                      <tr key={it.codigo}>
                        <td className="mono" style={{ whiteSpace: "nowrap", fontWeight: 600 }}>
                          {it.codigoFormatado || it.codigo}
                        </td>
                        <td>
                          <div className="data-table-title">
                            {it.descricao || "Procedimento SIGTAP"}
                            {myCodes.has(it.codigo) && <span className="badge badge-info sr-mine">Seu serviço</span>}
                          </div>
                          <div className="data-table-sub">
                            {it.grupoLabel || ""}
                            {it.financiamentoLabel ? ` · ${it.financiamentoLabel}` : ""}
                            {it.alert ? ` · ${it.alert}` : ""}
                          </div>
                        </td>
                        <td className="mono is-right" style={{ color: "var(--tinta-2)" }}>
                          {diffBucket === "novos" ? "—" : formatCurrency(prevVal)}
                        </td>
                        <td className="mono is-right" style={{ fontWeight: 700 }}>
                          {diffBucket === "revogados" ? (
                            <span style={{ color: "var(--err)" }}>Saiu</span>
                          ) : (
                            formatCurrency(curVal)
                          )}
                        </td>
                        <td className="mono is-right">
                          {diffBucket === "revogados" ? (
                            <span className="badge badge-err">Glosa</span>
                          ) : diffBucket === "novos" ? (
                            <span className="badge badge-info">Novo</span>
                          ) : pct !== null ? (
                            <span className={`badge ${pct >= 0 ? "badge-ok" : "badge-warn"}`}>
                              {pct >= 0 ? <TrendingUp size={12} /> : <TrendingDown size={12} />}{" "}
                              {pct >= 0 ? "+" : ""}
                              {pct.toFixed(1)}%
                            </span>
                          ) : (
                            <span className="badge badge-neutral">Regra</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === "validator" && (
        <div className="split-5-7">
          <form className="panel" onSubmit={handleValidate}>
            <div className="panel-head">
              <div>
                <h2 className="panel-title">Conferir antes de faturar (BPA / APAC)</h2>
                <p className="panel-sub">
                  Confere procedimento, profissão (CBO), CID, idade e sexo com as regras oficiais do SUS antes de mandar. Evita glosa.
                </p>
              </div>
            </div>

            {linked.length > 0 && (
              <div className="field">
                <label className="field-label">Serviço da clínica</label>
                <select
                  className="select"
                  value={linked.some((x) => x.sigtapCode === valProc.replace(/\D/g, "")) ? valProc.replace(/\D/g, "") : ""}
                  onChange={(e) => e.target.value && setValProc(e.target.value)}
                >
                  <option value="">Outro código</option>
                  {linked.map((x) => (
                    <option key={x.serviceId} value={x.sigtapCode}>
                      {x.name} · {x.sigtapCodeFormatted}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="field">
              <label className="field-label">Código SUS (SIGTAP, 10 dígitos)</label>
              <input
                className="input mono"
                value={valProc}
                onChange={(e) => setValProc(e.target.value)}
                placeholder="Ex: 0301010072"
                required
              />
            </div>

            <div className="inline-form-grid">
              <div className="field">
                <label className="field-label">Profissão (CBO)</label>
                <input
                  className="input mono"
                  value={valCbo}
                  onChange={(e) => setValCbo(e.target.value)}
                  placeholder="Ex: 225125"
                />
              </div>
              <div className="field">
                <label className="field-label">CID-10</label>
                <input
                  className="input mono"
                  value={valCid}
                  onChange={(e) => setValCid(e.target.value)}
                  placeholder="Ex: I10"
                />
              </div>
              <div className="field">
                <label className="field-label">Idade</label>
                <input
                  type="number"
                  className="input mono"
                  value={valAge}
                  onChange={(e) => setValAge(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label">Sexo</label>
                <select
                  className="select"
                  value={valSex}
                  onChange={(e) => setValSex(e.target.value as "M" | "F")}
                >
                  <option value="F">Feminino</option>
                  <option value="M">Masculino</option>
                </select>
              </div>
            </div>

            <button type="submit" className="btn btn-primary" disabled={valBusy}>
              <ShieldCheck size={15} /> {valBusy ? "Conferindo..." : "Conferir"}
            </button>
          </form>

          <div className="panel">
            {!valResult ? (
              <div className="empty-state">
                <div className="empty-state-title">Preencha e clique em Conferir</div>
                <p className="empty-state-desc">
                  O resultado diz se o SUS aceita este atendimento e, se não aceitar, qual regra barra.
                </p>
              </div>
            ) : (
              <>
                <div className={`verdict-banner ${isApproved ? "is-ok" : "is-err"}`}>
                  {isApproved ? <CheckCircle2 size={20} /> : <ShieldAlert size={20} />}
                  <span>
                    {isApproved
                      ? "Pode faturar: nenhuma regra barra este atendimento"
                      : "Atenção: o SUS pode glosar. Veja o motivo abaixo"}
                  </span>
                </div>

                {valResult.procedure && (
                  <div>
                    <div className="data-table-title">
                      <span className="mono">{valResult.procedure.codigoFormatado || valResult.procedure.codigo}</span>{" "}
                      — {valResult.procedure.descricao}
                    </div>
                    <div className="data-table-sub mono">
                      Valor SUS: {formatCurrency(valResult.procedure.valorTotalCents || 0)} · Sexo:{" "}
                      {valResult.procedure.sexoLabel || "Ambos"} · Idade: {valResult.procedure.idadeMin ?? 0}–
                      {valResult.procedure.idadeMax ?? 130} anos
                    </div>
                  </div>
                )}

                <div style={{ display: "grid", gap: 8 }}>
                  {(valResult.checks || []).map((c, i) => (
                    <div
                      key={i}
                      style={{
                        display: "flex",
                        gap: 8,
                        fontSize: 13,
                        color:
                          c.status === "ok"
                            ? "var(--tinta)"
                            : c.status === "warn"
                              ? "var(--warn)"
                              : "var(--err)",
                      }}
                    >
                      {c.status === "ok" ? (
                        <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: 2, color: "var(--ok)" }} />
                      ) : (
                        <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                      )}
                      <span>
                        <strong>{c.title || c.rule || c.code}:</strong> {c.detail || c.message}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* [upstream-sus] Do validador para o BPA automático do mês. */}
      {tab === "validator" && (
        <div className="panel" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12, marginTop: 16 }}>
          <div>
            <h2 className="panel-title">BPA automático</h2>
            <p className="panel-sub">
              O arquivo do faturamento SUS para a prefeitura sai sozinho dos atendimentos, com pendências, regras por procedimento e histórico de remessas.
            </p>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => navigate("/admin/bpa")}>
            <Landmark size={15} /> Abrir o BPA do mês
          </button>
        </div>
      )}

      {tab === "simulator" && (
        <div style={{ display: "grid", gap: 16 }}>
          <div className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">Simular edital de prefeitura</h2>
                <p className="panel-sub">
                  Monte a lista de procedimentos e a quantidade por mês, escolha quanto a prefeitura paga sobre a tabela e veja a receita. Dá para imprimir a proposta.
                </p>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {linked.some((x) => x.susCents > 0) && (
                  <button type="button" className="btn btn-secondary" onClick={fillBasketWithMyServices}>
                    <Stethoscope size={15} /> Usar meus serviços
                  </button>
                )}
                <button type="button" className="btn btn-primary" disabled={simBusy || basket.length === 0} onClick={handleSimulate}>
                  <Calculator size={15} /> {simBusy ? "Calculando..." : "Calcular receita"}
                </button>
                {simResult && (
                  <button type="button" className="btn btn-secondary" onClick={printProposal}>
                    <Printer size={15} /> Imprimir proposta
                  </button>
                )}
              </div>
            </div>

            <div className="inline-form-grid">
              <div className="field">
                <label className="field-label">Prefeitura ou edital</label>
                <input
                  className="input"
                  value={municipalityName}
                  onChange={(e) => setMunicipalityName(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label">Quanto a prefeitura paga</label>
                <select
                  className="select mono"
                  value={multiplier}
                  onChange={(e) => setMultiplier(e.target.value)}
                >
                  <option value="1">1× a tabela SUS</option>
                  <option value="1.5">1,5× (complemento da prefeitura)</option>
                  <option value="2">2× (consórcio de municípios)</option>
                  <option value="2.5">2,5× (tabela diferenciada)</option>
                </select>
              </div>
            </div>

            <div className="field p360-sus-field">
              <label className="field-label">Adicionar procedimento</label>
              <input
                className="input"
                placeholder="Digite código ou nome (ex: ultrassonografia, consulta, 0205...)"
                value={simSearch}
                onChange={(e) => setSimSearch(e.target.value)}
              />
              {simMatches.length > 0 && (
                <div className="p360-sus-dropdown">
                  {simMatches.map((m) => (
                    <button
                      key={m.codigo}
                      type="button"
                      className="p360-sus-opt"
                      onClick={() => {
                        if (!basket.some((b) => b.codigo === m.codigo)) {
                          setBasket([
                            ...basket,
                            {
                              codigo: m.codigo,
                              descricao: m.descricao,
                              valorUnitCents: m.valorTotalCents,
                              qtyMonthly: 100,
                            },
                          ]);
                        }
                        setSimSearch("");
                        setSimMatches([]);
                      }}
                    >
                      <div className="p360-sus-opt-main">
                        <span className="p360-sus-code">{m.codigoFormatado}</span>
                        <span className="p360-sus-desc">{m.descricao}</span>
                      </div>
                      <span className="p360-sus-price">{formatCurrency(m.valorTotalCents)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div style={{ display: "grid", gap: 8 }}>
              {basket.map((item, idx) => (
                <div key={item.codigo} className="sus-basket-row">
                  <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                    {item.codigo}
                  </span>
                  <span style={{ fontSize: 13 }}>{item.descricao}</span>
                  <span className="mono" style={{ fontSize: 12, color: "var(--tinta-2)" }}>
                    SUS {formatCurrency(item.valorUnitCents)}
                  </span>
                  <input
                    type="number"
                    min={1}
                    className="input mono"
                    value={item.qtyMonthly}
                    onChange={(e) => {
                      const next = [...basket];
                      next[idx] = { ...item, qtyMonthly: Math.max(1, Number(e.target.value) || 1) };
                      setBasket(next);
                    }}
                    aria-label="Quantidade mensal"
                  />
                  <button
                    type="button"
                    className="pulso-icon-btn"
                    onClick={() => setBasket(basket.filter((_, i) => i !== idx))}
                    aria-label="Remover procedimento"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {simResult && (
            <div className="kpi-strip-3">
              <ClinicStat icon="buildings" tone="azul" hero label="Receita por mês" value={formatCurrency(simResult.totals?.monthlyCustomCents || 0)} sub={`${multiplier.replace(".", ",")}× a tabela SUS`} />
              <ClinicStat icon="calendarCheck" tone="lilas" label="Receita em 12 meses" value={formatCurrency(simResult.totals?.annualCustomCents || 0)} sub="Contrato de um ano" />
              <ClinicStat icon="piggy" tone="menta" label="Sobra por mês" value={formatCurrency(simResult.totals?.monthlyNetCents || 0)} sub="Depois do custo estimado (35%)" />
            </div>
          )}
          {simResult && (simResult.items || []).length > 0 && (
            <div className="data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Procedimento</th>
                    <th className="is-right">Qtd/mês</th>
                    <th className="is-right">Tabela SUS</th>
                    <th className="is-right">Proposta</th>
                    <th className="is-right">Valor/mês</th>
                  </tr>
                </thead>
                <tbody>
                  {(simResult.items || []).map((it) => (
                    <tr key={it.codigo}>
                      <td>
                        <div className="data-table-title">{it.descricao}</div>
                        <div className="data-table-sub mono">{it.codigoFormatado || it.codigo}</div>
                      </td>
                      <td className="mono is-right">{it.quantidadeMensal || 0}</td>
                      <td className="mono is-right">{formatCurrency(it.unitSusCents || 0)}</td>
                      <td className="mono is-right">{formatCurrency(it.unitCustomCents || 0)}</td>
                      <td className="mono is-right" style={{ fontWeight: 700 }}>
                        {formatCurrency(it.subtotalCustomMonthlyCents || 0)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === "municipios" && (
        <div style={{ display: "grid", gap: 16 }}>
          <div className="filter-bar">
            <div className="filter-field is-grow">
              <label className="field-label">Buscar cidade</label>
              <input
                className="input"
                placeholder="Nome da cidade ou código IBGE..."
                value={munQuery}
                onChange={(e) => setMunQuery(e.target.value)}
              />
            </div>
            <div className="filter-field" style={{ minWidth: 110 }}>
              <label className="field-label">UF</label>
              <select className="select mono" value={munUf} onChange={(e) => setMunUf(e.target.value)}>
                <option value="">Todos</option>
                {[
                  "AC", "AL", "AM", "AP", "BA", "CE", "DF", "ES", "GO", "MA", "MG", "MS", "MT",
                  "PA", "PB", "PE", "PI", "PR", "RJ", "RN", "RO", "RR", "RS", "SC", "SE", "SP", "TO",
                ].map((uf) => (
                  <option key={uf} value={uf}>
                    {uf}
                  </option>
                ))}
              </select>
            </div>
            <div className="filter-field">
              <label className="field-label">Ordenação</label>
              <select className="select" value={munSort} onChange={(e) => setMunSort(e.target.value)}>
                <option value="teto_desc">Maior verba da atenção básica (PAB)</option>
                <option value="nome_asc">Ordem alfabética</option>
              </select>
            </div>
            <button type="button" className="btn btn-primary" onClick={loadMunicipios}>
              <Search size={14} /> Buscar
            </button>
          </div>

          <div className="data-table-wrap">
            {loadingMun ? (
              <div className="empty-state">Buscando cidades...</div>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>IBGE</th>
                    <th>Município / UF</th>
                    <th>Gestão</th>
                    <th className="is-right">Verba PAB</th>
                  </tr>
                </thead>
                <tbody>
                  {(munData?.items || []).map((m) => (
                    <tr key={m.codigoIbge}>
                      <td className="mono">{m.codigoIbge}</td>
                      <td>
                        <div className="data-table-title">
                          <Building2 size={13} style={{ marginRight: 6, verticalAlign: "middle" }} />
                          {m.nome} / {m.uf}
                        </div>
                      </td>
                      <td style={{ color: "var(--tinta-2)" }}>{m.condicaoLabel || m.condicao}</td>
                      <td className="mono is-right" style={{ fontWeight: 700 }}>
                        {formatCurrency(m.tetoPabCents || 0)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {linking && (
        <div className="at-modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setLinking(null)}>
          <div className="at-modal sr-link-modal" role="dialog" aria-modal="true" aria-label="Código do SUS do serviço">
            <div className="sr-link-head">
              <h2>
                <Landmark size={17} aria-hidden="true" /> {linking.name}
              </h2>
              <button type="button" className="pulso-icon-btn" aria-label="Fechar" onClick={() => setLinking(null)}>
                <X size={16} />
              </button>
            </div>
            <p className="sr-sub">Procure o procedimento na tabela do SUS. O código fica no serviço e vale para relatórios, contratos e este radar.</p>
            <SigtapPicker
              code={linking.status === "revogado" || linking.status === "nao_encontrado" ? "" : linking.sigtapCode}
              name={linking.procName || linking.sigtapName}
              onPick={(code, name) => {
                if (code) void saveLink(linking, code, name);
                else if (linking.sigtapCode) setLinking({ ...linking, status: "nao_encontrado" });
              }}
            />
            {linking.sigtapCode && (
              <button type="button" className="btn btn-ghost btn-sm sr-unlink" onClick={() => void saveLink(linking, "", "")}>
                Tirar o código deste serviço
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
