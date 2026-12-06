import React, { useState } from "react";
import { Plus, X } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { centavosDe, mascaraDinheiro, mascaraTelefone, telefoneValido } from "../lib/mascaras";

/** Etapas do funil, na ordem do Kanban (o servidor devolve a lista em `stages`). */
export type EtapaFunil = { key: string; label: string };

const ETAPAS_PADRAO: EtapaFunil[] = [
  { key: "lead_site", label: "Lead do Site" },
  { key: "agendado", label: "Agendado" },
  { key: "confirmado", label: "Confirmado (Pix)" },
  { key: "avaliado", label: "Avaliado" },
  { key: "em_tratamento", label: "Em Tratamento" },
  { key: "retorno_vip", label: "Retorno VIP" },
];

const VAZIO = { name: "", phone: "", email: "", stage: "lead_site", estimatedValueReais: "450,00", chiefComplaint: "" };

/**
 * Cadastro de paciente (Kanban e lista de Pacientes). O WhatsApp com DDD é obrigatório: é a chave
 * do paciente na clínica, e sem ele o servidor recusa (INVALID_PHONE). O erro da API aparece aqui.
 */
export const NovoPacienteDrawer: React.FC<{
  stages?: EtapaFunil[];
  /** Mostra "Valor potencial" (quem não vê dinheiro não preenche). */
  comValor?: boolean;
  onClose: () => void;
  onCreated: (patientId: string | null) => void | Promise<void>;
}> = ({ stages, comValor = true, onClose, onCreated }) => {
  const etapas = stages?.length ? stages : ETAPAS_PADRAO;
  const [form, setForm] = useState(VAZIO);
  const [erro, setErro] = useState("");
  const [busy, setBusy] = useState(false);

  const salvar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!form.name.trim()) {
      setErro("Informe o nome do paciente.");
      return;
    }
    if (!telefoneValido(form.phone)) {
      setErro("Informe o WhatsApp/telefone com DDD, ex.: (11) 99999-9999.");
      return;
    }
    setBusy(true);
    setErro("");
    let id: string | null = null;
    try {
      const r = (await api.admin.createPatient({
        name: form.name.trim(),
        phone: form.phone.trim(),
        email: form.email.trim(),
        stage: form.stage,
        ...(comValor ? { estimatedValueCents: centavosDe(form.estimatedValueReais) } : {}),
        chiefComplaint: form.chiefComplaint.trim(),
      })) as { patient?: { id?: string } };
      id = r.patient?.id || null;
    } catch (err) {
      setErro(err instanceof ApiError ? err.message : "Não foi possível salvar o paciente. Tente de novo.");
      setBusy(false);
      return;
    }
    setBusy(false);
    setForm(VAZIO);
    await onCreated(id);
  };

  return (
    <div
      className="drawer-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="drawer" role="dialog" aria-modal="true" aria-label="Novo paciente">
        <div className="drawer-head">
          <h2>Novo paciente</h2>
          <button type="button" className="pulso-icon-btn" onClick={onClose} aria-label="Fechar">
            <X size={18} />
          </button>
        </div>
        <form className="drawer-body" onSubmit={salvar} style={{ display: "grid", gap: 12 }}>
          <div>
            <label className="field-label" htmlFor="np-nome">Nome completo *</label>
            <input id="np-nome" className="input" required autoFocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </div>
          <div>
            <label className="field-label" htmlFor="np-fone">WhatsApp *</label>
            <input
              id="np-fone"
              className="input mono"
              type="tel"
              inputMode="tel"
              required
              placeholder="(11) 99999-9999"
              value={form.phone}
              onChange={(e) => setForm({ ...form, phone: mascaraTelefone(e.target.value) })}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="np-email">E-mail</label>
            <input id="np-email" className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </div>
          <div>
            <label className="field-label" htmlFor="np-etapa">Etapa inicial</label>
            <select id="np-etapa" className="select" value={form.stage} onChange={(e) => setForm({ ...form, stage: e.target.value })}>
              {etapas.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>
          {comValor && (
            <div>
              <label className="field-label" htmlFor="np-valor">Valor potencial (R$)</label>
              <input
                id="np-valor"
                className="input mono"
                inputMode="decimal"
                placeholder="0,00"
                value={form.estimatedValueReais}
                onChange={(e) => setForm({ ...form, estimatedValueReais: mascaraDinheiro(e.target.value) })}
              />
            </div>
          )}
          <div>
            <label className="field-label" htmlFor="np-queixa">Queixa / Interesse</label>
            <textarea id="np-queixa" className="textarea" rows={2} value={form.chiefComplaint} onChange={(e) => setForm({ ...form, chiefComplaint: e.target.value })} />
          </div>
          {erro && (
            <p className="p360-feedback-err" role="alert" style={{ margin: 0 }}>
              {erro}
            </p>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            <Plus size={15} /> {busy ? "Salvando…" : "Salvar paciente"}
          </button>
        </form>
      </div>
    </div>
  );
};
