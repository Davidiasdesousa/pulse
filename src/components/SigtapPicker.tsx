import React, { useEffect, useState } from "react";
import { Landmark, Loader2, Search } from "lucide-react";
import { api, ApiError, formatCurrency } from "../lib/api";
import "../styles/equipes.css";
import "../styles/servicos.css";

/** 0301010072 -> 03.01.01.007-2 (como aparece na tabela SIGTAP). */
export function formatSigtap(code: string): string {
  const d = String(code || "").replace(/\D/g, "");
  if (d.length !== 10) return code;
  return `${d.slice(0, 2)}.${d.slice(2, 4)}.${d.slice(4, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
}

/** Busca na tabela SUS (SIGTAP) para ligar um serviço ao código do procedimento. */
export const SigtapPicker: React.FC<{ code: string; name: string; onPick: (code: string, name: string, priceCents?: number) => void }> = ({ code, name, onPick }) => {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<{ code: string; label: string; priceCents: number }[]>([]);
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
        const res = await api.sus.search({ q: term, type: "sigtap", limit: 8 });
        const list = ((res as unknown as { procedures?: Array<Record<string, unknown>> }).procedures || res.sigtap || []) as Array<
          Record<string, unknown>
        >;
        setRows(
          list.map((r) => ({
            code: String(r.codigo || ""),
            label: String(r.descricao || ""),
            priceCents: Number(r.valorTotalCents || r.valorAmbCents || 0),
          })),
        );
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
        <Landmark size={16} aria-hidden="true" />
        <span>
          <strong className="mono">{formatSigtap(code)}</strong>
          <span>{name || "Procedimento SUS"}</span>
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
          placeholder="Buscar na tabela SUS: nome ou código (ex.: consulta médica)"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Buscar procedimento SUS"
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
                  onPick(r.code, r.label, r.priceCents);
                  setQ("");
                }}
              >
                <span>
                  <span className="mono sv-code">{formatSigtap(r.code)}</span> {r.label}
                </span>
                {r.priceCents > 0 && <span className="sv-sus-price">SUS {formatCurrency(r.priceCents)}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!busy && q.trim().length >= 2 && rows.length === 0 && !err && <p className="field-hint">Nada encontrado com esse termo.</p>}
    </div>
  );
};
