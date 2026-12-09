// [upstream-sus] Dados do profissional (portado do projeto original), com as máscaras do fork.
import React from "react";
import { CheckCircle2, CircleAlert } from "lucide-react";
import type { DadosProfissionalInput, ProfissionalDados } from "../lib/api";
import { cnsValido, cpfValido, mascaraCns, mascaraCpf, mascaraIne, soDigitos } from "../lib/mascaras";
import { CboPicker } from "./CboPicker";
import "../styles/dados-profissional.css";

export const UFS = ["AC", "AL", "AM", "AP", "BA", "CE", "DF", "ES", "GO", "MA", "MG", "MS", "MT", "PA", "PB", "PE", "PI", "PR", "RJ", "RN", "RO", "RR", "RS", "SC", "SE", "SP", "TO"];
const CONSELHOS = ["CRM", "CRO", "CREFITO"];

export const dadosVazios = (): DadosProfissionalInput => ({
  cboCode: "",
  professionalRole: "",
  council: "",
  councilUf: "",
  councilNumber: "",
  cpf: "",
  cns: "",
  ine: "",
});

export const dadosDe = (p?: Partial<ProfissionalDados> | null): DadosProfissionalInput => ({
  cboCode: p?.cboLiberado ? p.cboCode || "" : "",
  professionalRole: p?.role || "",
  council: p?.council || "",
  councilUf: p?.councilUf || "",
  councilNumber: p?.councilNumber || "",
  cpf: p?.cpf || "",
  cns: p?.cns || "",
  ine: p?.ine || "",
});

/** O que falta para os atendimentos dessa pessoa entrarem no BPA. */
export function faltasBpa(d: DadosProfissionalInput) {
  const out: string[] = [];
  if (!d.cboCode) out.push("CBO");
  if (!cnsValido(d.cns)) out.push("CNS");
  return out;
}

/** Só os dados que o servidor guarda (dígitos nos documentos). */
export function dadosParaEnviar(d: DadosProfissionalInput): DadosProfissionalInput {
  return { ...d, cpf: soDigitos(d.cpf), cns: soDigitos(d.cns), ine: soDigitos(d.ine) };
}

/**
 * Dados do profissional para a agenda, o prontuário e o BPA automático:
 * CBO (lista oficial liberada), conselho, CPF, CNS e INE da equipe.
 */
export const DadosProfissional: React.FC<{
  value: DadosProfissionalInput;
  onChange: (next: DadosProfissionalInput) => void;
  idPrefix: string;
  /** Clínica que não atende SUS: sem CPF, CNS, INE nem aviso do BPA. */
  semSus?: boolean;
}> = ({ value: d, onChange, idPrefix, semSus = false }) => {
  const set = (patch: Partial<DadosProfissionalInput>) => onChange({ ...d, ...patch });
  const cpfErro = Boolean(d.cpf) && soDigitos(d.cpf).length === 11 && !cpfValido(d.cpf);
  const cnsErro = Boolean(d.cns) && soDigitos(d.cns).length === 15 && !cnsValido(d.cns);
  const faltas = faltasBpa(d);

  return (
    <div className="dp">
      <div className="dp-grid">
        <div className="field dp-wide">
          <label className="field-label" htmlFor={`${idPrefix}-cbo`}>Profissão (CBO)</label>
          <CboPicker
            id={`${idPrefix}-cbo`}
            required
            value={d.cboCode}
            onChange={(cboCode, info) =>
              set({
                cboCode,
                council: info?.grupo.conselho || d.council,
                professionalRole: d.professionalRole || info?.descricao || "",
              })
            }
          />
        </div>
        <div className="field dp-wide">
          <label className="field-label" htmlFor={`${idPrefix}-esp`}>Como aparece na agenda e no site</label>
          <input id={`${idPrefix}-esp`} className="input" placeholder="Ex.: Clínica médica e longevidade" maxLength={120} value={d.professionalRole} onChange={(e) => set({ professionalRole: e.target.value })} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${idPrefix}-cons`}>Conselho</label>
          <select id={`${idPrefix}-cons`} className="select" value={d.council} onChange={(e) => set({ council: e.target.value })}>
            <option value="">—</option>
            {CONSELHOS.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${idPrefix}-uf`}>UF</label>
          <select id={`${idPrefix}-uf`} className="select" value={d.councilUf} onChange={(e) => set({ councilUf: e.target.value })}>
            <option value="">—</option>
            {UFS.map((u) => <option key={u} value={u}>{u}</option>)}
          </select>
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${idPrefix}-num`}>Nº no conselho</label>
          <input id={`${idPrefix}-num`} className="input mono" maxLength={15} placeholder="123456" value={d.councilNumber} onChange={(e) => set({ councilNumber: e.target.value.toUpperCase() })} />
        </div>
        {!semSus && (
          <>
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-cpf`}>CPF</label>
              <input id={`${idPrefix}-cpf`} className={`input mono${cpfErro ? " is-invalid" : ""}`} inputMode="numeric" placeholder="000.000.000-00" value={mascaraCpf(d.cpf)} onChange={(e) => set({ cpf: soDigitos(e.target.value).slice(0, 11) })} aria-invalid={cpfErro} />
              {cpfErro && <span className="field-hint dp-err">CPF não confere.</span>}
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-cns`}>CNS (cartão do SUS)</label>
              <input id={`${idPrefix}-cns`} className={`input mono${cnsErro ? " is-invalid" : ""}`} inputMode="numeric" placeholder="000 0000 0000 0000" value={mascaraCns(d.cns)} onChange={(e) => set({ cns: soDigitos(e.target.value).slice(0, 15) })} aria-invalid={cnsErro} />
              {cnsErro && <span className="field-hint dp-err">CNS não confere.</span>}
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`${idPrefix}-ine`}>INE da equipe <small>(se a prefeitura pedir)</small></label>
              <input id={`${idPrefix}-ine`} className="input mono" inputMode="numeric" maxLength={10} placeholder="10 números" value={mascaraIne(d.ine)} onChange={(e) => set({ ine: mascaraIne(e.target.value) })} />
            </div>
          </>
        )}
      </div>
      {!semSus && (
        <p className={`dp-bpa${faltas.length ? " is-warn" : " is-ok"}`}>
          {faltas.length ? <CircleAlert size={15} /> : <CheckCircle2 size={15} />}
          {faltas.length
            ? `Para o BPA automático falta: ${faltas.join(" e ")}. Sem isso, os atendimentos desta pessoa ficam pendentes.`
            : "Pronto para o BPA automático: os atendimentos desta pessoa entram no arquivo do mês."}
        </p>
      )}
    </div>
  );
};
