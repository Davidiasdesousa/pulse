// [upstream-esp] Ficha da especialidade dentro da "Nova evolução" da ficha 360.
// Porte do projeto original, encaixado num componente próprio para a PatientDrawer360 mudar pouco:
// o hook guarda a especialidade e os dados; o componente desenha a faixa do CBO, o painel da
// especialidade (odontograma, cardio, fisio), o mapa do corpo quando a especialidade usa, os
// protocolos e a barra de rastreabilidade SUS. Os painéis (e o 3D deles) só baixam quando aparecem.
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import type { Escuta } from "../../lib/api";
import {
  SPECIALTIES,
  SPECIALTY_LIST,
  detectSpecialtyKey,
  hasSpecialtyContent,
  type CardioData,
  type FisioData,
  type OdontoData,
  type SpecialtyData,
  type SpecialtyKey,
  type ToothEntry,
} from "../../lib/especialidades";
import type { BodyMark, BodyMarkHistory } from "../BodyMap";
import type { CardioHistoryPoint } from "./CardioPanel";
import { SusTraceabilityBar, type SusValidationState } from "./SusTraceabilityBar";
import "../../styles/especialidades.css";

const OdontogramaPanel = lazy(() => import("./OdontogramaPanel").then((m) => ({ default: m.OdontogramaPanel })));
const CardioPanel = lazy(() => import("./CardioPanel").then((m) => ({ default: m.CardioPanel })));
const FisioPanel = lazy(() => import("./FisioPanel").then((m) => ({ default: m.FisioPanel })));
const ProtocolosPanel = lazy(() => import("./ProtocolosPanel").then((m) => ({ default: m.ProtocolosPanel })));

/** O mínimo de uma evolução que a ficha da especialidade lê. */
export interface NotaComEspecialidade {
  createdAt: string;
  specialtyKey?: SpecialtyKey;
  specialtyData?: SpecialtyData;
  bodyMarks?: BodyMark[];
}

interface ProfissionalLike {
  id: string;
  role?: string;
  /** [integracao] do cadastro (frente SUS): a ficha sai do CBO (professionals.specialty_key). */
  specialtyKey?: string;
  cboCode?: string;
}

/**
 * Especialidade da ficha: a do profissional que assina (campo `specialtyKey`/`cboCode` do cadastro,
 * quando existir), senão pela função dele e, por último, pela especialidade da clínica. Quem
 * atende pode trocar a ficha na faixa do CBO. Os dados são zerados quando a ficha muda.
 */
export function useEvolucaoEspecialidade(opts: {
  professionalId?: string;
  professionals?: ProfissionalLike[];
  clinicSpecialty?: string;
  notes?: NotaComEspecialidade[];
}) {
  const { professionalId, professionals, clinicSpecialty, notes } = opts;
  const prof = useMemo(() => (professionals || []).find((x) => x.id === professionalId), [professionals, professionalId]);
  // [integracao] specialtyKey e cboCode vêm do cadastro (o /context devolve os dois).
  const cboReal = String(prof?.cboCode || "").trim();
  const detectada = useMemo<SpecialtyKey>(() => {
    const pelaPessoa = detectSpecialtyKey(prof?.specialtyKey, prof?.role, "", cboReal);
    return pelaPessoa !== "geral" ? pelaPessoa : detectSpecialtyKey(undefined, undefined, clinicSpecialty, undefined);
  }, [prof?.specialtyKey, prof?.role, cboReal, clinicSpecialty]);

  const [escolhida, setEscolhida] = useState<SpecialtyKey | null>(null);
  const specialtyKey: SpecialtyKey = escolhida || detectada;
  const [specialtyData, setSpecialtyData] = useState<SpecialtyData>({});
  const [susValidation, setSusValidation] = useState<SusValidationState | null>(null);

  // Trocou o profissional que assina: volta para a ficha dele.
  useEffect(() => {
    setEscolhida(null);
  }, [professionalId]);
  // Trocou a ficha: os dados da anterior não servem.
  useEffect(() => {
    setSpecialtyData({});
  }, [specialtyKey]);
  // Fisioterapia: a sessão continua a contagem da última.
  useEffect(() => {
    if (specialtyKey !== "fisioterapia") return;
    const ultima = (notes || []).find((n) => n.specialtyKey === "fisioterapia")?.specialtyData as FisioData | undefined;
    if (ultima?.sessaoAtual) {
      setSpecialtyData((prev) =>
        Object.keys(prev).length ? prev : { sessaoAtual: ultima.sessaoAtual! + 1, totalSessoes: ultima.totalSessoes },
      );
    }
  }, [specialtyKey, notes]);

  const temConteudo = hasSpecialtyContent(specialtyKey, specialtyData);
  // Só bloqueia com o CBO do cadastro: com o CBO presumido pela função, a falha vira aviso.
  const bloqueio =
    cboReal && susValidation?.blocking
      ? `Bloqueado pelo Validador SUS: ${susValidation.failMessages[0] || "CBO/CID incompatível com o procedimento SIGTAP."}`
      : "";

  const limpar = useCallback(() => {
    setSpecialtyData({});
    setSusValidation(null);
  }, []);

  return {
    specialtyKey,
    escolher: setEscolhida,
    specialtyData,
    setSpecialtyData,
    setSusValidation,
    cboReal,
    cbo: cboReal || (specialtyKey === "geral" ? "" : SPECIALTIES[specialtyKey].cboDefault),
    meta: SPECIALTIES[specialtyKey],
    temConteudo,
    bloqueio,
    limpar,
    /** Campos que vão no POST da evolução. */
    payload: () => ({ specialtyKey, specialtyData: temConteudo ? specialtyData : {} }),
    /** Alerta de QTc da cardiologia para o apoio à prescrição. */
    qtcMs: specialtyKey === "cardiologia" ? (specialtyData as CardioData)?.ecg?.qtcMs : undefined,
  };
}

