import React, { useMemo, useState } from "react";
import { Printer, X } from "lucide-react";
import { bodyMarkSummary, type BodyMark } from "./BodyMap";
import { formataTelefone, mascaraCpfCnpj, soDigitos, telefoneValido } from "../lib/mascaras";
import "../styles/documento-clinico.css";

/** Telefone da clínica é texto livre: só formata quando é um número só. */
const telefoneDaClinica = (v: string) => (telefoneValido(v) ? formataTelefone(v) : v);
/** CPF salvo pode vir cru ou digitado: formata quando tem 11 ou 14 dígitos. */
const cpfLegivel = (v: string) => ([11, 14].includes(soDigitos(v).length) ? mascaraCpfCnpj(v) : v);

export type DocKind = "receita" | "atestado" | "guia" | "relatorio";

export interface DocNote {
  id: string;
  createdAt: string;
  professionalName?: string;
  professionalRole?: string;
  professionalRegistry?: string;
  subjective?: string;
  objective?: string;
  assessment?: string;
  plan?: string;
  cidCode?: string;
  cidLabel?: string;
  sigtapCode?: string;
  sigtapLabel?: string;
  prescription?: Array<{ drug?: string; medication?: string; dosage: string; instructions: string }>;
  bodyMarks?: BodyMark[];
}

export interface DocClinic {
  name?: string;
  logoUrl?: string;
  specialty?: string;
  address?: string;
  city?: string;
  state?: string;
  phone?: string;
  email?: string;
}

export interface DocPatient {
  name: string;
  cpf?: string;
  birthDate?: string;
  phone?: string;
}

