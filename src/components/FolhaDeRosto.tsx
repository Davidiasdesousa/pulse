import React, { useEffect, useMemo, useState } from "react";
import { Activity, AlertTriangle, ClipboardList, Droplet, FlaskConical, HeartPulse, MapPin, Pill } from "lucide-react";
import { ProblemasPanel } from "./ProblemasPanel";
import { ClinicIcon } from "./ClinicStat";
import { api, type Escuta, type Exame } from "../lib/api";
import { bodyMarkSummary, type BodyMark } from "./BodyMap";
import { EXAME_STATUS_LABEL } from "./ExamesPanel";
import { ResumoEspecialidades } from "./especialidades/ResumoEspecialidades"; // [upstream-esp]
import type { SpecialtyData, SpecialtyKey } from "../lib/especialidades"; // [upstream-esp]

export interface FolhaNote {
  id: string;
  createdAt: string;
  professionalName?: string;
  type?: string;
  subjective?: string;
  assessment?: string;
  plan?: string;
  cidCode?: string;
  cidLabel?: string;
  prescription?: Array<{ drug?: string; medication?: string; dosage: string; instructions: string }>;
  bodyMarks?: BodyMark[];
  specialtyKey?: SpecialtyKey; // [upstream-esp]
  specialtyData?: SpecialtyData; // [upstream-esp]
}

export interface FolhaAppointment {
  id: string;
  startsAt: string;
  status: string;
  escuta?: Escuta;
  risk?: string;
  professional?: { name?: string };
  professionalName?: string;
}

export const RISK_LABEL: Record<string, string> = {
  vermelho: "Emergência",
  amarelo: "Prioridade",
  verde: "Pouco urgente",
  azul: "Não urgente",
};

function dataCurta(iso: string) {
  return new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "short", year: "2-digit" });
}

function imc(peso?: number | null, altura?: number | null) {
  if (!peso || !altura) return null;
  const m = altura / 100;
  return Math.round((peso / (m * m)) * 10) / 10;
}

export function escutaPartes(e: Escuta): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (e.pa) out.push(["PA", `${e.pa} mmHg`]);
  if (e.fc) out.push(["FC", `${e.fc} bpm`]);
  if (e.sat) out.push(["SpO₂", `${e.sat}%`]);
  if (e.temp) out.push(["Temp", `${String(e.temp).replace(".", ",")} °C`]);
  if (e.fr) out.push(["FR", `${e.fr} irpm`]);
  if (e.glicemia) out.push(["Glicemia", `${e.glicemia} mg/dL`]);
  if (e.peso) out.push(["Peso", `${String(e.peso).replace(".", ",")} kg`]);
  const i = imc(e.peso, e.altura);
  if (i) out.push(["IMC", String(i).replace(".", ",")]);
  return out;
}

/**
 * Folha de rosto: o resumo que o profissional ve antes de atender.
 * Alergias, problemas ativos (CIDs), remedios, ultima escuta, exames, regioes do corpo e ultimos atendimentos.
 */
