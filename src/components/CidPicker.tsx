import React, { useEffect, useState } from "react";
import { Loader2, Search, Stethoscope } from "lucide-react";
import { api, ApiError } from "../lib/api";
import "../styles/equipes.css";
import "../styles/servicos.css";

/** Busca de CID-10 na base SUS, no mesmo jeito do SigtapPicker. */
export const CidPicker: React.FC<{ code: string; name: string; onPick: (code: string, name: string) => void }> = ({ code, name, onPick }) => {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<{ code: string; label: string }[]>([]);
  const [err, setErr] = useState("");

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setRows([]);
      setErr("");
      return;
    }
    const t = window.setTimeout(async () => {
      setBusy(true);
      try {
        const res = await api.sus.search({ q: term, type: "cid", limit: 8 });
        const list = (res.cids || []) as Array<Record<string, unknown>>;
        setRows(list.map((r) => ({ code: String(r.codigo || r.code || ""), label: String(r.descricao || r.label || "") })));
        setErr("");
      } catch (e) {
        setRows([]);
        setErr(e instanceof ApiError ? e.message : "A tabela SUS não respondeu.");
      } finally {
        setBusy(false);
      }
    }, 220);
    return () => window.clearTimeout(t);
  }, [q]);

  if (code) {
    return (
      <div className="sv-sigtap-on">
        <Stethoscope size={16} aria-hidden="true" />
        <span>
          <strong className="mono">{code}</strong>
          <span>{name || "CID-10"}</span>
        </span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onPick("", "")}>
          Trocar
        </button>
      </div>
    );
  }

  return (
    <div className="sv-sigtap">
      <div className="at-search">
        <Search size={15} />
        <input
          className="input"
          placeholder="Buscar CID-10: código ou nome (ex.: I10, lombalgia)"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Buscar CID-10"
        />
      </div>
      {busy && (
        <p className="field-hint">
          <Loader2 size={13} className="wa-spin" /> Buscando…
        </p>
      )}
      {err && <p className="field-hint sv-err">{err}</p>}
      {rows.length > 0 && (
        <ul className="at-results">
          {rows.map((r) => (
            <li key={r.code}>
              <button
                type="button"
                onClick={() => {
                  onPick(r.code, r.label);
                  setQ("");
                }}
              >
                <span>
                  <span className="mono sv-code">{r.code}</span> {r.label}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {!busy && q.trim().length >= 2 && rows.length === 0 && !err && <p className="field-hint">Nada encontrado com esse termo.</p>}
    </div>
  );
};
