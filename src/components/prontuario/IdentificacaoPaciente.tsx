import React from "react";
import { mascaraCep, mascaraCns, mascaraTelefone, soDigitos } from "../../lib/mascaras";
import "../../styles/prontuario.css";

/**
 * Frente PRONT (porte do projeto original): identificacao do paciente no padrao CADSUS/e-SUS
 * (sexo, CNS, nome da mae, nome social, raca/cor, nacionalidade, endereco e contato de
 * emergencia). Campos de cadastro: a recepcao preenche. Entra dentro do .p360-form-grid da ficha.
 */

export interface IdentificacaoApi {
  sex?: string;
  cns?: string;
  motherName?: string;
  socialName?: string;
  raceColor?: string;
  nationality?: string;
  address?: { cep?: string; street?: string; number?: string; complement?: string; neighborhood?: string; city?: string; cityIbge?: string; state?: string };
  addressLine?: string;
  emergencyContact?: { name?: string; relationship?: string; phone?: string; isLegalGuardian?: boolean };
}

export interface IdentForm {
  sex: string;
  cns: string;
  motherName: string;
  socialName: string;
  raceColor: string;
  nationality: string;
  cep: string;
  street: string;
  number: string;
  complement: string;
  neighborhood: string;
  city: string;
  cityIbge: string;
  state: string;
  emergName: string;
  emergRelationship: string;
  emergPhone: string;
  emergIsLegalGuardian: boolean;
}

export const identVazia = (): IdentForm => ({
  sex: "",
  cns: "",
  motherName: "",
  socialName: "",
  raceColor: "",
  nationality: "010",
  cep: "",
  street: "",
  number: "",
  complement: "",
  neighborhood: "",
  city: "",
  cityIbge: "",
  state: "",
  emergName: "",
  emergRelationship: "",
  emergPhone: "",
  emergIsLegalGuardian: false,
});

export function identDoPaciente(p?: IdentificacaoApi | null): IdentForm {
  const a = p?.address || {};
  const c = p?.emergencyContact || {};
  return {
    sex: p?.sex || "",
    cns: mascaraCns(p?.cns || ""),
    motherName: p?.motherName || "",
    socialName: p?.socialName || "",
    raceColor: p?.raceColor || "",
    nationality: p?.nationality || "010",
    cep: mascaraCep(a.cep || ""),
    street: a.street || "",
    number: a.number || "",
    complement: a.complement || "",
    neighborhood: a.neighborhood || "",
    city: a.city || "",
    cityIbge: a.cityIbge || "",
    state: a.state || "",
    emergName: c.name || "",
    emergRelationship: c.relationship || "",
    emergPhone: mascaraTelefone(c.phone || ""),
    emergIsLegalGuardian: Boolean(c.isLegalGuardian),
  };
}

/** Corpo do PATCH/POST do paciente (o servidor guarda so os digitos de CNS, CEP e telefone). */
export function identParaApi(f: IdentForm) {
  return {
    sex: f.sex,
    cns: soDigitos(f.cns),
    motherName: f.motherName,
    socialName: f.socialName,
    raceColor: f.raceColor,
    nationality: f.nationality,
    address: {
      cep: soDigitos(f.cep),
      street: f.street,
      number: f.number,
      complement: f.complement,
      neighborhood: f.neighborhood,
      city: f.city,
      cityIbge: soDigitos(f.cityIbge),
      state: f.state,
    },
    emergencyContact: { name: f.emergName, relationship: f.emergRelationship, phone: soDigitos(f.emergPhone), isLegalGuardian: f.emergIsLegalGuardian },
  };
}

const UFS = ["AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO"];

