import React, { useState } from "react";
import { FilePlus2, Lock, Trash2 } from "lucide-react";
import { api } from "../../lib/api";
import { SigtapPicker } from "../SigtapPicker";
import { CidPicker } from "../CidPicker";
import "../../styles/prontuario.css";

/**
 * Frente PRONT (porte do projeto original): situacao da evolucao no prontuario.
 * - Rascunho: o autor finaliza (depois disso nao muda mais) ou apaga.
 * - Finalizada: imutavel; correcao ou complemento so por adendo/retificacao, com motivo. A
 *   retificacao do faturamento SUS (SIGTAP/CID) e opcional; o CID so quem atende.
 */
export interface NotaStatus {
  id: string;
  status?: "draft" | "finalized";
  noteType?: string;
  parentNoteId?: string | null;
  amendmentReason?: string;
  professionalId?: string | null;
  finalizedAt?: string | null;
}

export const StatusDaEvolucao: React.FC<{ note: NotaStatus }> = ({ note }) => {
  if (note.noteType === "amendment") return <span className="pr-status is-amend">Adendo</span>;
  if (note.status === "draft") return <span className="pr-status is-draft">Rascunho</span>;
  return (
    <span className="pr-status is-final" title="Finalizada: não pode ser alterada; registre um adendo">
      <Lock size={11} /> Finalizada
    </span>
  );
};

export const EvolucaoAcoes: React.FC<{
  patientId: string;
  note: NotaStatus;
  myProfessionalId: string;
  onChanged: (msg: string) => void;
  onErro: (msg: string) => void;
}> = ({ patientId, note, myProfessionalId, onChanged, onErro }) => {
  const [aberto, setAberto] = useState(false);
  const [motivo, setMotivo] = useState("");
  const [texto, setTexto] = useState("");
  const [comSus, setComSus] = useState(false);
  const [sigtap, setSigtap] = useState({ code: "", name: "" });
  const [cid, setCid] = useState({ code: "", name: "" });
  const [busy, setBusy] = useState(false);
  const autor = !note.professionalId || note.professionalId === myProfessionalId;

  const rodar = async (fn: () => Promise<unknown>, ok: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      onChanged(ok);
    } catch (err) {
      onErro(err instanceof Error ? err.message : "Não foi possível concluir.");
    } finally {
      setBusy(false);
    }
  };

  if (note.status === "draft") {
    if (!autor) return null;
    return (
      <>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy}
          onClick={() => {
            if (!window.confirm("Finalizar esta evolução? Depois disso ela não pode ser alterada (só por adendo).")) return;
            void rodar(() => api.admin.updateClinicalNote(patientId, note.id, { status: "finalized" }), "Evolução finalizada.");
          }}
        >
          <Lock size={13} /> Finalizar
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={() => {
            if (!window.confirm("Apagar este rascunho?")) return;
            void rodar(() => api.admin.deleteClinicalNote(patientId, note.id), "Rascunho apagado.");
          }}
        >
          <Trash2 size={13} /> Apagar
        </button>
      </>
    );
  }

  const enviar = (e: React.FormEvent) => {
    e.preventDefault();
    if (motivo.trim().length < 3 || texto.trim().length < 3) {
      onErro("Informe o motivo e o texto do adendo.");
      return;
    }
    void rodar(async () => {
      await api.admin.addNoteAmendment(patientId, note.id, {
        reason: motivo.trim(),
        content: texto.trim(),
        ...(comSus && sigtap.code ? { sigtapCode: sigtap.code, sigtapLabel: sigtap.name } : {}),
        ...(comSus && cid.code ? { cidCode: cid.code, cidLabel: cid.name } : {}),
      });
      setAberto(false);
      setMotivo("");
      setTexto("");
      setComSus(false);
      setSigtap({ code: "", name: "" });
      setCid({ code: "", name: "" });
    }, "Adendo registrado. A evolução original continua como estava.");
  };

  return (
    <>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAberto((x) => !x)}>
        <FilePlus2 size={13} /> Adendo
      </button>
      {aberto && (
        <form className="pr-amend-form" onSubmit={enviar} style={{ flexBasis: "100%" }}>
          <label>
            <span className="field-label">Motivo</span>
            <input className="input" required placeholder="Ex.: resultado de exame recebido, correção de dado" value={motivo} onChange={(e) => setMotivo(e.target.value)} />
          </label>
          <label>
            <span className="field-label">Texto do adendo</span>
            <textarea className="textarea" rows={3} required value={texto} onChange={(e) => setTexto(e.target.value)} />
          </label>
          <label className="pr-check">
            <input type="checkbox" checked={comSus} onChange={(e) => setComSus(e.target.checked)} /> Retificar o faturamento SUS (procedimento ou CID)
          </label>
          {comSus && (
            <div className="pr-amend-sus">
              <SigtapPicker code={sigtap.code} name={sigtap.name} onPick={(code, name) => setSigtap({ code, name })} />
              {myProfessionalId ? (
                <CidPicker code={cid.code} name={cid.name} onPick={(code, name) => setCid({ code, name })} />
              ) : (
                <p className="field-hint">O CID é diagnóstico: só o profissional que atende retifica.</p>
              )}
            </div>
          )}
          <div className="pr-row">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAberto(false)}>
              Cancelar
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
              Registrar adendo
            </button>
          </div>
        </form>
      )}
    </>
  );
};
