import React, { useEffect, useState } from "react";
import { ArrowRight, Sparkles } from "lucide-react";
import { api, formatCurrency, type GastosIa } from "../lib/api";
import { navigate } from "../lib/router";
import "../styles/gastos-ia.css";

const MES = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

/** Gasto com IA no Financeiro: o mês, os últimos 6 meses e para onde foi. */
export const GastosIaCard: React.FC = () => {
  const [g, setG] = useState<GastosIa | null>(null);
  useEffect(() => {
    api.whatsapp
      .gastosIa()
      .then(setG)
      .catch(() => setG(null));
  }, []);
  if (!g) return null;
  const max = Math.max(1, ...g.meses.map((m) => m.cents));
  const usoTeto = g.tetoCents ? Math.min(1, g.mesCents / g.tetoCents) : null;
  return (
    <section className="gia" aria-label="Gastos com IA">
      <span className="gia-selo">
        <Sparkles size={20} />
      </span>
      <h2>Gastos com IA</h2>
      <strong className="gia-valor">{formatCurrency(g.mesCents)}</strong>
      <p>
        este mês · {g.chamadas} chamadas · mês passado {formatCurrency(g.mesAnteriorCents)}
      </p>
      <div className="gia-barras" aria-hidden="true">
        {g.meses.map((m, i) => (
          <span key={m.mes} className={i === g.meses.length - 1 ? "is-atual" : ""}>
            <i style={{ height: `${Math.max(4, (m.cents / max) * 100)}%` }} />
            <small>{MES[Number(m.mes.slice(5, 7)) - 1]}</small>
          </span>
        ))}
      </div>
      {g.porUso.length > 0 && (
        <ul className="gia-uso">
          {g.porUso.map((u) => (
            <li key={u.id}>
              <span>{u.nome}</span>
              <strong>{formatCurrency(u.cents)}</strong>
            </li>
          ))}
        </ul>
      )}
      {usoTeto !== null && (
        <div className="gia-teto">
          <span className="gia-teto-trilho">
            <span style={{ width: `${usoTeto * 100}%` }} />
          </span>
          <small>
            {Math.round(usoTeto * 100)}% do teto de {formatCurrency(g.tetoCents)}
          </small>
        </div>
      )}
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate("/admin/ia")}>
        Modelos, teto e preços <ArrowRight size={14} />
      </button>
      <small className="gia-nota">Estimativa pelos tokens. A fatura vem do provedor, em dólar.</small>
    </section>
  );
};
