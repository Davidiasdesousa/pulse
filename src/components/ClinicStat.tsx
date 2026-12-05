import React from "react";
import { CLINIC_ICON_PATHS, type ClinicIconName } from "../lib/clinic-icons";

export type ClinicTone = "azul" | "menta" | "ambar" | "lilas" | "agua" | "grafite" | "rosa";

/** Ícone de clínica (Phosphor fill) num círculo da cor do assunto. */
export const ClinicIcon: React.FC<{ name: ClinicIconName; tone?: ClinicTone; size?: number; bare?: boolean; className?: string }> = ({
  name,
  tone = "azul",
  size = 44,
  bare = false,
  className = "",
}) => {
  const svg = (
    <svg viewBox="0 0 256 256" width={bare ? size : Math.round(size * 0.5)} height={bare ? size : Math.round(size * 0.5)} fill="currentColor" aria-hidden="true" dangerouslySetInnerHTML={{ __html: CLINIC_ICON_PATHS[name] }} />
  );
  if (bare) return <span className={`ci-bare t-${tone} ${className}`}>{svg}</span>;
  return (
    <span className={`ci-dot t-${tone} ${className}`} style={{ width: size, height: size }} aria-hidden="true">
      {svg}
    </span>
  );
};

/** Anel de progresso pequeno (ex.: 3 de 5 atendidos). */
export const ClinicRing: React.FC<{ value: number; tone?: ClinicTone; size?: number; label?: React.ReactNode }> = ({ value, tone = "azul", size = 46, label }) => {
  const v = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const r = 18;
  const c = 2 * Math.PI * r;
  return (
    <span className={`ci-ring t-${tone}`} style={{ width: size, height: size }}>
      <svg viewBox="0 0 44 44" width={size} height={size} aria-hidden="true">
        <circle cx="22" cy="22" r={r} className="ci-ring-bg" />
        <circle cx="22" cy="22" r={r} className="ci-ring-fg" strokeDasharray={`${c * v} ${c}`} transform="rotate(-90 22 22)" />
      </svg>
      {label !== undefined && <span className="ci-ring-lbl">{label}</span>}
    </span>
  );
};

/**
 * Card de número no jeito de clínica: ícone do assunto, valor grande com o
 * total em cinza ("3/12"), uma linha de contexto e, se fizer sentido, anel ou
 * barra de progresso. Sem borda colorida: a cor fica só no ícone.
 */
export const ClinicStat: React.FC<{
  icon: ClinicIconName;
  tone?: ClinicTone;
  label: React.ReactNode;
  value: React.ReactNode;
  total?: React.ReactNode;
  sub?: React.ReactNode;
  /** 0..1: mostra anel no canto. */
  ring?: number;
  ringLabel?: React.ReactNode;
  /** 0..1: mostra barra embaixo. */
  bar?: number;
  barLabel?: React.ReactNode;
  badge?: React.ReactNode;
  hero?: boolean;
  active?: boolean;
  onClick?: () => void;
  className?: string;
  title?: string;
}> = ({ icon, tone = "azul", label, value, total, sub, ring, ringLabel, bar, barLabel, badge, hero, active, onClick, className = "", title }) => {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      {...(onClick ? { type: "button" as const, onClick, "aria-pressed": active } : {})}
      className={`cstat t-${tone}${hero || active ? " is-hero" : ""}${active ? " is-active" : ""}${onClick ? " is-click" : ""} ${className}`}
      title={title}
    >
      <span className="cstat-top">
        <ClinicIcon name={icon} tone={tone} size={42} />
        {ring !== undefined ? <ClinicRing value={ring} tone={tone} label={ringLabel} size={46} /> : badge ? <span className="cstat-badge">{badge}</span> : null}
      </span>
      <span className="cstat-label">{label}</span>
      <span className="cstat-value">
        <strong>{value}</strong>
        {total !== undefined && <span className="cstat-total">/{total}</span>}
      </span>
      {sub && <span className="cstat-sub">{sub}</span>}
      {bar !== undefined && (
        <span className="cstat-barwrap">
          <span className="cstat-bar" aria-hidden="true">
            <span style={{ width: `${Math.round(Math.max(0, Math.min(1, bar)) * 100)}%` }} />
          </span>
          {barLabel && <em className="cstat-barlbl">{barLabel}</em>}
        </span>
      )}
    </Tag>
  );
};
