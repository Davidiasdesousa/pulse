// [upstream-sus] Escolha do CBO (portado do projeto original).
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import { api, type CboGrupo } from "../lib/api";
import "../styles/cbo-picker.css";

let cache: Promise<CboGrupo[]> | null = null;
/** Lista de CBOs liberados (médicos, dentistas e fisioterapeutas), carregada uma vez. */
export function loadCbos(): Promise<CboGrupo[]> {
  if (!cache) {
    cache = api.profissionais.cbos().then((r) => r.grupos).catch((err) => {
      cache = null;
      throw err;
    });
  }
  return cache;
}

const digits = (v: string) => String(v || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
const fold = (v: string) => v.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export function findCbo(grupos: CboGrupo[], value: string) {
  const code = digits(value);
  for (const g of grupos) {
    const c = g.cbos.find((x) => x.codigo === code);
    if (c) return { ...c, grupo: g };
  }
  return null;
}

/**
 * Escolha do CBO pela tabela oficial, só nas profissões liberadas.
 * Mostra qual ficha do prontuário o profissional vai abrir.
 */
export const CboPicker: React.FC<{
  value: string;
  onChange: (value: string, info?: { descricao: string; grupo: CboGrupo }) => void;
  required?: boolean;
  id?: string;
}> = ({ value, onChange, required = false, id }) => {
  const [grupos, setGrupos] = useState<CboGrupo[] | null>(null);
  const [erro, setErro] = useState("");
  const [open, setOpen] = useState(false);
  const [grupo, setGrupo] = useState<CboGrupo["id"]>("medico");
  const [q, setQ] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    loadCbos().then((g) => live && setGrupos(g)).catch(() => live && setErro("Não foi possível carregar a lista de CBO."));
    return () => { live = false; };
  }, []);

  const chosen = useMemo(() => (grupos && value ? findCbo(grupos, value) : null), [grupos, value]);
  useEffect(() => {
    if (chosen) setGrupo(chosen.grupo.id);
  }, [chosen]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  const list = useMemo(() => {
    const g = grupos?.find((x) => x.id === grupo);
    if (!g) return [];
    const term = fold(q.trim());
    if (!term) return g.cbos;
    return g.cbos.filter((c) => fold(`${c.codigo} ${c.formatado} ${c.descricao}`).includes(term));
  }, [grupos, grupo, q]);

  const legado = Boolean(value && grupos && !chosen);

  return (
    <div className="cbo-pick" ref={boxRef}>
      <button
        id={id}
        type="button"
        className={`input cbo-pick-btn${chosen ? " is-set" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {chosen ? (
          <span className="cbo-pick-val">
            <strong className="mono">{chosen.formatado}</strong> {chosen.descricao}
          </span>
        ) : (
          <span className="cbo-pick-ph">{legado ? `CBO ${value} (fora da lista atual)` : "Escolha a profissão (CBO)"}</span>
        )}
        <ChevronDown size={16} />
      </button>
      {/* Campo escondido só para o "obrigatório" do formulário funcionar. */}
      {required && <input className="cbo-pick-req" tabIndex={-1} aria-hidden="true" required value={chosen ? chosen.codigo : ""} onChange={() => undefined} />}
      {chosen && <span className="field-hint">Abre: {chosen.grupo.prontuario}</span>}
      {legado && <span className="field-hint">Escolha um CBO da lista para trocar.</span>}
      {erro && <span className="field-hint cbo-pick-err">{erro}</span>}

      {open && grupos && (
        <div className="cbo-pick-pop" role="dialog" aria-label="Escolher CBO">
          <div className="cbo-pick-groups" role="tablist">
            {grupos.map((g) => (
              <button key={g.id} type="button" role="tab" aria-selected={grupo === g.id} className={grupo === g.id ? "is-on" : ""} onClick={() => setGrupo(g.id)}>
                {g.label} <small>{g.cbos.length}</small>
              </button>
            ))}
          </div>
          <label className="cbo-pick-search">
            <Search size={14} />
            <input autoFocus placeholder="Buscar: pediatra, 2251-25, ortodontista…" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <ul role="listbox" className="cbo-pick-list">
            {list.map((c) => {
              const on = chosen?.codigo === c.codigo;
              return (
                <li key={c.codigo}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={on}
                    className={on ? "is-on" : ""}
                    onClick={() => {
                      const g = grupos.find((x) => x.id === grupo)!;
                      onChange(c.formatado, { descricao: c.descricao, grupo: g });
                      setOpen(false);
                      setQ("");
                    }}
                  >
                    <span className="mono">{c.formatado}</span>
                    <span>{c.descricao}</span>
                    {on && <Check size={14} />}
                  </button>
                </li>
              );
            })}
            {!list.length && <li className="cbo-pick-empty">Nada com esse nome neste grupo.</li>}
          </ul>
          <p className="cbo-pick-foot">Tabela CBO usada pelo SUS. Por enquanto: médicos, dentistas e fisioterapeutas.</p>
        </div>
      )}
    </div>
  );
};