export const FolhaDeRosto: React.FC<{
  patientId: string;
  allergies?: string;
  medications?: string;
  bloodType?: string;
  notes: FolhaNote[];
  appointments: FolhaAppointment[];
  onOpenTab: (tab: "prontuario" | "exames") => void;
  /** Quem atende marca resolvido/voltou; enfermagem só vê. */
  canEditProblems?: boolean;
}> = ({ patientId, allergies, medications, bloodType, notes, appointments, onOpenTab, canEditProblems = false }) => {
  const [exams, setExams] = useState<Exame[]>([]);
  useEffect(() => {
    api.fila
      .exames({ patientId })
      .then((r) => setExams(r.exams))
      .catch(() => setExams([]));
  }, [patientId]);

  const sorted = useMemo(() => [...notes].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [notes]);

  const remedios = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ name: string; dose: string; date: string }> = [];
    for (const n of sorted) {
      for (const r of n.prescription || []) {
        const name = (r.medication || r.drug || "").trim();
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        out.push({ name, dose: [r.dosage, r.instructions].filter(Boolean).join(" · "), date: n.createdAt });
      }
    }
    return out.slice(0, 8);
  }, [sorted]);

  const ultimaEscuta = useMemo(() => {
    const withEscuta = appointments
      .filter((a) => a.escuta && Object.keys(a.escuta).length > 0 && escutaPartes(a.escuta).length + (a.escuta.queixa ? 1 : 0) > 0)
      .sort((a, b) => b.startsAt.localeCompare(a.startsAt));
    return withEscuta[0] || null;
  }, [appointments]);

  const regioes = useMemo(() => {
    const map = new Map<string, BodyMark & { date: string; times: number }>();
    for (const n of sorted) {
      for (const m of n.bodyMarks || []) {
        const key = `${m.view}:${m.region}:${m.kind}`;
        const cur = map.get(key);
        if (cur) cur.times += 1;
        else map.set(key, { ...m, date: n.createdAt, times: 1 });
      }
    }
    return [...map.values()].slice(0, 8);
  }, [sorted]);

  const realAllergy = allergies && !/^(nenhum|nega|nkda|sem alerg)/i.test(allergies.trim()) ? allergies : "";
  const examesAbertos = exams.filter((e) => e.status !== "entregue");

  return (
    <div className="fr-grid">
      <section className={`fr-card fr-alerta${realAllergy ? " is-hot" : ""}`}>
        <header>
          <ClinicIcon name="warningCircle" tone={realAllergy ? "rosa" : "grafite"} size={34} /> Alergias
        </header>
        <p className="fr-big">{realAllergy || allergies || "Não informado"}</p>
        {bloodType && (
          <p className="fr-sub">
            <Droplet size={13} /> Tipo sanguíneo {bloodType}
          </p>
        )}
      </section>

      <section className="fr-card">
        <header>
          <ClinicIcon name="heartbeat" tone="azul" size={34} /> Problemas e condições
        </header>
        <ProblemasPanel patientId={patientId} canEdit={canEditProblems} compact refreshKey={notes.length} />
      </section>

      <section className="fr-card">
        <header>
          <ClinicIcon name="pill" tone="lilas" size={34} /> Medicamentos
        </header>
        {medications && <p className="fr-sub fr-uso">Em uso: {medications}</p>}
        {remedios.length === 0 ? (
          !medications && <p className="fr-empty">Nenhuma receita registrada.</p>
        ) : (
          <ul className="fr-list">
            {remedios.map((r) => (
              <li key={r.name}>
                <span className="fr-text">
                  <strong>{r.name}</strong>
                  {r.dose && <em> {r.dose}</em>}
                </span>
                <span className="fr-meta">{dataCurta(r.date)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="fr-card">
        <header>
          <ClinicIcon name="thermometer" tone="agua" size={34} /> Última escuta inicial
          {ultimaEscuta?.risk && <span className={`fr-risk r-${ultimaEscuta.risk}`}>{RISK_LABEL[ultimaEscuta.risk]}</span>}
        </header>
        {!ultimaEscuta?.escuta ? (
          <p className="fr-empty">Sem sinais vitais registrados.</p>
        ) : (
          <>
            <div className="fr-vitals">
              {escutaPartes(ultimaEscuta.escuta).map(([k, v]) => (
                <div key={k} className="fr-vital">
                  <span>{k}</span>
                  <strong>{v}</strong>
                </div>
              ))}
            </div>
            {ultimaEscuta.escuta.queixa && <p className="fr-sub">“{ultimaEscuta.escuta.queixa}”</p>}
            <p className="fr-meta-line">
              {dataCurta(ultimaEscuta.startsAt)}
              {ultimaEscuta.escuta.por ? ` · ${ultimaEscuta.escuta.por}` : ""}
            </p>
          </>
        )}
      </section>

      <section className="fr-card">
        <header>
          <ClinicIcon name="flask" tone="agua" size={34} /> Exames
          <button type="button" className="fr-link" onClick={() => onOpenTab("exames")}>
            ver todos
          </button>
        </header>
        {examesAbertos.length === 0 ? (
          <p className="fr-empty">Nenhum exame em aberto.</p>
        ) : (
          <ul className="fr-list">
            {examesAbertos.slice(0, 6).map((e) => (
              <li key={e.id}>
                <span className={`ex-dot s-${e.status}`} aria-hidden="true" />
                <span className="fr-text">{e.name}</span>
                <span className={`ex-status s-${e.status}`}>{EXAME_STATUS_LABEL[e.status].split(" · ")[0]}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <ResumoEspecialidades notas={sorted} dataCurta={dataCurta} onAbrirProntuario={() => onOpenTab("prontuario")} /> {/* [upstream-esp] */}

      <section className="fr-card">
        <header>
          <ClinicIcon name="person" tone="menta" size={34} /> Regiões do corpo
        </header>
        {regioes.length === 0 ? (
          <p className="fr-empty">Nada marcado no mapa do corpo.</p>
        ) : (
          <ul className="fr-list">
            {regioes.map((m) => (
              <li key={`${m.view}:${m.region}:${m.kind}`}>
                <span className={`p360-mark-chip k-${m.kind}`}>{bodyMarkSummary(m)}</span>
                <span className="fr-meta">{m.times > 1 ? `${m.times}×` : dataCurta(m.date)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="fr-card fr-wide">
        <header>
          <ClinicIcon name="stethoscope" tone="azul" size={34} /> Últimos atendimentos
          <button type="button" className="fr-link" onClick={() => onOpenTab("prontuario")}>
            abrir prontuário
          </button>
        </header>
        {sorted.length === 0 ? (
          <p className="fr-empty">Primeiro atendimento deste paciente.</p>
        ) : (
          <ol className="fr-timeline">
            {sorted.slice(0, 4).map((n) => (
              <li key={n.id}>
                <span className="fr-when">{dataCurta(n.createdAt)}</span>
                <div>
                  <div className="fr-who">
                    {n.professionalName || "Profissional"}
                    {n.cidCode && <span className="fr-code">{n.cidCode}</span>}
                  </div>
                  <p>{n.assessment || n.subjective || n.plan || "Evolução sem texto (só mapa ou receita)."}</p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
};