const EXTENSO = ["zero", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove", "dez", "onze", "doze", "treze", "catorze", "quinze", "dezesseis", "dezessete", "dezoito", "dezenove", "vinte"];
const porExtenso = (n: number) => (n <= 20 ? EXTENSO[n] : n === 30 ? "trinta" : n < 30 ? `vinte e ${EXTENSO[n - 20]}` : String(n));

const dataLonga = (d: Date) => d.toLocaleDateString("pt-BR", { day: "numeric", month: "long", year: "numeric" });
const dataCurta = (d: Date) => d.toLocaleDateString("pt-BR");
const horaDe = (d: Date) => d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
const idadeDe = (iso?: string) => {
  if (!iso) return null;
  const b = new Date(`${iso.slice(0, 10)}T12:00:00`);
  if (Number.isNaN(b.getTime())) return null;
  const h = new Date();
  let a = h.getFullYear() - b.getFullYear();
  if (h.getMonth() < b.getMonth() || (h.getMonth() === b.getMonth() && h.getDate() < b.getDate())) a -= 1;
  return a >= 0 && a < 130 ? a : null;
};
const somaDias = (d: Date, n: number) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
const isoDia = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const TITULO: Record<DocKind, string> = {
  receita: "Receituário",
  atestado: "Atestado",
  guia: "Guia de encaminhamento",
  relatorio: "Relatório do atendimento",
};

type TipoAtestado = "comparecimento" | "afastamento" | "acompanhante";

/**
 * Documento do atendimento em A4: atestado, receita, guia e relatório.
 * À esquerda, o que muda o texto (tipo de atestado, dias, horário, destino...);
 * à direita, a folha pronta para imprimir ou salvar em PDF.
 */
export const DocumentoClinico: React.FC<{
  kind: DocKind;
  note: DocNote;
  clinic?: DocClinic;
  patient: DocPatient;
  onClose: () => void;
}> = ({ kind, note, clinic, patient, onClose }) => {
  const atendido = useMemo(() => new Date(note.createdAt), [note.createdAt]);
  const idade = idadeDe(patient.birthDate);

  // Atestado
  const [tipo, setTipo] = useState<TipoAtestado>("comparecimento");
  const [chegada, setChegada] = useState(() => horaDe(atendido));
  const [saida, setSaida] = useState(() => horaDe(new Date(atendido.getTime() + 60 * 60_000)));
  const [dias, setDias] = useState(1);
  const [inicio, setInicio] = useState(() => isoDia(atendido));
  const [comCid, setComCid] = useState(false);
  const [acompanhante, setAcompanhante] = useState("");
  // Guia
  const [destino, setDestino] = useState("");
  const [prioridade, setPrioridade] = useState<"Eletiva" | "Prioritária" | "Urgente">("Eletiva");
  const [motivo, setMotivo] = useState(() => note.assessment || "");
  const [resumo, setResumo] = useState(() => [note.subjective, note.objective].filter(Boolean).join("\n\n"));
  // Receita
  const [prescricaoLivre, setPrescricaoLivre] = useState(() => ((note.prescription || []).length ? "" : note.plan || ""));
  // Todos
  const [obs, setObs] = useState("");

  const cid = note.cidCode ? `${note.cidCode}${note.cidLabel ? ` · ${note.cidLabel}` : ""}` : "";
  const inicioData = new Date(`${inicio}T12:00:00`);
  const fimData = somaDias(inicioData, Math.max(1, dias) - 1);
  const cpf = patient.cpf ? `, CPF ${cpfLegivel(patient.cpf)},` : "";

  const textoAtestado = (() => {
    if (tipo === "comparecimento")
      return `Declaro, para os devidos fins, que ${patient.name}${cpf} esteve em atendimento neste serviço no dia ${dataCurta(atendido)}, das ${chegada} às ${saida}.`;
    if (tipo === "acompanhante")
      return `Declaro, para os devidos fins, que ${acompanhante.trim() || "________________________"} esteve neste serviço no dia ${dataCurta(atendido)}, das ${chegada} às ${saida}, acompanhando ${patient.name}${cpf ? cpf.replace(/,$/, "") : ""} em atendimento.`;
    const n = Math.max(1, dias);
    return `Atesto, para os devidos fins, que ${patient.name}${cpf} esteve sob meus cuidados profissionais no dia ${dataCurta(atendido)} e necessita de ${n} (${porExtenso(n)}) dia${n > 1 ? "s" : ""} de afastamento de suas atividades, ${n > 1 ? `de ${dataCurta(inicioData)} a ${dataCurta(fimData)}` : `no dia ${dataCurta(inicioData)}`}.`;
  })();

  const tituloFolha =
    kind === "atestado" ? (tipo === "afastamento" ? "Atestado" : tipo === "acompanhante" ? "Declaração de acompanhante" : "Declaração de comparecimento") : TITULO[kind];

  const rx = note.prescription || [];
  const marcas = (note.bodyMarks || []).map(bodyMarkSummary).join("; ");
  const assinatura = [note.professionalRole, note.professionalRegistry].filter(Boolean).join(" · ");
  const local = clinic?.city ? `${clinic.city}${clinic.state ? `/${clinic.state}` : ""}, ${dataLonga(new Date())}.` : `${dataLonga(new Date())}.`;

  return (
    <div className="print-a4-overlay dc-overlay">
      <div className="print-a4-toolbar dc-toolbar no-print">
        <strong>{TITULO[kind]} · {patient.name}</strong>
        <div className="dc-toolbar-btns">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => window.print()}>
            <Printer size={14} /> Imprimir ou salvar PDF
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Fechar">
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="dc-wrap">
        <aside className="dc-side no-print" aria-label="Ajustes do documento">
          {kind === "atestado" && (
            <>
              <span className="dc-label">Tipo</span>
              <div className="dc-seg" role="radiogroup">
                {(
                  [
                    ["comparecimento", "Presença"],
                    ["afastamento", "Afastamento"],
                    ["acompanhante", "Acompanhante"],
                  ] as const
                ).map(([v, l]) => (
                  <button key={v} type="button" role="radio" aria-checked={tipo === v} className={tipo === v ? "is-on" : ""} onClick={() => setTipo(v)}>
                    {l}
                  </button>
                ))}
              </div>
              {tipo !== "afastamento" ? (
                <div className="dc-row">
                  <label>
                    <span className="dc-label">Chegou</span>
                    <input className="input" type="time" value={chegada} onChange={(e) => setChegada(e.target.value)} />
                  </label>
                  <label>
                    <span className="dc-label">Saiu</span>
                    <input className="input" type="time" value={saida} onChange={(e) => setSaida(e.target.value)} />
                  </label>
                </div>
              ) : (
                <div className="dc-row">
                  <label>
                    <span className="dc-label">Dias</span>
                    <input className="input" type="number" min={1} max={30} value={dias} onChange={(e) => setDias(Math.min(30, Math.max(1, Number(e.target.value) || 1)))} />
                  </label>
                  <label>
                    <span className="dc-label">A partir de</span>
                    <input className="input" type="date" value={inicio} onChange={(e) => setInicio(e.target.value || isoDia(atendido))} />
                  </label>
                </div>
              )}
              {tipo === "acompanhante" && (
                <label>
                  <span className="dc-label">Nome do acompanhante</span>
                  <input className="input" value={acompanhante} onChange={(e) => setAcompanhante(e.target.value)} placeholder="Quem veio junto" />
                </label>
              )}
              {cid && tipo === "afastamento" && (
                <label className="dc-check">
                  <input type="checkbox" checked={comCid} onChange={(e) => setComCid(e.target.checked)} />
                  <span>
                    Pôr o CID ({note.cidCode})
                    <small>Só com autorização do paciente (CFM 1.658/2002).</small>
                  </span>
                </label>
              )}
            </>
          )}

          {kind === "guia" && (
            <>
              <label>
                <span className="dc-label">Encaminhar para</span>
                <input className="input" value={destino} onChange={(e) => setDestino(e.target.value)} placeholder="Ex.: Ortopedia, fisioterapia, ressonância" />
              </label>
              <span className="dc-label">Prioridade</span>
              <div className="dc-seg">
                {(["Eletiva", "Prioritária", "Urgente"] as const).map((p) => (
                  <button key={p} type="button" className={prioridade === p ? "is-on" : ""} onClick={() => setPrioridade(p)}>
                    {p}
                  </button>
                ))}
              </div>
              <label>
                <span className="dc-label">Motivo</span>
                <textarea className="input" rows={3} value={motivo} onChange={(e) => setMotivo(e.target.value)} />
              </label>
              <label>
                <span className="dc-label">Resumo clínico</span>
                <textarea className="input" rows={5} value={resumo} onChange={(e) => setResumo(e.target.value)} />
              </label>
            </>
          )}

          {kind === "receita" && rx.length === 0 && (
            <label>
              <span className="dc-label">Prescrição</span>
              <textarea className="input" rows={8} value={prescricaoLivre} onChange={(e) => setPrescricaoLivre(e.target.value)} placeholder={"1. Remédio 500 mg — 1 comprimido de 8 em 8 horas por 5 dias"} />
            </label>
          )}

          <label>
            <span className="dc-label">{kind === "receita" ? "Orientações" : "Observação"} (opcional)</span>
            <textarea className="input" rows={3} value={obs} onChange={(e) => setObs(e.target.value)} />
          </label>
          <p className="dc-hint">O que você muda aqui aparece na folha na hora.</p>
        </aside>

        <article className="print-a4-sheet dc-sheet">
          <header className="dc-head">
            <div className="dc-brand">
              {clinic?.logoUrl && <img src={clinic.logoUrl} alt="" />}
              <div>
                <strong>{clinic?.name || "Clínica"}</strong>
                {clinic?.specialty && <span>{clinic.specialty}</span>}
              </div>
            </div>
            <div className="dc-contato">
              {clinic?.address && <span>{clinic.address}</span>}
              {clinic?.city && (
                <span>
                  {clinic.city}
                  {clinic.state ? `/${clinic.state}` : ""}
                </span>
              )}
              {clinic?.phone && <span>{telefoneDaClinica(clinic.phone)}</span>}
              {clinic?.email && <span>{clinic.email}</span>}
            </div>
          </header>

          <h1 className="dc-title">{tituloFolha}</h1>

          {kind !== "atestado" && (
            <dl className="dc-paciente">
              <div>
                <dt>Paciente</dt>
                <dd>{patient.name}</dd>
              </div>
              {patient.cpf && (
                <div>
                  <dt>CPF</dt>
                  <dd>{cpfLegivel(patient.cpf)}</dd>
                </div>
              )}
              {idade !== null && (
                <div>
                  <dt>Idade</dt>
                  <dd>{idade} anos</dd>
                </div>
              )}
              <div>
                <dt>Atendimento</dt>
                <dd>
                  {dataCurta(atendido)} às {horaDe(atendido)}
                </dd>
              </div>
            </dl>
          )}

          <div className="dc-body">
            {kind === "atestado" && (
              <>
                <p className="dc-texto">{textoAtestado}</p>
                {tipo === "afastamento" && comCid && cid && <p className="dc-texto">CID-10: {cid}, informado com autorização do paciente.</p>}
              </>
            )}

            {kind === "receita" && (
              <>
                <p className="dc-uso">Uso conforme orientação abaixo</p>
                {rx.length > 0 ? (
                  <ol className="dc-rx">
                    {rx.map((r, i) => (
                      <li key={i}>
                        <div className="dc-rx-linha">
                          <strong>{r.medication || r.drug}</strong>
                          <span className="dc-rx-fio" aria-hidden="true" />
                          <span>{r.dosage}</span>
                        </div>
                        {r.instructions && <p>{r.instructions}</p>}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="dc-texto dc-pre">{prescricaoLivre || "—"}</p>
                )}
              </>
            )}

            {kind === "guia" && (
              <>
                <p className="dc-texto">
                  Encaminho {patient.name} para {destino.trim() ? <strong>{destino.trim()}</strong> : "avaliação especializada"}, com prioridade{" "}
                  <strong>{prioridade.toLowerCase()}</strong>.
                </p>
                {motivo.trim() && (
                  <section>
                    <h2>Motivo</h2>
                    <p className="dc-pre">{motivo}</p>
                  </section>
                )}
                {resumo.trim() && (
                  <section>
                    <h2>Resumo clínico</h2>
                    <p className="dc-pre">{resumo}</p>
                  </section>
                )}
                {(cid || note.sigtapCode) && (
                  <section>
                    <h2>Códigos</h2>
                    {cid && <p>CID-10: {cid}</p>}
                    {note.sigtapCode && (
                      <p>
                        Procedimento SIGTAP: {note.sigtapCode}
                        {note.sigtapLabel ? ` · ${note.sigtapLabel}` : ""}
                      </p>
                    )}
                  </section>
                )}
              </>
            )}

            {kind === "relatorio" && (
              <>
                {(
                  [
                    ["Queixa e história", note.subjective],
                    ["Exame físico", note.objective],
                    ["Avaliação", note.assessment],
                    ["Conduta", note.plan],
                  ] as Array<[string, string | undefined]>
                )
                  .filter(([, v]) => v && v.trim())
                  .map(([t, v]) => (
                    <section key={t}>
                      <h2>{t}</h2>
                      <p className="dc-pre">{v}</p>
                    </section>
                  ))}
                {(cid || note.sigtapCode) && (
                  <section>
                    <h2>Diagnóstico e procedimento</h2>
                    {cid && <p>CID-10: {cid}</p>}
                    {note.sigtapCode && (
                      <p>
                        SIGTAP: {note.sigtapCode}
                        {note.sigtapLabel ? ` · ${note.sigtapLabel}` : ""}
                      </p>
                    )}
                  </section>
                )}
                {marcas && (
                  <section>
                    <h2>Regiões do corpo</h2>
                    <p>{marcas}</p>
                  </section>
                )}
                {rx.length > 0 && (
                  <section>
                    <h2>Prescrição</h2>
                    {rx.map((r, i) => (
                      <p key={i}>
                        {i + 1}. <strong>{r.medication || r.drug}</strong> — {r.dosage}
                        {r.instructions ? `. ${r.instructions}` : ""}
                      </p>
                    ))}
                  </section>
                )}
              </>
            )}

            {obs.trim() && (
              <section>
                <h2>{kind === "receita" ? "Orientações" : "Observação"}</h2>
                <p className="dc-pre">{obs}</p>
              </section>
            )}
          </div>

          <footer className="dc-foot">
            <p className="dc-local">{local}</p>
            <div className="dc-assina">
              <span className="dc-linha" />
              <strong>{note.professionalName || "Profissional responsável"}</strong>
              {assinatura && <span>{assinatura}</span>}
            </div>
            {kind === "receita" && <p className="dc-mini">Receita válida por 30 dias a partir da data de emissão, salvo indicação diferente.</p>}
          </footer>
        </article>
      </div>
    </div>
  );
};