export type EvolucaoEspecialidadeState = ReturnType<typeof useEvolucaoEspecialidade>;

const carregando = (txt: string) => (
  <div className="esp-card">
    <span className="esp-card-sub">{txt}</span>
  </div>
);

export const EvolucaoEspecialidade: React.FC<{
  esp: EvolucaoEspecialidadeState;
  notes?: NotaComEspecialidade[];
  appointments?: Array<{ escuta?: Escuta }>;
  patient?: { name?: string; birthDate?: string; sex?: string; cpf?: string } | null;
  soap: { subjective: string; objective: string; assessment: string; plan: string };
  onAppendSoap: (field: "objective" | "assessment" | "plan", text: string) => void;
  cidCode?: string;
  sigtapCode?: string;
  onApplyCid: (code: string, label: string) => void;
  bodyMarks: BodyMark[];
  onBodyMarksChange: (next: BodyMark[]) => void;
  bodyMarkHistory: BodyMarkHistory[];
  formatDate: (iso: string) => string;
  onCreateProposalFromTeeth: (items: Array<{ title: string; qty: number; unitReais: string }>) => void;
  /** O mapa do corpo da ficha (só aparece nas especialidades que usam). */
  bodyMap: React.ReactNode;
}> = ({
  esp,
  notes = [],
  appointments = [],
  patient,
  soap,
  onAppendSoap,
  cidCode,
  sigtapCode,
  onApplyCid,
  bodyMarks,
  onBodyMarksChange,
  bodyMarkHistory,
  formatDate,
  onCreateProposalFromTeeth,
  bodyMap,
}) => {
  const { specialtyKey, specialtyData, setSpecialtyData, meta } = esp;
  return (
    <>
      <div className="esp-cbo-banner">
        <div className="esp-cbo-badge">
          {esp.cbo && <span className="esp-cbo-code">CBO {esp.cbo}</span>}
          <span>
            Prontuário de {meta.label} ({meta.council})
          </span>
        </div>
        <div className="esp-pills" role="radiogroup" aria-label="Ficha da evolução">
          {SPECIALTY_LIST.map((s) => (
            <button
              key={s.key}
              type="button"
              role="radio"
              aria-checked={s.key === specialtyKey}
              className={`esp-pill${s.key === specialtyKey ? " is-active" : ""}`}
              onClick={() => esp.escolher(s.key)}
            >
              {s.shortLabel}
            </button>
          ))}
        </div>
      </div>

      {specialtyKey === "odontologia" && (
        <Suspense fallback={carregando("Abrindo o odontograma...")}>
          <OdontogramaPanel
            value={specialtyData as OdontoData}
            onChange={(next) => setSpecialtyData(next)}
            historyTeeth={
              ((notes.find((n) => n.specialtyKey === "odontologia")?.specialtyData as OdontoData | undefined)?.teeth as
                | Record<string, ToothEntry>
                | undefined)
            }
            onCreateProposalFromTeeth={onCreateProposalFromTeeth}
          />
        </Suspense>
      )}

      {specialtyKey === "cardiologia" && (
        <Suspense fallback={carregando("Abrindo a ficha de cardiologia...")}>
          <CardioPanel
            value={specialtyData as CardioData}
            onChange={(next) => setSpecialtyData(next)}
            lastEscuta={(() => {
              const comEscuta = appointments.find((a) => a.escuta && (a.escuta.pa || a.escuta.fc));
              return comEscuta?.escuta ? { pa: comEscuta.escuta.pa, fc: comEscuta.escuta.fc } : null;
            })()}
            bodyMarks={bodyMarks}
            onBodyMarksChange={onBodyMarksChange}
            bodyMarkHistory={bodyMarkHistory}
            onApplyCid={onApplyCid}
            onAppendSoap={onAppendSoap}
            history={notes
              .filter((n) => n.specialtyKey === "cardiologia" && n.specialtyData)
              .map((n): CardioHistoryPoint => {
                const cd = n.specialtyData as CardioData;
                return { date: formatDate(n.createdAt), paDir: cd.paDir, fc: cd.fc, fevePct: cd.eco?.fevePct, ldl: cd.lipidios?.ldl };
              })
              .filter((h) => h.paDir || h.fc || h.fevePct || h.ldl)}
          />
        </Suspense>
      )}

      {specialtyKey === "fisioterapia" && (
        <Suspense fallback={carregando("Abrindo a ficha de fisioterapia...")}>
          <FisioPanel
            value={specialtyData as FisioData}
            onChange={(next) => setSpecialtyData(next)}
            firstSessionEva={(() => {
              const fisio = notes.filter((n) => n.specialtyKey === "fisioterapia");
              const primeira = fisio[fisio.length - 1]?.specialtyData as FisioData | undefined;
              return typeof primeira?.evaDor === "number" ? primeira.evaDor : null;
            })()}
          />
        </Suspense>
      )}

      {meta.usesBodyMap && bodyMap}

      {(specialtyKey === "geral" || specialtyKey === "cardiologia") && (
        <Suspense fallback={null}>
          <ProtocolosPanel onInsertPlan={(txt) => onAppendSoap("plan", txt)} />
        </Suspense>
      )}

      <SusTraceabilityBar
        specialtyKey={specialtyKey}
        cboCode={esp.cbo}
        sigtapCode={sigtapCode}
        cidCode={cidCode}
        patientBirthDate={patient?.birthDate}
        patientSex={patient?.sex}
        patientCpf={patient?.cpf}
        soap={soap}
        specialtyData={specialtyData}
        onValidationChange={esp.setSusValidation}
        cboPresumido={!esp.cboReal}
      />
    </>
  );
};
