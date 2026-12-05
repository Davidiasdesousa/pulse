import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, CheckCircle2, Search, ShieldCheck, XCircle } from "lucide-react";
import { api, formatCurrency, type SusCidDetail } from "../lib/api";
import { navigate } from "../lib/router";
import "../styles/consulta-sus.css";

type Proc = { codigo: string; codigoFormatado: string; descricao: string; grupoLabel?: string; valorAmbCents?: number; valorTotalCents?: number };
type Cid = { codigo: string; descricao: string; restrSexoLabel?: string };
type ProcDetail = {
  codigo: string;
  codigoFormatado: string;
  descricao: string;
  grupoLabel: string;
  complexidadeLabel: string;
  financiamentoLabel: string;
  sexoLabel: string;
  idadeMin: number;
  idadeMax: number;
  qtdMax: number;
  valorAmbCents: number;
  valorTotalCents: number;
  competenciaLabel: string;
  instrumentos: Array<{ code: string; label: string }>;
  regras: { exigeLaudo?: boolean; exigeAutorizacao?: boolean; exigeCbo?: boolean; exigeCpf?: boolean; exigeCns?: boolean; docLabel?: string } | null;
  allowedCidsCount: number;
  allowedCids: Array<{ codigo: string; descricao: string }>;
  allowedCbosCount: number;
  allowedCbos: Array<{ codigo: string; descricao: string }>;
};
type Check = { code: string; title: string; status: "ok" | "warn" | "error" | string; message: string; suggestion?: string | null };
type Verdict = { verdict: string; checks: Check[]; estimatedValueCents?: number };

const price = (a?: number, t?: number) => ((a || 0) > 0 ? a || 0 : t || 0);
const isCid = (code: string) => /^[A-Z]/i.test(code);
const cidFmt = (c: string) => (c.length === 4 ? `${c.slice(0, 3)}.${c.slice(3)}` : c);

function idade(min: number, max: number) {
  const b = max >= 130 ? null : max;
  if (!min && b === null) return "Qualquer idade";
  if (b === null) return `A partir de ${min} anos`;
  if (!min) return `Até ${b} anos`;
  return `${min} a ${b} anos`;
}

/**
 * Consulta SUS para quem atende: busca CID e procedimento na tabela oficial,
 * mostra o que o SUS paga e as regras, e confere se aceita para o paciente.
 */
