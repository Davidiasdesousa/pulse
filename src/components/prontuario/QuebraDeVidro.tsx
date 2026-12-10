import React, { useState } from "react";
import { ShieldAlert } from "lucide-react";
import { api } from "../../lib/api";
import "../../styles/prontuario.css";

/**
 * Frente PRONT (porte do projeto original): acesso de emergencia ("quebra de vidro") a um
 * paciente fora da carteira do profissional. Justificativa obrigatoria, prazo curto e tudo na
 * trilha de auditoria. A ficha chama quando o servidor recusa por escopo do profissional.
 */
export const QuebraDeVidro: React.FC<{
  patientId: string;
  mensagem: string;
  onLiberado: (msg: string) => void;
}> = ({ patientId, mensagem, onLiberado }) => {
  const [motivo, setMotivo] = useState("");
  const [horas, setHoras] = useState(4);
  const [busy, setBusy] = useState(false);
  const [erro, setErro] = useState("");

  const enviar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || motivo.trim().length < 10) return;
    setBusy(true);
    setErro("");
    try {
      const r = await api.admin.breakGlass(patientId, motivo.trim(), horas);
      setMotivo("");
      onLiberado(`Acesso de emergência registrado na auditoria por ${r.breakGlass.durationHours} h.`);
    } catch (err) {
      setErro(err instanceof Error ? err.message : "Não foi possível liberar o acesso de emergência.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="pr-bg" onSubmit={enviar}>
      <div className="pr-bg-head">
        <ShieldAlert size={20} style={{ color: "#b45309", flexShrink: 0, marginTop: 2 }} />
        <div>
          <h3>Prontuário fora da sua carteira</h3>
          <p>{mensagem}</p>
        </div>
      </div>
      <label className="field" style={{ margin: 0 }}>
        <span className="field-label">Justificativa clínica do acesso de emergência</span>
        <textarea
          className="textarea"
          rows={3}
          required
          minLength={10}
          placeholder="Ex.: intercorrência no plantão, substituição de colega ausente, avaliação conjunta pedida."
          value={motivo}
          onChange={(e) => setMotivo(e.target.value)}
        />
      </label>
      {erro && <div className="p360-feedback-err">{erro}</div>}
      <div className="pr-bg-foot">
        <label className="pr-check">
          Liberar por
          <select className="select" value={horas} onChange={(e) => setHoras(Number(e.target.value))} style={{ width: "auto" }}>
            <option value={2}>2 horas</option>
            <option value={4}>4 horas</option>
            <option value={8}>8 horas</option>
          </select>
        </label>
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy || motivo.trim().length < 10}>
          {busy ? "Registrando…" : "Registrar e abrir o prontuário"}
        </button>
      </div>
      <p className="field-hint" style={{ margin: 0 }}>
        Quem acessou, quando, por quanto tempo e por quê ficam gravados na trilha de auditoria da clínica.
      </p>
    </form>
  );
};
