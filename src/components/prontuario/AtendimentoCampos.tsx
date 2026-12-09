import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import { api } from "../../lib/api";
import "../../styles/prontuario.css";

/**
 * Frente PRONT (porte do projeto original): data/hora e modalidade do atendimento (telemedicina
 * exige a ciencia do paciente, Res. CFM 2.314/2022) e o CIAP-2 ao lado do CID-10.
 */
export interface AtendimentoValor {
  encounterAt: string;
  modality: "" | "presencial" | "telemedicina";
  telemedicineAcknowledged: boolean;
  ciap2: { code: string; label: string } | null;
}

export const atendimentoVazio = (): AtendimentoValor => ({ encounterAt: "", modality: "", telemedicineAcknowledged: false, ciap2: null });

/** Campos do corpo da evolucao (datetime-local vira ISO com fuso). */
export function atendimentoParaApi(v: AtendimentoValor) {
  return {
    encounterAt: v.encounterAt ? new Date(v.encounterAt).toISOString() : undefined,
    encounterModality: v.modality || undefined,
    telemedicineAcknowledged: v.telemedicineAcknowledged,
    ciap2Code: v.ciap2?.code || "",
    ciap2Label: v.ciap2?.label || "",
  };
}

export const AtendimentoCampos: React.FC<{ value: AtendimentoValor; onChange: (v: AtendimentoValor) => void }> = ({ value: v, onChange }) => {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<Array<{ code: string; label: string }>>([]);

  useEffect(() => {
    const termo = q.trim();
    if (termo.length < 2) {
      setRows([]);
      return;
    }
    const t = window.setTimeout(() => {
      api.sus
        .searchCiap2(termo, 8)
        .then((r) => setRows((r.items || []).map((i) => ({ code: i.code, label: i.label }))))
        .catch(() => setRows([]));
    }, 220);
    return () => window.clearTimeout(t);
  }, [q]);

  return (
    <>
      <div className="pr-encounter">
        <label className="field" style={{ margin: 0 }}>
          <span className="field-label">Data e hora do atendimento</span>
          <input
            className="input"
            type="datetime-local"
            value={v.encounterAt}
            required={Boolean(v.modality)}
            onChange={(e) => onChange({ ...v, encounterAt: e.target.value, telemedicineAcknowledged: false })}
          />
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span className="field-label">Modalidade</span>
          <select
            className="select"
            value={v.modality}
            required={Boolean(v.encounterAt)}
            onChange={(e) => onChange({ ...v, modality: e.target.value as AtendimentoValor["modality"], telemedicineAcknowledged: false })}
          >
            <option value="">Selecionar</option>
            <option value="presencial">Presencial</option>
            <option value="telemedicina">Telemedicina</option>
          </select>
        </label>
        <div className="p360-sus-field">
          <label className="field-label">CIAP-2 (Atenção Primária)</label>
          {v.ciap2 ? (
            <div className="p360-selected-chip">
              <span className="mono">{v.ciap2.code}</span> — {v.ciap2.label}
              <button type="button" className="p360-chip-clear" aria-label="Tirar CIAP-2" onClick={() => onChange({ ...v, ciap2: null })}>
                <X size={13} />
              </button>
            </div>
          ) : (
            <>
              <input className="input" placeholder="Buscar CIAP-2 (ex.: K86, hipertensão, R05)" value={q} onChange={(e) => setQ(e.target.value)} />
              {rows.length > 0 && (
                <div className="p360-sus-dropdown">
                  {rows.map((m) => (
                    <button
                      key={m.code}
                      type="button"
                      className="p360-sus-opt"
                      onClick={() => {
                        onChange({ ...v, ciap2: m });
                        setRows([]);
                        setQ("");
                      }}
                    >
                      <div className="p360-sus-opt-main">
                        <span className="p360-sus-code">{m.code}</span>
                        <span className="p360-sus-desc">{m.label}</span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {v.modality === "telemedicina" && (
        <label className="pr-check">
          <input
            type="checkbox"
            required
            checked={v.telemedicineAcknowledged}
            onChange={(e) => onChange({ ...v, telemedicineAcknowledged: e.target.checked })}
          />
          Registrei a ciência do paciente ou responsável sobre o teleatendimento.
        </label>
      )}
    </>
  );
};