export const IdentificacaoCampos: React.FC<{ value: IdentForm; onChange: (v: IdentForm) => void }> = ({ value: f, onChange }) => {
  const set = (patch: Partial<IdentForm>) => onChange({ ...f, ...patch });
  return (
    <>
      <div className="pr-ident-sep">
        <strong>Identificação (CADSUS / e-SUS)</strong>
      </div>
      <div>
        <label className="field-label">Nome social (opcional)</label>
        <input className="input" value={f.socialName} onChange={(e) => set({ socialName: e.target.value })} />
      </div>
      <div>
        <label className="field-label">Sexo</label>
        <select className="select" value={f.sex} onChange={(e) => set({ sex: e.target.value })}>
          <option value="">Não informado</option>
          <option value="F">Feminino</option>
          <option value="M">Masculino</option>
          <option value="I">Indeterminado</option>
          <option value="O">Outro</option>
        </select>
      </div>
      <div>
        <label className="field-label">CNS (Cartão Nacional de Saúde)</label>
        <input className="input mono" inputMode="numeric" placeholder="000 0000 0000 0000" value={f.cns} onChange={(e) => set({ cns: mascaraCns(e.target.value) })} />
      </div>
      <div>
        <label className="field-label">Nome da mãe</label>
        <input className="input" value={f.motherName} onChange={(e) => set({ motherName: e.target.value })} />
      </div>
      <div>
        <label className="field-label">Raça/cor (IBGE)</label>
        <select className="select" value={f.raceColor} onChange={(e) => set({ raceColor: e.target.value })}>
          <option value="">Não informado</option>
          <option value="01">Branca</option>
          <option value="02">Preta</option>
          <option value="03">Parda</option>
          <option value="04">Amarela</option>
          <option value="05">Indígena</option>
          <option value="99">Sem informação</option>
        </select>
      </div>
      <div>
        <label className="field-label">Nacionalidade</label>
        <select className="select" value={f.nationality} onChange={(e) => set({ nationality: e.target.value })}>
          <option value="010">Brasileira</option>
          <option value="020">Naturalizada</option>
          <option value="030">Estrangeira</option>
        </select>
      </div>

      <div className="pr-ident-sep">
        <strong>Endereço (receita controlada e BPA)</strong>
      </div>
      <div>
        <label className="field-label">CEP</label>
        <input className="input mono" inputMode="numeric" placeholder="00000-000" value={f.cep} onChange={(e) => set({ cep: mascaraCep(e.target.value) })} />
      </div>
      <div>
        <label className="field-label">Logradouro</label>
        <input className="input" placeholder="Rua, avenida…" value={f.street} onChange={(e) => set({ street: e.target.value })} />
      </div>
      <div>
        <label className="field-label">Número</label>
        <input className="input" value={f.number} onChange={(e) => set({ number: e.target.value })} />
      </div>
      <div>
        <label className="field-label">Complemento</label>
        <input className="input" placeholder="Apto, bloco…" value={f.complement} onChange={(e) => set({ complement: e.target.value })} />
      </div>
      <div>
        <label className="field-label">Bairro</label>
        <input className="input" value={f.neighborhood} onChange={(e) => set({ neighborhood: e.target.value })} />
      </div>
      <div>
        <label className="field-label">Município</label>
        <input className="input" value={f.city} onChange={(e) => set({ city: e.target.value })} />
      </div>
      <div>
        <label className="field-label">UF</label>
        <select className="select" value={f.state} onChange={(e) => set({ state: e.target.value })}>
          <option value="">UF</option>
          {UFS.map((uf) => (
            <option key={uf} value={uf}>
              {uf}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className="field-label">Código IBGE do município (opcional)</label>
        <input className="input mono" inputMode="numeric" placeholder="3550308" value={f.cityIbge} onChange={(e) => set({ cityIbge: soDigitos(e.target.value).slice(0, 7) })} />
      </div>

      <div className="pr-ident-sep">
        <strong>Contato de emergência / responsável legal</strong>
      </div>
      <div>
        <label className="field-label">Nome</label>
        <input className="input" value={f.emergName} onChange={(e) => set({ emergName: e.target.value })} />
      </div>
      <div>
        <label className="field-label">Vínculo</label>
        <input className="input" placeholder="Mãe, cônjuge, curador…" value={f.emergRelationship} onChange={(e) => set({ emergRelationship: e.target.value })} />
      </div>
      <div>
        <label className="field-label">Telefone</label>
        <input
          className="input mono"
          type="tel"
          inputMode="tel"
          placeholder="(11) 99999-9999"
          value={f.emergPhone}
          onChange={(e) => set({ emergPhone: mascaraTelefone(e.target.value) })}
        />
      </div>
      <div style={{ display: "flex", alignItems: "flex-end", paddingBottom: 6 }}>
        <label className="pr-check">
          <input type="checkbox" checked={f.emergIsLegalGuardian} onChange={(e) => set({ emergIsLegalGuardian: e.target.checked })} /> Responsável legal (menor ou curatelado)
        </label>
      </div>
    </>
  );
};
