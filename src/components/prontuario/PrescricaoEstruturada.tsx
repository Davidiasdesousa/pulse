import React, { useMemo, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { api, type DcbItem } from "../../lib/api";
import { checkPrescriptionCds, type CdsAlert, type PrescriptionType, type RxDraftItem } from "../../lib/cds-farmaco";
import "../../styles/prontuario.css";

/** Frente PRONT (porte do projeto original): prescricao estruturada (DCB/ANVISA), classe da
 * receita (simples, antimicrobiano, C1, notificacao A/B) e alertas de apoio a decisao. */

export const rxVazio = (): RxDraftItem => ({
  drug: "",
  dcbCode: "",
  activeIngredient: "",
  concentration: "",
  pharmaceuticalForm: "",
  route: "Oral",
  dosage: "",
  frequency: "",
  duration: "",
  quantity: "",
  continuousUse: false,
  prescriptionType: "simples",
  anvisaList: "",
  notificationNumber: "",
  instructions: "",
});

const TIPOS: Array<[PrescriptionType, string]> = [
  ["simples", "Receita simples"],
  ["antimicrobiano", "Antimicrobiano (RDC 471)"],
  ["controle_especial_c1", "Controle especial C1"],
  ["notificacao_b", "Notificação B (azul)"],
  ["notificacao_a", "Notificação A (amarela)"],
];

/** Alertas da prescricao contra alergias e remedios do paciente (QTc opcional). */
export function alertasDaPrescricao(items: RxDraftItem[], allergies?: string, medications?: string, qtcMs?: string | number | null): CdsAlert[] {
  return checkPrescriptionCds(items, allergies, medications, qtcMs);
}

/** Itens no formato da API; a justificativa vai so nos itens que tiveram alerta. */
export function prescricaoParaApi(items: RxDraftItem[], alertas: CdsAlert[], justificativa: string) {
  return items
    .filter((r) => (r.drug || r.activeIngredient || "").trim())
    .map((r) => {
      const med = (r.drug || r.activeIngredient || "").trim();
      return {
        medication: med,
        dcbCode: r.dcbCode || "",
        activeIngredient: (r.activeIngredient || "").trim(),
        concentration: (r.concentration || "").trim(),
        pharmaceuticalForm: (r.pharmaceuticalForm || "").trim(),
        route: (r.route || "").trim(),
        dosage: (r.dosage || "").trim(),
        frequency: (r.frequency || "").trim(),
        duration: (r.duration || "").trim(),
        quantity: (r.quantity || "").trim(),
        continuousUse: Boolean(r.continuousUse),
        prescriptionType: r.prescriptionType || "simples",
        anvisaList: (r.anvisaList || "").trim(),
        notificationNumber: (r.notificationNumber || "").trim(),
        instructions: (r.instructions || "").trim(),
        overrideReason: alertas.some((a) => a.drug === med) ? justificativa.trim() : "",
      };
    });
}

export const PrescricaoEstruturada: React.FC<{
  items: RxDraftItem[];
  onChange: (items: RxDraftItem[]) => void;
  allergies?: string;
  medications?: string;
  justificativa: string;
  onJustificativa: (v: string) => void;
  /** [integracao] QTc do ECG da ficha de cardiologia (frente ESP): alerta de remedio que prolonga QT. */
  qtcMs?: string | number | null;
}> = ({ items, onChange, allergies, medications, justificativa, onJustificativa, qtcMs }) => {
  const [sugestoes, setSugestoes] = useState<Record<number, DcbItem[]>>({});
  const busca = useRef<Record<number, number>>({});
  const alertas = useMemo(() => alertasDaPrescricao(items, allergies, medications, qtcMs), [items, allergies, medications, qtcMs]);
  const grave = alertas.some((a) => a.severity === "hard");

  const muda = (idx: number, patch: Partial<RxDraftItem>) => {
    const next = [...items];
    next[idx] = { ...next[idx], ...patch };
    onChange(next);
  };

  const buscar = (idx: number, termo: string) => {
    window.clearTimeout(busca.current[idx]);
    if (termo.trim().length < 2) {
      setSugestoes((s) => ({ ...s, [idx]: [] }));
      return;
    }
    busca.current[idx] = window.setTimeout(() => {
      api.admin
        .searchDcb(termo.trim(), 8)
        .then((r) => setSugestoes((s) => ({ ...s, [idx]: r.items || [] })))
        .catch(() => setSugestoes((s) => ({ ...s, [idx]: [] })));
    }, 220);
  };

  return (
    <div className="p360-rx-editor">
      <div className="p360-section-head">
        <span className="field-label" style={{ margin: 0 }}>
          Prescrição (DCB/ANVISA · receita simples ou controlada)
        </span>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...items, rxVazio()])}>
          <Plus size={13} /> Item
        </button>
      </div>

      {items.map((rx, idx) => {
        const lista = sugestoes[idx] || [];
        const notificacao = rx.prescriptionType === "notificacao_a" || rx.prescriptionType === "notificacao_b";
        return (
          <div key={idx} className="pr-rx-row">
            <div className="pr-rx-sug">
              <input
                className="input"
                placeholder="Princípio ativo ou nome comercial (ex.: Amoxicilina, Rivotril)"
                value={rx.drug}
                onChange={(e) => {
                  muda(idx, { drug: e.target.value });
                  buscar(idx, e.target.value);
                }}
              />
              {lista.length > 0 && (
                <div className="pr-rx-sug-list" role="listbox">
                  {lista.map((s) => (
                    <button
                      key={s.dcbCode}
                      type="button"
                      onClick={() => {
                        muda(idx, {
                          drug: s.dcbName,
                          activeIngredient: s.dcbName,
                          dcbCode: s.dcbCode,
                          concentration: rx.concentration || s.defaultConcentration,
                          pharmaceuticalForm: rx.pharmaceuticalForm || s.defaultForm,
                          route: rx.route && rx.route !== "Oral" ? rx.route : s.defaultRoute,
                          prescriptionType: s.prescriptionType,
                          anvisaList: s.anvisaList,
                        });
                        setSugestoes((x) => ({ ...x, [idx]: [] }));
                      }}
                    >
                      <strong>{s.dcbName}</strong> <span className="pr-rx-type">DCB {s.dcbCode}</span>
                      <div style={{ fontSize: 11, color: "var(--tinta-2)" }}>
                        {s.defaultConcentration} · {s.defaultForm} · {s.anvisaList}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <input className="input" placeholder="Dose (ex.: 1 comprimido)" value={rx.dosage} onChange={(e) => muda(idx, { dosage: e.target.value })} />
            <input className="input" placeholder="Frequência (8/8 h)" value={rx.frequency || ""} onChange={(e) => muda(idx, { frequency: e.target.value })} />
            <input className="input" placeholder="Duração (5 dias)" value={rx.duration || ""} onChange={(e) => muda(idx, { duration: e.target.value })} />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-label="Tirar item"
              onClick={() => onChange(items.length > 1 ? items.filter((_, i) => i !== idx) : [rxVazio()])}
            >
              <Trash2 size={14} />
            </button>
            <div className="pr-rx-extra">
              <select
                className="select"
                aria-label="Tipo de receita"
                value={rx.prescriptionType || "simples"}
                onChange={(e) => muda(idx, { prescriptionType: e.target.value as PrescriptionType })}
              >
                {TIPOS.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
              <input className="input" placeholder="Concentração (500 mg)" value={rx.concentration || ""} onChange={(e) => muda(idx, { concentration: e.target.value })} />
              <input className="input" placeholder="Via (Oral)" value={rx.route || ""} onChange={(e) => muda(idx, { route: e.target.value })} />
              <input className="input" placeholder="Quantidade (1 caixa)" value={rx.quantity || ""} onChange={(e) => muda(idx, { quantity: e.target.value })} />
              {notificacao && (
                <input
                  className="input mono"
                  placeholder="Nº da notificação (talonário)"
                  value={rx.notificationNumber || ""}
                  onChange={(e) => muda(idx, { notificationNumber: e.target.value })}
                />
              )}
              <input className="input" placeholder="Orientação" value={rx.instructions} onChange={(e) => muda(idx, { instructions: e.target.value })} />
              <label className="pr-check">
                <input type="checkbox" checked={Boolean(rx.continuousUse)} onChange={(e) => muda(idx, { continuousUse: e.target.checked })} /> Uso contínuo
              </label>
            </div>
          </div>
        );
      })}

      {alertas.length > 0 && (
        <div className="pr-cds" role="alert">
          {alertas.map((a) => (
            <div key={a.id} className={`pr-cds-alert ${a.severity === "hard" ? "is-hard" : "is-warn"}`}>
              <strong>{a.title}</strong>
              <div>{a.detail}</div>
            </div>
          ))}
          <p className="field-hint" style={{ margin: 0 }}>
            Apoio à decisão com regras iniciais: revise com o responsável técnico. Os alertas não bloqueiam a prescrição.
          </p>
          {grave && (
            <input
              className="input"
              placeholder="Justificativa clínica para manter o item (vai para a trilha de auditoria)"
              value={justificativa}
              onChange={(e) => onJustificativa(e.target.value)}
            />
          )}
        </div>
      )}
    </div>
  );
};
