import React, { useState } from "react";
import { Activity, ChevronDown, ChevronRight, Dumbbell, Plus, Sparkles, Trash2 } from "lucide-react";
import {
  FISIO_CONDUTAS,
  FISIO_GONIOMETRIA_PRESETS,
  FISIO_TESTES_PRESETS,
  type FisioData,
  type ForcaMrcItem,
  type GoniometriaItem,
  type TesteEspecialItem,
} from "../../lib/especialidades";
import "../../styles/especialidades.css";

function evaColor(n: number): string {
  if (n <= 2) return "#16a34a";
  if (n <= 5) return "#ca8a04";
  if (n <= 7) return "#ea580c";
  return "#dc2626";
}

const Acc: React.FC<{ title: string; meta?: string; children: React.ReactNode }> = ({ title, meta, children }) => {
  const [open, setOpen] = useState(false);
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

export const FisioPanel: React.FC<{
  value: FisioData;
  onChange: (next: FisioData) => void;
  firstSessionEva?: number | null;
}> = ({ value, onChange, firstSessionEva = null }) => {
  const goniometria = value.goniometria || [];
  const forcaMrc = value.forcaMrc || [];
  const testes = value.testesEspeciais || [];
  const condutas = value.condutas || [];

  const pct =
    value.sessaoAtual && value.totalSessoes && value.totalSessoes > 0
      ? Math.min(100, Math.round((value.sessaoAtual / value.totalSessoes) * 100))
      : 0;

  const toggleConduta = (c: string) => {
    const next = condutas.includes(c) ? condutas.filter((x) => x !== c) : [...condutas, c];
    onChange({ ...value, condutas: next });
  };

  const addGonio = (preset?: { articulacao: string; movimento: string; referencia: string }) => {
    const item: GoniometriaItem = {
      articulacao: preset?.articulacao || "",
      movimento: preset?.movimento || "",
      lado: "D",
      admGraus: "",
      referencia: preset?.referencia || "",
    };
    onChange({ ...value, goniometria: [...goniometria, item] });
  };

  const updateGonio = (idx: number, patch: Partial<GoniometriaItem>) => {
    onChange({ ...value, goniometria: goniometria.map((g, i) => (i === idx ? { ...g, ...patch } : g)) });
  };

  const addForca = () => {
    onChange({ ...value, forcaMrc: [...forcaMrc, { grupo: "", lado: "D", grau: 4 }] });
  };

  const addTeste = (nome = "") => {
    onChange({ ...value, testesEspeciais: [...testes, { nome, resultado: "Negativo", lado: "D" }] });
  };

  const evaDelta =
    firstSessionEva !== null && value.evaDor !== null && value.evaDor !== undefined
      ? value.evaDor - firstSessionEva
      : null;

  return (
    <div className="esp-card">
      <div className="esp-card-head">
        <div>
          <h4 className="esp-card-title">
            <Dumbbell size={16} /> Avaliação & Sessão de Fisioterapia
          </h4>
          <span className="esp-card-sub">
            Registre dor (EVA), sessão e abra só os blocos que precisar avaliar hoje.
          </span>
        </div>
        {value.sessaoAtual ? (
          <span className="badge badge-info">
            Sessão {value.sessaoAtual}
            {value.totalSessoes ? `/${value.totalSessoes}` : ""}
          </span>
        ) : null}
      </div>

      <div className="esp-grid-3">
        <div>
          <label className="field-label">Sessão atual</label>
          <input type="number" min={1} className="input" placeholder="1" value={value.sessaoAtual ?? ""} onChange={(e) => onChange({ ...value, sessaoAtual: e.target.value ? Number(e.target.value) : undefined })} />
        </div>
        <div>
          <label className="field-label">Total do plano / pacote</label>
          <input type="number" min={1} className="input" placeholder="10" value={value.totalSessoes ?? ""} onChange={(e) => onChange({ ...value, totalSessoes: e.target.value ? Number(e.target.value) : undefined })} />
        </div>
        <div>
          <label className="field-label">Meta funcional de curto prazo</label>
          <input className="input" placeholder="Ex: Flexão de ombro 150° sem dor" value={value.objetivoCurto || ""} onChange={(e) => onChange({ ...value, objetivoCurto: e.target.value })} />
        </div>
      </div>

      {pct > 0 && (
        <div className="fisio-progress-bar" aria-label={`Progresso do plano: ${pct}%`}>
          <div className="fisio-progress-fill" style={{ width: `${pct}%` }} />
        </div>
      )}

      <div className="esp-subbox fisio-eva-wrap">
        <div className="esp-subbox-head">
          <span><Activity size={13} /> Escala Visual de Dor (EVA 0–10)</span>
          {evaDelta !== null && (
            <span className={`badge ${evaDelta <= 0 ? "badge-ok" : "badge-warn"}`}>
              vs 1ª sessão ({firstSessionEva}): {evaDelta > 0 ? `+${evaDelta}` : evaDelta}
            </span>
          )}
        </div>
        <div className="fisio-eva-scale">
          {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => {
            const active = value.evaDor === n;
            return (
              <button
                key={n}
                type="button"
                className={`fisio-eva-btn${active ? " is-active" : ""}`}
                style={active ? { background: evaColor(n) } : undefined}
                onClick={() => onChange({ ...value, evaDor: active ? null : n })}
              >
                {n}
              </button>
            );
          })}
        </div>
      </div>

      {typeof value.evaDor === "number" && value.evaDor >= 7 && (
        <div className="esp-alert is-err">
          <div>
            <strong><Sparkles size={12} /> Dor intensa (EVA {value.evaDor}/10)</strong>
            <div className="esp-card-sub">Priorizar modulação analgésica (TENS, crioterapia, terapia manual suave) antes de progredir carga.</div>
          </div>
        </div>
      )}

      <Acc title="Goniometria (ADM — graus)" meta={goniometria.length ? `${goniometria.length} medida(s)` : "Recolhido"}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div className="esp-chips">
            {FISIO_GONIOMETRIA_PRESETS.map((p) => (
              <button key={`${p.articulacao}-${p.movimento}`} type="button" className="esp-chip" onClick={() => addGonio(p)}>
                + {p.articulacao} {p.movimento}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => addGonio()}>
            <Plus size={12} /> Medida
          </button>
        </div>
        {goniometria.map((g, idx) => (
          <div key={idx} className="fisio-list-row">
            <input className="input" placeholder="Articulação" value={g.articulacao} onChange={(e) => updateGonio(idx, { articulacao: e.target.value })} />
            <input className="input" placeholder="Movimento" value={g.movimento} onChange={(e) => updateGonio(idx, { movimento: e.target.value })} />
            <select className="select" value={g.lado} onChange={(e) => updateGonio(idx, { lado: e.target.value as GoniometriaItem["lado"] })}>
              <option value="D">Dir.</option>
              <option value="E">Esq.</option>
              <option value="Bilateral">Bilat.</option>
            </select>
            <input className="input" placeholder={g.referencia ? `Graus (${g.referencia})` : "Graus"} value={g.admGraus} onChange={(e) => updateGonio(idx, { admGraus: e.target.value })} />
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange({ ...value, goniometria: goniometria.filter((_, i) => i !== idx) })} aria-label="Remover medida">
              <Trash2 size={12} />
            </button>
          </div>
        ))}
      </Acc>

      <Acc title="Força Muscular (MRC 0–5) & Testes Ortopédicos" meta={forcaMrc.length + testes.length > 0 ? `${forcaMrc.length} força · ${testes.length} teste(s)` : "Recolhido"}>
        <div className="esp-grid-2">
          <div className="esp-subbox">
            <div className="esp-subbox-head">
              <span>Força Muscular (MRC 0–5)</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={addForca}>
                <Plus size={12} /> Grupo
              </button>
            </div>
            {forcaMrc.map((f, idx) => (
              <div key={idx} className="esp-grid-3">
                <input className="input" placeholder="Ex: Quadríceps" value={f.grupo} onChange={(e) => onChange({ ...value, forcaMrc: forcaMrc.map((x, i) => (i === idx ? { ...x, grupo: e.target.value } : x)) })} />
                <select className="select" value={f.lado} onChange={(e) => onChange({ ...value, forcaMrc: forcaMrc.map((x, i) => (i === idx ? { ...x, lado: e.target.value as ForcaMrcItem["lado"] } : x)) })}>
                  <option value="D">Dir.</option>
                  <option value="E">Esq.</option>
                  <option value="Bilateral">Bilat.</option>
                </select>
                <div style={{ display: "flex", gap: 4 }}>
                  <select className="select" value={f.grau} onChange={(e) => onChange({ ...value, forcaMrc: forcaMrc.map((x, i) => (i === idx ? { ...x, grau: Number(e.target.value) } : x)) })}>
                    {[0, 1, 2, 3, 4, 5].map((g) => (<option key={g} value={g}>Grau {g}/5</option>))}
                  </select>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange({ ...value, forcaMrc: forcaMrc.filter((_, i) => i !== idx) })}>
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="esp-subbox">
            <div className="esp-subbox-head">
              <span>Testes ortopédicos especiais</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => addTeste("")}>
                <Plus size={12} /> Teste
              </button>
            </div>
            <div className="esp-chips">
              {FISIO_TESTES_PRESETS.slice(0, 6).map((t) => (
                <button key={t} type="button" className="esp-chip" onClick={() => addTeste(t)}>+ {t}</button>
              ))}
            </div>
            {testes.map((t, idx) => (
              <div key={idx} className="esp-grid-3">
                <input className="input" placeholder="Nome do teste" value={t.nome} onChange={(e) => onChange({ ...value, testesEspeciais: testes.map((x, i) => (i === idx ? { ...x, nome: e.target.value } : x)) })} />
                <select className="select" value={t.resultado} onChange={(e) => onChange({ ...value, testesEspeciais: testes.map((x, i) => (i === idx ? { ...x, resultado: e.target.value as TesteEspecialItem["resultado"] } : x)) })}>
                  <option value="Negativo">Negativo (-)</option>
                  <option value="Positivo">Positivo (+)</option>
                  <option value="Inconclusivo">Inconclusivo</option>
                </select>
                <div style={{ display: "flex", gap: 4 }}>
                  <select className="select" value={t.lado} onChange={(e) => onChange({ ...value, testesEspeciais: testes.map((x, i) => (i === idx ? { ...x, lado: e.target.value as TesteEspecialItem["lado"] } : x)) })}>
                    <option value="D">Dir.</option>
                    <option value="E">Esq.</option>
                    <option value="Bilateral">Bilat.</option>
                  </select>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange({ ...value, testesEspeciais: testes.filter((_, i) => i !== idx) })}>
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </Acc>

      <Acc title="Condutas aplicadas na sessão" meta={condutas.length ? `${condutas.length} selecionada(s)` : "Recolhido"}>
        <div className="esp-chips">
          {FISIO_CONDUTAS.map((c) => (
            <button key={c} type="button" className={`esp-chip${condutas.includes(c) ? " is-on" : ""}`} onClick={() => toggleConduta(c)}>
              {c}
            </button>
          ))}
        </div>
      </Acc>
    </div>
  );
};
