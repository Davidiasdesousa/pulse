import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, ShieldCheck, XCircle } from "lucide-react";
import { api, formatCurrency } from "../../lib/api";
import type { CardioData, FisioData, OdontoData, SpecialtyData, SpecialtyKey } from "../../lib/especialidades";

export interface SusCheckItem {
  code: string;
  title: string;
  status: "ok" | "warn" | "fail";
  message: string;
  suggestion?: string | null;
}

export interface SusValidationState {
  loading: boolean;
  blocking: boolean;
  failMessages: string[];
  warnMessages: string[];
  checks: SusCheckItem[];
  valorSusCents?: number | null;
  exigeApac?: boolean;
}

function calcAge(birthDate?: string): number | null {
  if (!birthDate) return null;
  const d = new Date(birthDate);
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  if (now.getMonth() < d.getMonth() || (now.getMonth() === d.getMonth() && now.getDate() < d.getDate())) age--;
  return age >= 0 && age < 130 ? age : null;
}

export const SusTraceabilityBar: React.FC<{
  specialtyKey: SpecialtyKey;
  cboCode: string;
  sigtapCode?: string;
  cidCode?: string;
  patientBirthDate?: string;
  patientSex?: string;
  patientCpf?: string;
  soap: { subjective: string; objective: string; assessment: string; plan: string };
  specialtyData: SpecialtyData;
  onValidationChange?: (state: SusValidationState) => void;
  /** [upstream-esp] CBO presumido pela função (sem CBO no cadastro): a falha vira aviso, não bloqueia. */
  cboPresumido?: boolean;
}> = ({
  specialtyKey,
  cboCode,
  sigtapCode,
  cidCode,
  patientBirthDate,
  patientSex,
  patientCpf,
  soap,
  specialtyData,
  onValidationChange,
  cboPresumido = false,
}) => {
  const [susState, setSusState] = useState<SusValidationState>({
    loading: false,
    blocking: false,
    failMessages: [],
    warnMessages: [],
    checks: [],
  });

  // Validação oficial em tempo real no motor DATASUS (sus.sqlite)
  useEffect(() => {
    const proc = String(sigtapCode || "").replace(/\D/g, "");
    if (!proc) {
      const empty: SusValidationState = { loading: false, blocking: false, failMessages: [], warnMessages: [], checks: [] };
      setSusState(empty);
      onValidationChange?.(empty);
      return;
    }
    let alive = true;
    setSusState((prev) => ({ ...prev, loading: true }));
    const timer = window.setTimeout(async () => {
      try {
        const res = (await api.sus.validate({
          codigo: proc,
          cbo: cboCode.replace(/\D/g, ""),
          cid: cidCode || "",
          idade: calcAge(patientBirthDate) ?? undefined,
          sexo: patientSex || undefined,
        })) as unknown as {
          checks?: SusCheckItem[];
          procedure?: { valor_amb_cents?: number; valorAmbCents?: number; exig_aut?: string };
        };
        if (!alive) return;
        const checks = res.checks || [];
        const fails = checks.filter((c) => c.status === "fail");
        const warns = checks.filter((c) => c.status === "warn");
        const next: SusValidationState = {
          loading: false,
          blocking: fails.length > 0,
          failMessages: fails.map((c) => `${c.title}: ${c.message}`),
          warnMessages: warns.map((c) => `${c.title}: ${c.message}`),
          checks,
          valorSusCents: res.procedure?.valorAmbCents ?? res.procedure?.valor_amb_cents ?? null,
          exigeApac: res.procedure?.exig_aut === "S",
        };
        setSusState(next);
        onValidationChange?.(next);
      } catch {
        if (!alive) return;
        const fallback: SusValidationState = { loading: false, blocking: false, failMessages: [], warnMessages: [], checks: [] };
        setSusState(fallback);
        onValidationChange?.(fallback);
      }
    }, 240);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [sigtapCode, cidCode, cboCode, patientBirthDate, patientSex, patientCpf]);

  // Checklist de rastreabilidade clínica obrigatória por CBO
  const checklist = useMemo(() => {
    const items: Array<{ label: string; ok: boolean }> = [];
    if (specialtyKey === "cardiologia") {
      const c = specialtyData as CardioData;
      items.push({ label: "PA / FC", ok: Boolean(c.paDir || c.paEsq || c.fc || soap.objective.trim()) });
      items.push({ label: "Hipótese ou CID-10", ok: Boolean(cidCode || soap.assessment.trim()) });
      items.push({ label: "Conduta", ok: Boolean(soap.plan.trim()) });
    } else if (specialtyKey === "odontologia") {
      const o = specialtyData as OdontoData;
      const teethMarked = Object.values(o.teeth || {}).some((t) => t && t.status !== "higido");
      items.push({ label: "Dente ou Exame Intraoral", ok: Boolean(teethMarked || soap.objective.trim()) });
      items.push({ label: "Diagnóstico / CID", ok: Boolean(cidCode || soap.assessment.trim()) });
      items.push({ label: "Conduta / Procedimento", ok: Boolean(soap.plan.trim() || teethMarked) });
    } else if (specialtyKey === "fisioterapia") {
      const f = specialtyData as FisioData;
      items.push({ label: "Sessão / Dor (EVA)", ok: Boolean(f.sessaoAtual || typeof f.evaDor === "number") });
      items.push({ label: "Condutas aplicadas", ok: Boolean((f.condutas && f.condutas.length > 0) || soap.plan.trim()) });
    } else {
      items.push({ label: "Queixa / Exame", ok: Boolean(soap.subjective.trim() || soap.objective.trim()) });
      items.push({ label: "Avaliação / CID", ok: Boolean(cidCode || soap.assessment.trim()) });
      items.push({ label: "Plano / Conduta", ok: Boolean(soap.plan.trim()) });
    }
    return items;
  }, [specialtyKey, specialtyData, soap, cidCode]);

  const doneCount = checklist.filter((i) => i.ok).length;

  return (
    <div className="esp-subbox" style={{ marginBottom: 12 }}>
      <div className="esp-subbox-head">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <ShieldCheck size={14} /> Rastreabilidade Clínica & Regras SUS{cboCode ? ` (CBO ${cboCode})` : ""}
        </span>
        <span className="esp-card-sub">
          {doneCount}/{checklist.length} itens obrigatórios preenchidos
        </span>
      </div>

      <div className="esp-chips">
        {checklist.map((item) => (
          <span
            key={item.label}
            className="esp-chip"
            style={{
              cursor: "default",
              borderColor: item.ok ? "rgba(22, 163, 74, 0.45)" : undefined,
              color: item.ok ? "#15803d" : undefined,
            }}
          >
            {item.ok ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
            {item.label}
          </span>
        ))}
      </div>

      {sigtapCode && (
        <div className="esp-alerts" style={{ marginTop: 4 }}>
          {susState.loading ? (
            <div className="esp-alert is-info">Validando procedimento SIGTAP {sigtapCode}{cboCode ? ` contra o CBO ${cboCode}` : ""} na base DATASUS...</div>
          ) : susState.blocking ? (
            <div className={`esp-alert ${cboPresumido ? "is-warn" : "is-err"}`}>
              <div>
                <strong>
                  <XCircle size={13} style={{ verticalAlign: "-2px" }} />{" "}
                  {cboPresumido
                    ? "Risco de glosa SUS: confira o CBO no cadastro do profissional"
                    : "Bloqueio Anti-Glosa SUS (CBO × SIGTAP × CID)"}
                </strong>
                {susState.failMessages.map((msg, i) => (
                  <div key={i} className="esp-card-sub">{msg}</div>
                ))}
              </div>
            </div>
          ) : susState.warnMessages.length > 0 ? (
            <div className="esp-alert is-warn">
              <div>
                <strong><AlertTriangle size={13} style={{ verticalAlign: "-2px" }} /> Atenção SUS ({sigtapCode})</strong>
                {susState.warnMessages.map((msg, i) => (
                  <div key={i} className="esp-card-sub">{msg}</div>
                ))}
              </div>
            </div>
          ) : susState.checks.length > 0 ? (
            <div className="esp-alert is-info" style={{ borderColor: "rgba(22, 163, 74, 0.4)", background: "rgba(22, 163, 74, 0.07)" }}>
              <div>
                <strong><CheckCircle2 size={13} style={{ verticalAlign: "-2px" }} /> Compatível com o SUS · 0 risco de glosa</strong>
                <div className="esp-card-sub">
                  Procedimento {sigtapCode} validado{cboCode ? ` para CBO ${cboCode}` : ""}
                  {susState.valorSusCents ? ` · Tabela SUS: ${formatCurrency(susState.valorSusCents)}` : ""}
                  {susState.exigeApac ? " · Exige APAC" : " · BPA"}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
};
