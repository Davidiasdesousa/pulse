import React, { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { Activity, AlertTriangle, ChevronDown, ChevronRight, HeartPulse, ShieldAlert, Sparkles, User } from "lucide-react";
import {
  calcChadsVasc,
  calcHasBled,
  classifyFeve,
  type CardioData,
} from "../../lib/especialidades";
import type { BodyMark, BodyMarkHistory } from "../BodyMap";
const VascularBody3D = lazy(() => import("./VascularBody3D").then((m) => ({ default: m.VascularBody3D })));
import "../../styles/especialidades.css";

const Heart3D = lazy(() => import("./Heart3D").then((m) => ({ default: m.Heart3D })));

const RITMOS = ["Sinusal", "Fibrilação Atrial", "Flutter Atrial", "Extrassístoles", "Bradicardia", "Taquicardia"];
const NYHAS: Array<"" | "I" | "II" | "III" | "IV"> = ["", "I", "II", "III", "IV"];

export interface CardioHistoryPoint {
  date: string;
  paDir?: string;
  fc?: string;
  fevePct?: string;
  ldl?: string;
}

interface SmartAlert {
  id: string;
  tone: "err" | "warn" | "info";
  title: string;
  detail: string;
  cid?: { code: string; label: string };
  planText?: string;
}

function parsePa(raw?: string): [number, number] | null {
  const m = String(raw || "").match(/(\d{2,3})\s*[/xX]\s*(\d{2,3})/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}

const AccSection: React.FC<{
  title: string;
  meta?: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}> = ({ title, meta, defaultOpen = false, children }) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="esp-acc">
      <button type="button" className="esp-acc-trigger" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="esp-acc-left">
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          {title}
        </span>
        {meta && <span className="esp-acc-meta">{meta}</span>}
      </button>
      {open && <div className="esp-acc-body">{children}</div>}
    </div>
  );
};