export const ConsultaSus: React.FC<{ code?: string }> = ({ code }) => {
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"all" | "cid" | "sigtap">("all");
  const [res, setRes] = useState<{ procs: Proc[]; cids: Cid[]; label: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setRes(null);
      return;
    }
    let alive = true;
    setLoading(true);
    const t = window.setTimeout(() => {
      api.sus
        .search({ q: term, type: kind, limit: 20 })
        .then((r) => {
          if (!alive) return;
          const raw = r as unknown as { procedures?: Proc[]; cids?: Cid[]; competenciaLabel?: string };
          setRes({ procs: raw.procedures || [], cids: raw.cids || [], label: raw.competenciaLabel || "" });
          setErr("");
        })
        .catch((e) => alive && setErr(e instanceof Error ? e.message : "Busca indisponível."))
        .finally(() => alive && setLoading(false));
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, kind]);

  return (
    <div className="cs-page">
      <header className="cs-head">
        <div>
          <span className="eyebrow">Consultório · Tabela oficial DATASUS</span>
          <h1 className="page-title">Consulta SUS</h1>
          <p className="cs-sub">Ache o CID ou o procedimento, veja o que o SUS paga e confira se aceita para o seu paciente.</p>
        </div>
      </header>

      {code ? (
        <div className="cs-detail-wrap">
          <button type="button" className="btn btn-ghost btn-sm cs-back" onClick={() => navigate("/admin/consulta")}>
            <ArrowLeft size={14} /> Voltar à busca
          </button>
          {isCid(code) ? <CidView code={code} /> : <ProcView code={code} />}
        </div>
      ) : (
        <>
          <div className="cs-search">
            <Search size={18} aria-hidden="true" />
            <input
              className="cs-input"
              autoFocus
              placeholder="Ex.: hipertensão, I10, eletrocardiograma, 0211020036"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              aria-label="Buscar CID ou procedimento"
            />
            <div className="seg-tabs" role="tablist" aria-label="O que buscar">
              {(
                [
                  ["all", "Tudo"],
                  ["cid", "CID-10"],
                  ["sigtap", "Procedimento"],
                ] as const
              ).map(([k, l]) => (
                <button key={k} type="button" role="tab" aria-selected={kind === k} className={`seg-tab${kind === k ? " is-active" : ""}`} onClick={() => setKind(k)}>
                  {l}
                </button>
              ))}
            </div>
          </div>
          {err && <p className="cs-err">{err}</p>}
          {!res ? (
            <div className="cs-empty">
              <p>Digite pelo menos 2 letras. Também dá para buscar daqui de qualquer tela com ⌘K.</p>
            </div>
          ) : (
            <div className="cs-results">
              {kind !== "sigtap" && (
                <section className="cs-col">
                  <h2 className="cs-h2">CID-10 {res.cids.length > 0 && <small>{res.cids.length}</small>}</h2>
                  {res.cids.length === 0 ? (
                    <p className="cs-none">{loading ? "Buscando…" : "Nenhum CID."}</p>
                  ) : (
                    <ul className="cs-list">
                      {res.cids.map((c) => (
                        <li key={c.codigo}>
                          <button type="button" onClick={() => navigate(`/admin/consulta/${encodeURIComponent(c.codigo)}`)}>
                            <span className="cs-code mono">{cidFmt(c.codigo)}</span>
                            <span className="cs-desc">{c.descricao.replace(/^[A-Z]\d{2}(\.\d)?\s+/, "")}</span>
                            {c.restrSexoLabel && c.restrSexoLabel !== "Ambos" && <span className="cs-tag">{c.restrSexoLabel}</span>}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
              {kind !== "cid" && (
                <section className="cs-col">
                  <h2 className="cs-h2">
                    Procedimentos {res.label && <small>tabela {res.label}</small>}
                  </h2>
                  {res.procs.length === 0 ? (
                    <p className="cs-none">{loading ? "Buscando…" : "Nenhum procedimento."}</p>
                  ) : (
                    <ul className="cs-list">
                      {res.procs.map((p) => (
                        <li key={p.codigo}>
                          <button type="button" onClick={() => navigate(`/admin/consulta/${encodeURIComponent(p.codigo)}`)}>
                            <span className="cs-code mono">{p.codigoFormatado}</span>
                            <span className="cs-desc">{p.descricao}</span>
                            <span className="cs-price mono">{formatCurrency(price(p.valorAmbCents, p.valorTotalCents))}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};

const CidView: React.FC<{ code: string }> = ({ code }) => {
  const [d, setD] = useState<SusCidDetail | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    setD(null);
    api.sus
      .cid(code)
      .then(setD)
      .catch((e) => setErr(e instanceof Error ? e.message : "CID não encontrado."));
  }, [code]);
  if (err) return <p className="cs-err">{err}</p>;
  if (!d) return <p className="cs-none">Carregando…</p>;
  return (
    <div className="cs-detail">
      <div className="cs-card cs-hero">
        <span className="cs-code-lg mono">CID {cidFmt(d.codigo)}</span>
        <h2>{d.descricao}</h2>
        <p className="cs-facts">
          <span>{d.sexoLabel}</span>
        </p>
      </div>
      <div className="cs-card">
        <h3 className="cs-h3">Procedimentos que o SUS aceita com este CID {d.total > 0 && <small>{d.total}</small>}</h3>
        {d.procedures.length === 0 ? (
          <p className="cs-none">A tabela não amarra este CID a nenhum procedimento (vale para consultas sem exigência de CID).</p>
        ) : (
          <ul className="cs-list">
            {d.procedures.map((p) => (
              <li key={p.codigo}>
                <button type="button" onClick={() => navigate(`/admin/consulta/${p.codigo}`)}>
                  <span className="cs-code mono">{p.codigoFormatado}</span>
                  <span className="cs-desc">{p.descricao}</span>
                  {p.principal && <span className="cs-tag">principal</span>}
                  <span className="cs-price mono">{formatCurrency(p.cents)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {d.total > d.procedures.length && <p className="cs-none">Mostrando {d.procedures.length} de {d.total}.</p>}
      </div>
    </div>
  );
};

const ProcView: React.FC<{ code: string }> = ({ code }) => {
  const [d, setD] = useState<ProcDetail | null>(null);
  const [err, setErr] = useState("");
  const [age, setAge] = useState("");
  const [sex, setSex] = useState("F");
  const [cid, setCid] = useState("");
  const [cbo, setCbo] = useState("225125");
  const [result, setResult] = useState<Verdict | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    setD(null);
    setResult(null);
    api.sus
      .getProcedure(code)
      .then((r) => setD(r as unknown as ProcDetail))
      .catch((e) => setErr(e instanceof Error ? e.message : "Procedimento não encontrado."));
  }, [code]);

  const rules = useMemo(() => {
    if (!d) return [] as string[];
    const r: string[] = [];
    if (d.sexoLabel && !/ambos|n[ãa]o se aplica/i.test(d.sexoLabel)) r.push(`Só ${d.sexoLabel.toLowerCase()}`);
    r.push(idade(d.idadeMin, d.idadeMax));
    if (d.qtdMax > 0 && d.qtdMax < 9999) r.push(`Até ${d.qtdMax} por paciente no mês`);
    if (d.regras?.exigeLaudo) r.push("Precisa de laudo");
    if (d.regras?.exigeAutorizacao) r.push("Precisa de autorização");
    if (d.regras?.exigeCbo) r.push("Confere a profissão (CBO)");
    if (d.regras?.exigeCns) r.push("Pede Cartão SUS");
    if (d.regras?.exigeCpf) r.push("Pede CPF");
    return r;
  }, [d]);

  if (err) return <p className="cs-err">{err}</p>;
  if (!d) return <p className="cs-none">Carregando…</p>;

  const check = async (e: React.FormEvent) => {
    e.preventDefault();
    setChecking(true);
    try {
      const r = await api.sus.validate({ codigo: d.codigo, idade: age ? Number(age) : null, sexo: sex, cid: cid.trim().toUpperCase().replace(".", ""), cbo: cbo.trim() });
      setResult(r as unknown as Verdict);
    } catch (e2) {
      setResult({ verdict: "ERRO", checks: [{ code: "x", title: "Não deu para conferir", status: "error", message: e2 instanceof Error ? e2.message : "" }] });
    } finally {
      setChecking(false);
    }
  };

  const ok = result?.verdict === "APROVADO";
  return (
    <div className="cs-detail">
      <div className="cs-card cs-hero">
        <span className="cs-code-lg mono">{d.codigoFormatado}</span>
        <h2>{d.descricao}</h2>
        <p className="cs-facts">
          <span>{d.grupoLabel}</span>
          <span>{d.complexidadeLabel}</span>
          <span>{d.financiamentoLabel}</span>
        </p>
        <div className="cs-money">
          <strong className="mono">{formatCurrency(price(d.valorAmbCents, d.valorTotalCents))}</strong>
          <small>o SUS paga · tabela {d.competenciaLabel}</small>
        </div>
      </div>

      <div className="cs-two">
        <div className="cs-card">
          <h3 className="cs-h3">Regras</h3>
          <ul className="cs-rules">
            {rules.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
          {d.instrumentos?.length > 0 && <p className="cs-none">Lança em: {d.instrumentos.map((i) => i.label).join(", ")}</p>}
          <p className="cs-none">
            {d.allowedCidsCount > 0 ? `${d.allowedCidsCount} CIDs aceitos` : "Não exige CID específico"} ·{" "}
            {d.allowedCbosCount > 0 ? `${d.allowedCbosCount} profissões (CBO) podem fazer` : "qualquer profissão"}
          </p>
        </div>

        <form className="cs-card cs-check" onSubmit={(e) => void check(e)}>
          <h3 className="cs-h3">
            <ShieldCheck size={16} /> O SUS aceita para este paciente?
          </h3>
          <div className="cs-fields">
            <label>
              <span className="field-label">Idade</span>
              <input className="input" inputMode="numeric" placeholder="anos" value={age} onChange={(e) => setAge(e.target.value.replace(/\D/g, "").slice(0, 3))} />
            </label>
            <label>
              <span className="field-label">Sexo</span>
              <select className="input" value={sex} onChange={(e) => setSex(e.target.value)}>
                <option value="F">Feminino</option>
                <option value="M">Masculino</option>
              </select>
            </label>
            <label>
              <span className="field-label">CID</span>
              <input className="input" placeholder="ex.: I10" value={cid} onChange={(e) => setCid(e.target.value)} />
            </label>
            <label>
              <span className="field-label">CBO de quem faz</span>
              <input className="input" placeholder="225125" value={cbo} onChange={(e) => setCbo(e.target.value)} />
            </label>
          </div>
          <button type="submit" className="btn btn-primary btn-sm" disabled={checking}>
            {checking ? "Conferindo…" : "Conferir"}
          </button>
          {result && (
            <div className={`cs-verdict ${ok ? "is-ok" : result.verdict === "ALERTA" ? "is-warn" : "is-err"}`}>
              <strong>
                {ok ? <CheckCircle2 size={16} /> : result.verdict === "ALERTA" ? <AlertTriangle size={16} /> : <XCircle size={16} />}
                {ok ? "Aceita" : result.verdict === "ALERTA" ? "Aceita com ressalva" : result.verdict === "ERRO" ? "Não deu para conferir" : "Provável glosa"}
              </strong>
              <ul>
                {result.checks
                  .filter((c) => c.status !== "ok" || ok)
                  .map((c) => (
                    <li key={c.code} className={`is-${c.status}`}>
                      <b>{c.title}:</b> {c.message}
                      {c.suggestion && <em> {c.suggestion}</em>}
                    </li>
                  ))}
              </ul>
            </div>
          )}
        </form>
      </div>
    </div>
  );
};
