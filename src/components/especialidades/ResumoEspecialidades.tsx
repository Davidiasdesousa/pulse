// [upstream-esp] Folha de rosto: o último resumo de cada especialidade que atendeu o paciente
// (visão multidisciplinar). Porte do projeto original, num componente próprio.
import React from "react";
import { ClinicIcon } from "../ClinicStat";
import { SPECIALTIES, hasSpecialtyContent, type SpecialtyData, type SpecialtyKey } from "../../lib/especialidades";
import { SpecialtySummary } from "./SpecialtySummary";
import "../../styles/especialidades.css";

export interface NotaResumo {
  id: string;
  createdAt: string;
  professionalName?: string;
  assessment?: string;
  plan?: string;
  specialtyKey?: SpecialtyKey;
  specialtyData?: SpecialtyData;
}

/** `notas` em ordem decrescente de data. Só aparece quando há evolução de alguma especialidade. */
export const ResumoEspecialidades: React.FC<{
  notas: NotaResumo[];
  dataCurta: (iso: string) => string;
  onAbrirProntuario: () => void;
}> = ({ notas, dataCurta, onAbrirProntuario }) => {
  const porEspecialidade = new Map<SpecialtyKey, NotaResumo>();
  for (const n of notas) {
    const k: SpecialtyKey = n.specialtyKey && SPECIALTIES[n.specialtyKey] ? n.specialtyKey : "geral";
    if (!porEspecialidade.has(k)) porEspecialidade.set(k, n);
  }
  const itens = Array.from(porEspecialidade.entries());
  if (!itens.some(([k]) => k !== "geral")) return null;
  return (
    <section className="fr-card">
      <header>
        <ClinicIcon name="person" tone="azul" size={34} /> Resumo compartilhado entre especialidades
        <button type="button" className="fr-link" onClick={onAbrirProntuario}>
          ir ao prontuário
        </button>
      </header>
      <div className="fr-multi-grid">
        {itens.map(([k, n]) => {
          const meta = SPECIALTIES[k];
          return (
            <div key={k} className="fr-multi-item">
              <div className="fr-multi-head">
                <strong>
                  {meta.label} ({meta.council})
                </strong>
                <span>
                  {dataCurta(n.createdAt)}
                  {n.professionalName ? ` · ${n.professionalName}` : ""}
                </span>
              </div>
              {n.assessment && (
                <p className="fr-sub" style={{ margin: 0 }}>
                  <strong>Avaliação:</strong> {n.assessment}
                </p>
              )}
              {n.plan && (
                <p className="fr-sub" style={{ margin: 0 }}>
                  <strong>Conduta:</strong> {n.plan}
                </p>
              )}
              {hasSpecialtyContent(k, n.specialtyData) && <SpecialtySummary specialtyKey={k} specialtyData={n.specialtyData} />}
            </div>
          );
        })}
      </div>
    </section>
  );
};