export const CardioPanel: React.FC<{
  value: CardioData;
  onChange: (next: CardioData) => void;
  history?: CardioHistoryPoint[];
  lastEscuta?: { pa?: string; fc?: number | string | null } | null;
  bodyMarks?: BodyMark[];
  onBodyMarksChange?: (next: BodyMark[]) => void;
  bodyMarkHistory?: BodyMarkHistory[];
  onApplyCid?: (code: string, label: string) => void;
  onAppendSoap?: (field: "objective" | "assessment" | "plan", text: string) => void;
}> = ({
  value,
  onChange,
  history = [],
  lastEscuta = null,
  bodyMarks = [],
  onBodyMarksChange,
  bodyMarkHistory = [],
  onApplyCid,
  onAppendSoap,
}) => {
  const [viewMode, setViewMode] = useState<"heart" | "body">("heart");

  const ecg = value.ecg || {};
  const eco = value.eco || {};
  const lipidios = value.lipidios || {};
  const chads = value.chads || {};
  const hasbled = value.hasbled || {};
  const rc = value.riscoCirurgico || {};

  const chadsRes = calcChadsVasc(chads);
  const hasbledRes = calcHasBled(hasbled);
  const feveInfo = classifyFeve(eco.fevePct);

  // Cruzamento automático: PA alta -> HAS (+1), FEVE <= 40 -> ICC (+1), HbA1c >= 6.5 -> DM (+1)
  useEffect(() => {
    const paD = parsePa(value.paDir);
    const paE = parsePa(value.paEsq);
    const highBp = Boolean((paD && (paD[0] >= 140 || paD[1] >= 90)) || (paE && (paE[0] >= 140 || paE[1] >= 90)));
    const feve = parseFloat(String(eco.fevePct || "").replace(",", "."));
    const lowFeve = Number.isFinite(feve) && feve > 0 && feve <= 40;
    const hba1c = parseFloat(String(lipidios.hba1c || "").replace(",", "."));
    const highA1c = Number.isFinite(hba1c) && hba1c >= 6.5;

    const patch: Partial<NonNullable<CardioData["chads"]>> = {};
    if (highBp && !chads.has) patch.has = true;
    if (lowFeve && !chads.icc) patch.icc = true;
    if (highA1c && !chads.dm) patch.dm = true;
    if (Object.keys(patch).length > 0) {
      onChange({ ...value, chads: { ...chads, ...patch } });
    }
  }, [value.paDir, value.paEsq, eco.fevePct, lipidios.hba1c]);

  const alerts = useMemo<SmartAlert[]>(() => {
    const out: SmartAlert[] = [];
    const paD = parsePa(value.paDir);
    const paE = parsePa(value.paEsq);

    if (paD && (paD[0] >= 140 || paD[1] >= 90)) {
      out.push({
        id: "has",
        tone: paD[0] >= 180 || paD[1] >= 110 ? "err" : "warn",
        title: paD[0] >= 180 ? `Crise hipertensiva (PA ${value.paDir})` : `PA elevada (${value.paDir} mmHg)`,
        detail: "Hipertensão marcada automaticamente no CHA₂DS₂-VASc.",
        cid: { code: "I10", label: "Hipertensão essencial (primária)" },
        planText: `Controle pressórico rigoroso (PA atual ${value.paDir} mmHg), MRPA 7 dias e revisão anti-hipertensiva.`,
      });
    }
    if (paD && paE && Math.abs(paD[0] - paE[0]) >= 15) {
      out.push({
        id: "asym",
        tone: "warn",
        title: `Assimetria pressórica de ${Math.abs(paD[0] - paE[0])} mmHg entre membros`,
        detail: "Diferença sistólica ≥ 15 mmHg — avaliar estenose subclávia ou doença arterial periférica.",
        planText: "Investigar assimetria pressórica entre MMSS (Doppler arterial / angiotomografia conforme clínica).",
      });
    }
    if (value.ritmo === "Fibrilação Atrial" || value.ritmo === "Flutter Atrial") {
      out.push({
        id: "fa",
        tone: chadsRes.score >= 2 ? "err" : "warn",
        title: `${value.ritmo} · CHA₂DS₂-VASc ${chadsRes.score} · HAS-BLED ${hasbledRes.score}`,
        detail: chadsRes.hint,
        cid: { code: "I48", label: "Flutter e fibrilação atrial" },
        planText: `${value.ritmo} (CHA₂DS₂-VASc ${chadsRes.score}, HAS-BLED ${hasbledRes.score}): ${chadsRes.hint}.`,
      });
    }
    const qtc = parseFloat(String(ecg.qtcMs || "").replace(",", "."));
    if (Number.isFinite(qtc) && qtc >= 470) {
      out.push({
        id: "qtc",
        tone: "err",
        title: `QTc prolongado (${qtc} ms)`,
        detail: "Atenção redobrada: evitar macrolídeos, fluoroquinolonas, amiodarona sem monitorização e corrigir K+/Mg2+.",
      });
    }
    const feve = parseFloat(String(eco.fevePct || "").replace(",", "."));
    if (Number.isFinite(feve) && feve > 0 && feve <= 40) {
      out.push({
        id: "icfer",
        tone: "err",
        title: `ICFEr detectada (FEVE ${feve}%)`,
        detail: "ICC marcada automaticamente no CHA₂DS₂-VASc. Avaliar terapia quádrupla (IECA/ARNI, BB, ARM, iSGLT2).",
        cid: { code: "I50", label: "Insuficiência cardíaca" },
        planText: `IC com FEVE reduzida (${feve}%): otimizar terapia modificadora de prognóstico e monitorar função renal/K+.`,
      });
    }
    const ldl = parseFloat(String(lipidios.ldl || "").replace(",", "."));
    if (Number.isFinite(ldl) && ldl >= 160) {
      out.push({
        id: "ldl",
        tone: "warn",
        title: `LDL elevado (${ldl} mg/dL)`,
        detail: "Risco aterosclerótico aumentado — avaliar meta de LDL e início/ajuste de estatina.",
        cid: { code: "E78", label: "Distúrbios do metabolismo de lipoproteínas" },
      });
    }
    if ((value.heartMarks || []).length > 0) {
      const resumo = (value.heartMarks || []).map((m) => (m.note ? `${m.label} (${m.note})` : m.label)).join("; ");
      out.push({
        id: "h3d",
        tone: "info",
        title: `${value.heartMarks!.length} estrutura(s) marcada(s) no Coração 3D`,
        detail: resumo,
        planText: `Achados anatômicos (Coração 3D): ${resumo}.`,
      });
    }
    return out;
  }, [value, ecg.qtcMs, eco.fevePct, lipidios.ldl, chadsRes, hasbledRes]);

  const vitalsMeta = [value.paDir && `PA ${value.paDir}`, value.fc && `FC ${value.fc}`, value.ritmo, value.nyha && `NYHA ${value.nyha}`]
    .filter(Boolean)
    .join(" · ");
  const ecgMeta = ecg.realizado || ecg.alteracoes || ecg.qtcMs
    ? [ecg.qtcMs && `QTc ${ecg.qtcMs}ms`, ecg.alteracoes || "Realizado"].filter(Boolean).join(" · ")
    : "Recolhido";
  const ecoMeta = eco.fevePct || lipidios.ldl
    ? [eco.fevePct && `FEVE ${eco.fevePct}%`, lipidios.ldl && `LDL ${lipidios.ldl}`].filter(Boolean).join(" · ")
    : "Recolhido";
  const rcMeta = [rc.asa, rc.parecer].filter(Boolean).join(" · ") || "Recolhido";

  return (
    <div className="esp-card">
      <div className="esp-card-head">
        <div>
          <h4 className="esp-card-title">
            <HeartPulse size={16} /> Avaliação Cardiológica
          </h4>
          <span className="esp-card-sub">
            Alterne entre Coração 3D e Corpo Inteiro 3D (pulsos, edema, dor irradiada).
          </span>
        </div>
        <div className="esp-chips">
          <button
            type="button"
            className={`esp-chip${viewMode === "heart" ? " is-on" : ""}`}
            onClick={() => setViewMode("heart")}
          >
            <HeartPulse size={12} /> Coração 3D
          </button>
          <button
            type="button"
            className={`esp-chip${viewMode === "body" ? " is-on" : ""}`}
            onClick={() => setViewMode("body")}
          >
            <User size={12} /> Corpo Vascular 3D {(value.vascularMarks?.length || 0) > 0 ? `(${value.vascularMarks!.length})` : ""}
          </button>
          {feveInfo && (
            <span className={`badge ${feveInfo.tone === "ok" ? "badge-ok" : feveInfo.tone === "warn" ? "badge-warn" : "badge-err"}`}>
              {feveInfo.label} ({eco.fevePct}%)
            </span>
          )}
        </div>
      </div>

      {viewMode === "heart" ? (
        <Suspense fallback={<div className="esp-3d-stage"><div className="esp-3d-overlay">Carregando Coração 3D...</div></div>}>
          <Heart3D
            marks={value.heartMarks || []}
            onChange={(heartMarks) => onChange({ ...value, heartMarks })}
          />
        </Suspense>
      ) : (
        <Suspense fallback={<div className="esp-3d-stage"><div className="esp-3d-overlay">Carregando Corpo Vascular 3D (artérias, veias e músculos)...</div></div>}>
          <VascularBody3D
            marks={value.vascularMarks || []}
            onChange={(vascularMarks) => onChange({ ...value, vascularMarks })}
          />
        </Suspense>
      )}

      {alerts.length > 0 && (
        <div className="esp-alerts">
          {alerts.map((a) => (
            <div key={a.id} className={`esp-alert is-${a.tone}`}>
              <div>
                <strong><Sparkles size={12} style={{ verticalAlign: "-1px" }} /> {a.title}</strong>
                <div className="esp-card-sub">{a.detail}</div>
              </div>
              <div className="esp-alert-actions">
                {a.cid && onApplyCid && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => onApplyCid(a.cid!.code, a.cid!.label)}
                  >
                    + CID {a.cid.code}
                  </button>
                )}
                {a.planText && onAppendSoap && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => onAppendSoap(a.id === "h3d" ? "objective" : "plan", a.planText!)}
                  >
                    + {a.id === "h3d" ? "Jogar no Exame" : "Jogar na Conduta"}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {history.length > 0 && (
        <div className="esp-subbox">
          <div className="esp-subbox-head">
            <span><Activity size={13} /> Últimos registros cardiovasculares</span>
          </div>
          <div className="cardio-trend">
            {history.slice(0, 4).map((h, i) => (
              <span key={i} className="cardio-trend-pill">
                <strong>{h.date}:</strong>{" "}
                {[h.paDir && `PA ${h.paDir}`, h.fc && `FC ${h.fc}`, h.fevePct && `FEVE ${h.fevePct}%`, h.ldl && `LDL ${h.ldl}`]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            ))}
          </div>
        </div>
      )}

      <AccSection title="Exame Cardiovascular (PA, FC, Ritmo, NYHA)" meta={vitalsMeta || "Clique para preencher"}>
        {lastEscuta && (lastEscuta.pa || lastEscuta.fc) && (
          <div>
            <button
              type="button"
              className="esp-chip"
              onClick={() =>
                onChange({
                  ...value,
                  paDir: value.paDir || lastEscuta.pa || "",
                  fc: value.fc || (lastEscuta.fc ? String(lastEscuta.fc) : ""),
                })
              }
            >
              Puxar da Escuta Inicial ({[lastEscuta.pa && `PA ${lastEscuta.pa}`, lastEscuta.fc && `FC ${lastEscuta.fc}`].filter(Boolean).join(" · ")})
            </button>
          </div>
        )}
        <div className="esp-grid-4">
          <div>
            <label className="field-label">PA Braço Dir. (mmHg)</label>
            <input className="input" placeholder="120/80" value={value.paDir || ""} onChange={(e) => onChange({ ...value, paDir: e.target.value })} />
          </div>
          <div>
            <label className="field-label">PA Braço Esq. (mmHg)</label>
            <input className="input" placeholder="120/78" value={value.paEsq || ""} onChange={(e) => onChange({ ...value, paEsq: e.target.value })} />
          </div>
          <div>
            <label className="field-label">FC (bpm)</label>
            <input className="input" placeholder="72" value={value.fc || ""} onChange={(e) => onChange({ ...value, fc: e.target.value })} />
          </div>
          <div>
            <label className="field-label">Classe Funcional NYHA</label>
            <select className="select" value={value.nyha || ""} onChange={(e) => onChange({ ...value, nyha: e.target.value as CardioData["nyha"] })}>
              {NYHAS.map((n) => (
                <option key={n} value={n}>{n ? `NYHA ${n}` : "Não informada"}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="esp-grid-2">
          <div>
            <label className="field-label">Ritmo cardíaco</label>
            <div className="esp-chips">
              {RITMOS.map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`esp-chip${value.ritmo === r ? " is-on" : ""}`}
                  onClick={() => onChange({ ...value, ritmo: value.ritmo === r ? "" : r })}
                >
                  {r}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="field-label">Ausculta cardíaca / pulmonar</label>
            <input className="input" placeholder="RCR 2T BNF sem sopros; MV+ sem RA" value={value.ausculta || ""} onChange={(e) => onChange({ ...value, ausculta: e.target.value })} />
          </div>
        </div>
      </AccSection>

      <AccSection title="ECG de 12 derivações" meta={ecgMeta}>
        <label className="cardio-check">
          <input type="checkbox" checked={Boolean(ecg.realizado)} onChange={(e) => onChange({ ...value, ecg: { ...ecg, realizado: e.target.checked } })} />
          ECG realizado nesta consulta
        </label>
        <div className="esp-grid-3">
          <input className="input" placeholder="PR (ms)" value={ecg.prMs || ""} onChange={(e) => onChange({ ...value, ecg: { ...ecg, realizado: true, prMs: e.target.value } })} />
          <input className="input" placeholder="QRS (ms)" value={ecg.qrsMs || ""} onChange={(e) => onChange({ ...value, ecg: { ...ecg, realizado: true, qrsMs: e.target.value } })} />
          <input className="input" placeholder="QTc (ms)" value={ecg.qtcMs || ""} onChange={(e) => onChange({ ...value, ecg: { ...ecg, realizado: true, qtcMs: e.target.value } })} />
        </div>
        <input className="input" placeholder="Laudo / alterações de ST-T, bloqueios..." value={ecg.alteracoes || ""} onChange={(e) => onChange({ ...value, ecg: { ...ecg, realizado: true, alteracoes: e.target.value } })} />
      </AccSection>

      <AccSection title="Ecocardiograma & Perfil Lipídico" meta={ecoMeta}>
        <div className="esp-grid-3">
          <input className="input" placeholder="FEVE (%)" value={eco.fevePct || ""} onChange={(e) => onChange({ ...value, eco: { ...eco, realizado: true, fevePct: e.target.value } })} />
          <input className="input" placeholder="LDL (mg/dL)" value={lipidios.ldl || ""} onChange={(e) => onChange({ ...value, lipidios: { ...lipidios, ldl: e.target.value } })} />
          <input className="input" placeholder="HbA1c (%)" value={lipidios.hba1c || ""} onChange={(e) => onChange({ ...value, lipidios: { ...lipidios, hba1c: e.target.value } })} />
        </div>
        <div className="esp-grid-3">
          <input className="input" placeholder="Col. Total" value={lipidios.ct || ""} onChange={(e) => onChange({ ...value, lipidios: { ...lipidios, ct: e.target.value } })} />
          <input className="input" placeholder="HDL" value={lipidios.hdl || ""} onChange={(e) => onChange({ ...value, lipidios: { ...lipidios, hdl: e.target.value } })} />
          <input className="input" placeholder="Triglicérides" value={lipidios.tg || ""} onChange={(e) => onChange({ ...value, lipidios: { ...lipidios, tg: e.target.value } })} />
        </div>
        <input className="input" placeholder="Valvas / conclusão do Eco" value={eco.conclusao || ""} onChange={(e) => onChange({ ...value, eco: { ...eco, realizado: true, conclusao: e.target.value } })} />
      </AccSection>

      <AccSection title="Escores Clínicos (CHA₂DS₂-VASc & HAS-BLED)" meta={`CHA₂DS₂-VASc ${chadsRes.score} · HAS-BLED ${hasbledRes.score}`}>
        <div className="esp-grid-2">
          <div className="esp-subbox">
            <div className="cardio-score-row">
              <div>
                <strong>CHA₂DS₂-VASc</strong>
                <div className="esp-card-sub">{chadsRes.hint}</div>
              </div>
              <span className="cardio-score-num">{chadsRes.score}</span>
            </div>
            <div className="cardio-check-grid">
              {(
                [
                  ["icc", "ICC (+1)"],
                  ["has", "Hipertensão (+1)"],
                  ["idade75", "Idade ≥ 75 (+2)"],
                  ["dm", "Diabetes (+1)"],
                  ["avc", "AVC / AIT (+2)"],
                  ["vascular", "Doença vascular (+1)"],
                  ["idade65", "Idade 65–74 (+1)"],
                  ["sexoF", "Sexo feminino (+1)"],
                ] as const
              ).map(([k, label]) => (
                <label key={k} className="cardio-check">
                  <input type="checkbox" checked={Boolean(chads[k])} onChange={(e) => onChange({ ...value, chads: { ...chads, [k]: e.target.checked } })} />
                  {label}
                </label>
              ))}
            </div>
          </div>

          <div className="esp-subbox">
            <div className="cardio-score-row">
              <div>
                <strong>HAS-BLED</strong>
                <div className="esp-card-sub">{hasbledRes.hint}</div>
              </div>
              <span className="cardio-score-num">{hasbledRes.score}</span>
            </div>
            <div className="cardio-check-grid">
              {(
                [
                  ["has", "HAS não controlada"],
                  ["renalHepatica", "Disfunção renal/hep."],
                  ["avc", "AVC prévio"],
                  ["sangramento", "Sangramento prévio"],
                  ["inrLabil", "INR lábil"],
                  ["idoso65", "Idoso > 65 anos"],
                  ["drogasAlcool", "AINE / Álcool"],
                ] as const
              ).map(([k, label]) => (
                <label key={k} className="cardio-check">
                  <input type="checkbox" checked={Boolean(hasbled[k])} onChange={(e) => onChange({ ...value, hasbled: { ...hasbled, [k]: e.target.checked } })} />
                  {label}
                </label>
              ))}
            </div>
          </div>
        </div>
      </AccSection>

      <AccSection title="Risco Cirúrgico / Aptidão (Laudo A4)" meta={rcMeta}>
        <div className="esp-grid-3">
          <select className="select" value={rc.asa || ""} onChange={(e) => onChange({ ...value, riscoCirurgico: { ...rc, asa: e.target.value as NonNullable<CardioData["riscoCirurgico"]>["asa"] } })}>
            <option value="">Classificação ASA...</option>
            <option value="ASA I">ASA I — Saudável</option>
            <option value="ASA II">ASA II — Doença sistêmica leve</option>
            <option value="ASA III">ASA III — Doença sistêmica grave</option>
            <option value="ASA IV">ASA IV — Ameaça constante à vida</option>
          </select>
          <select className="select" value={rc.parecer || ""} onChange={(e) => onChange({ ...value, riscoCirurgico: { ...rc, parecer: e.target.value as NonNullable<CardioData["riscoCirurgico"]>["parecer"] } })}>
            <option value="">Parecer cardiológico...</option>
            <option value="Liberado">Liberado para o procedimento</option>
            <option value="Liberado com ressalvas">Liberado com ressalvas</option>
            <option value="Adiar / Otimizar clínica">Adiar / Otimizar clínica antes</option>
          </select>
          <input className="input" placeholder="Procedimento previsto / esporte" value={rc.procedimentoPrevisto || ""} onChange={(e) => onChange({ ...value, riscoCirurgico: { ...rc, procedimentoPrevisto: e.target.value } })} />
        </div>
      </AccSection>
    </div>
  );
};
