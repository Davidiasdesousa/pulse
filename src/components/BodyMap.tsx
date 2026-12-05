import React, { Suspense, lazy, useMemo, useState } from "react";
import { History, Info, RotateCcw, Trash2 } from "lucide-react";
import { infoParte } from "../lib/anatomia-pt";

/** Uma marca no corpo: onde, o que e (se for dor) quanto doi. */
export interface BodyMark {
  region: string;
  label: string;
  view: "front" | "back";
  kind: "dor" | "lesao" | "procedimento" | "observacao";
  intensity: number | null;
  note: string;
  /** Marca nova em que o médico ainda não disse o que é (não vai pré-escolhido "dor"). */
  pending?: boolean;
}

export interface BodyMarkHistory extends BodyMark {
  date: string;
}

export const BODY_MARK_KIND_LABEL: Record<BodyMark["kind"], string> = {
  dor: "Dor",
  lesao: "Lesão",
  procedimento: "Procedimento",
  observacao: "Observação",
};

type View = BodyMark["view"];

const Body3D = lazy(() => import("./Body3D"));
const temWebgl = () => {
  try {
    const c = document.createElement("canvas");
    return Boolean(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
};

/*
 * Figura propria (viewBox 240x480): uma silhueta continua, desenhada por pontos
 * e suavizada (Catmull-Rom). As regioes sao poligonos simples recortados pela
 * silhueta, entao o desenho fica limpo e as divisas so aparecem dentro do corpo.
 * Na vista de frente, o lado direito do paciente fica a esquerda de quem olha.
 */
type Pt = [number, number];

interface Part {
  id: string;
  front: string;
  back: string;
  /** Onde fica o numero da marca. */
  cx: number;
  cy: number;
  /** Poligono da regiao, na vista de frente. */
  pts: Pt[];
}

const mirror = (x: number) => 240 - x;
const mirrorPts = (pts: Pt[]): Pt[] => pts.map(([x, y]) => [mirror(x), y]);

/** Contorno do lado esquerdo da tela, do alto da cabeca ate o meio das pernas. */
const HALF: Pt[] = [
  [120, 14], [107, 17], [99, 29], [98, 45], [101, 60], [108, 71],
  [111, 78], [110, 88], [94, 93], [74, 97], [60, 107],
  [55, 130], [52, 155], [49, 180],
  [45, 210], [42, 236], [41, 246],
  [36, 260], [38, 278], [45, 289], [53, 284], [56, 268], [58, 250],
  [61, 236], [66, 208], [71, 182],
  [77, 155], [83, 130],
  [86, 150], [88, 172], [87, 196],
  [84, 220], [84, 238],
  [86, 270], [90, 305], [93, 345],
  [92, 375], [95, 410], [99, 440],
  [97, 452], [93, 462], [101, 469], [114, 467], [115, 453],
  [113, 440], [112, 410], [113, 378], [112, 345],
  [114, 305], [117, 272], [120, 254],
];

/** Fecha o contorno espelhando a metade e suaviza com curvas. */
function smoothClosed(pts: Pt[]): string {
  const n = pts.length;
  const f = (v: number) => Math.round(v * 10) / 10;
  let d = `M${f(pts[0][0])} ${f(pts[0][1])}`;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];
    const p3 = pts[(i + 2) % n];
    const c1: Pt = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2: Pt = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${f(c1[0])} ${f(c1[1])} ${f(c2[0])} ${f(c2[1])} ${f(p2[0])} ${f(p2[1])}`;
  }
  return `${d} Z`;
}

const SILHOUETTE = smoothClosed([...HALF, ...mirrorPts(HALF.slice(1, -1)).reverse()]);

/* Divisa entre braco e tronco (lado esquerdo da tela). */
const ARM_EDGE: Pt[] = [[102, 88], [86, 118], [84, 135], [83, 160], [78, 200], [76, 230]];
const at = (y: number) => {
  for (let i = 0; i < ARM_EDGE.length - 1; i++) {
    const [x1, y1] = ARM_EDGE[i];
    const [x2, y2] = ARM_EDGE[i + 1];
    if (y >= y1 && y <= y2) return x1 + ((x2 - x1) * (y - y1)) / (y2 - y1);
  }
  return ARM_EDGE[ARM_EDGE.length - 1][0];
};
/** Faixa do braco entre duas alturas. */
const armBand = (y1: number, y2: number): Pt[] => {
  const edge = ARM_EDGE.filter(([, y]) => y > y1 && y < y2);
  return [[0, y1], [at(y1), y1], ...edge, [at(y2), y2], [0, y2]];
};
/** Faixa do tronco entre duas alturas, de um braco ao outro. */
const trunkBand = (y1: number, y2: number): Pt[] => {
  const edge = ARM_EDGE.filter(([, y]) => y > y1 && y < y2);
  const left: Pt[] = [[at(y1), y1], ...edge, [at(y2), y2]];
  const right = mirrorPts(left).reverse();
  return [...left, ...right];
};

function sidePair(base: string, frontName: string, backName: string, cx: number, cy: number, pts: Pt[]): Part[] {
  // "_d" = lado direito do paciente. De frente, fica a esquerda da tela.
  return [
    { id: `${base}_d`, front: `${frontName} direito`, back: `${backName} direito`, cx, cy, pts },
    { id: `${base}_e`, front: `${frontName} esquerdo`, back: `${backName} esquerdo`, cx: mirror(cx), cy, pts: mirrorPts(pts) },
  ];
}

const PARTS: Part[] = [
  { id: "cabeca", front: "Cabeça", back: "Cabeça (nuca)", cx: 120, cy: 44, pts: [[60, 0], [180, 0], [180, 76], [60, 76]] },
  { id: "pescoco", front: "Pescoço", back: "Coluna cervical", cx: 120, cy: 84, pts: [[60, 76], [180, 76], [180, 92], [60, 92]] },
  { id: "torax", front: "Tórax", back: "Coluna dorsal", cx: 120, cy: 126, pts: trunkBand(92, 162) },
  { id: "abdome", front: "Abdome", back: "Coluna lombar", cx: 120, cy: 188, pts: trunkBand(162, 212) },
  { id: "pelve", front: "Pelve", back: "Glúteos", cx: 120, cy: 232, pts: [[at(212), 212], [76, 230], [76, 246], [120, 262], [164, 246], [164, 230], [mirror(at(212)), 212]] },
  ...sidePair("ombro", "Ombro", "Escápula", 70, 109, armBand(92, 124)),
  ...sidePair("braco", "Braço", "Braço", 64, 154, armBand(124, 182)),
  ...sidePair("antebraco", "Antebraço", "Antebraço", 54, 214, [[0, 182], [at(182), 182], [78, 200], [76, 230], [76, 248], [0, 248]]),
  ...sidePair("mao", "Mão", "Dorso da mão", 47, 272, [[0, 248], [76, 248], [76, 330], [0, 330]]),
  ...sidePair("coxa", "Coxa", "Posterior da coxa", 102, 296, [[76, 246], [120, 262], [120, 338], [76, 338]]),
  ...sidePair("joelho", "Joelho", "Fossa poplítea", 103, 354, [[76, 338], [120, 338], [120, 370], [76, 370]]),
  ...sidePair("perna", "Perna", "Panturrilha", 104, 405, [[76, 370], [120, 370], [120, 442], [76, 442]]),
  ...sidePair("pe", "Pé", "Calcanhar", 105, 456, [[76, 442], [120, 442], [120, 480], [76, 480]]),
];

const PART_BY_ID = new Map(PARTS.map((p) => [p.id, p]));

/** Na vista de costas, a figura e espelhada: o lado direito do paciente vai para a direita da tela. */
const placeX = (x: number, view: View) => (view === "back" ? mirror(x) : x);

const ptsAttr = (pts: Pt[], view: View) => pts.map(([x, y]) => `${placeX(x, view)},${y}`).join(" ");

export function bodyMarkSummary(m: Pick<BodyMark, "label" | "kind" | "intensity">): string {
  return `${m.label} · ${BODY_MARK_KIND_LABEL[m.kind].toLowerCase()}${m.kind === "dor" && m.intensity !== null ? ` ${m.intensity}/10` : ""}`;
}

function tone(m: Pick<BodyMark, "kind" | "intensity" | "pending">): "hot" | "warm" | "info" | "calm" {
  if (m.pending) return "info";
  if (m.kind === "dor") return (m.intensity ?? 0) >= 7 ? "hot" : (m.intensity ?? 0) >= 4 ? "warm" : "info";
  if (m.kind === "lesao") return "warm";
  if (m.kind === "procedimento") return "info";
  return "calm";
}

export function BodyMap({
  marks,
  onChange,
  history = [],
  readOnly = false,
}: {
  marks: BodyMark[];
  onChange?: (next: BodyMark[]) => void;
  history?: BodyMarkHistory[];
  readOnly?: boolean;
}) {
  const [view, setView] = useState<View>("front");
  const [modo, setModo] = useState<"3d" | "desenho">(() => (typeof window !== "undefined" && temWebgl() ? "3d" : "desenho"));
  const [showHistory, setShowHistory] = useState(true);
  const [hover, setHover] = useState<string | null>(null);
  const clipId = `bm-clip-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const marked = useMemo(() => {
    const map = new Map<string, BodyMark>();
    for (const m of marks) if (m.view === view) map.set(m.region, m);
    return map;
  }, [marks, view]);

  const pastHere = useMemo(
    () => (showHistory ? history.filter((h) => h.view === view && !marked.has(h.region)) : []),
    [history, view, showHistory, marked],
  );

  function toggle(part: Part) {
    if (readOnly || !onChange) return;
    const exists = marks.find((m) => m.region === part.id && m.view === view);
    if (exists) {
      onChange(marks.filter((m) => m !== exists));
      return;
    }
    onChange([
      ...marks,
      {
        region: part.id,
        label: view === "front" ? part.front : part.back,
        view,
        kind: "observacao",
        intensity: null,
        note: "",
        pending: true,
      },
    ]);
  }

  /** Corpo 3D: marca ou desmarca uma peça (músculo/osso). */
  function toggle3d(region: string, label: string, v: View) {
    if (readOnly || !onChange) return;
    const exists = marks.find((m) => m.region === region);
    if (exists) {
      onChange(marks.filter((m) => m !== exists));
      return;
    }
    onChange([...marks, { region, label, view: v, kind: "observacao", intensity: null, note: "", pending: true }]);
  }

  function update(i: number, patch: Partial<BodyMark>) {
    if (!onChange) return;
    const next = marks.map((m, j) => (j === i ? { ...m, ...patch } : m));
    onChange(next);
  }

  const hoverPart = hover ? PART_BY_ID.get(hover) : null;

  return (
    <div className={`bm ${readOnly ? "is-readonly" : ""}${modo === "3d" ? " is-3d" : ""}`}>
      <div className="bm-modo" role="tablist" aria-label="Como ver o corpo">
        <button type="button" role="tab" aria-selected={modo === "3d"} className={modo === "3d" ? "is-active" : ""} onClick={() => setModo("3d")}>
          Corpo 3D
        </button>
        <button type="button" role="tab" aria-selected={modo === "desenho"} className={modo === "desenho" ? "is-active" : ""} onClick={() => setModo("desenho")}>
          Desenho simples
        </button>
      </div>
      {modo === "3d" ? (
        <Suspense fallback={<div className="b3 b3-wait">Abrindo o corpo 3D…</div>}>
          <Body3D marks={marks} history={history} readOnly={readOnly} onToggle={toggle3d} onFail={() => setModo("desenho")} />
        </Suspense>
      ) : (
      <div className="bm-stage">
        <div className="bm-toolbar">
          <div className="bm-seg" role="tablist" aria-label="Vista do corpo">
            {(["front", "back"] as View[]).map((v) => (
              <button
                key={v}
                type="button"
                role="tab"
                aria-selected={view === v}
                className={view === v ? "is-active" : ""}
                onClick={() => setView(v)}
              >
                {v === "front" ? "Frente" : "Costas"}
              </button>
            ))}
          </div>
          {history.length > 0 && (
            <button
              type="button"
              className={`bm-icon ${showHistory ? "is-on" : ""}`}
              onClick={() => setShowHistory((s) => !s)}
              aria-pressed={showHistory}
              title="Mostrar marcas de consultas anteriores"
            >
              <History size={15} />
            </button>
          )}
        </div>

        <svg className="bm-svg" viewBox="0 0 240 480" role="group" aria-label={`Corpo, vista de ${view === "front" ? "frente" : "costas"}`}>
          <defs>
            <clipPath id={clipId}>
              <path d={SILHOUETTE} />
            </clipPath>
          </defs>
          <ellipse className="bm-floor" cx="120" cy="472" rx="62" ry="6" />
          <path className="bm-body" d={SILHOUETTE} />
          <g clipPath={`url(#${clipId})`}>
            {PARTS.map((p) => {
              const m = marked.get(p.id);
              const label = view === "front" ? p.front : p.back;
              return (
                <g
                  key={p.id}
                  className={`bm-part ${m ? `is-marked t-${tone(m)}` : ""}`}
                  role={readOnly ? undefined : "button"}
                  tabIndex={readOnly ? undefined : 0}
                  aria-label={m ? `${label}: ${bodyMarkSummary(m)}. Clique para remover.` : `Marcar ${label}`}
                  aria-pressed={readOnly ? undefined : Boolean(m)}
                  onClick={() => toggle(p)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggle(p);
                    }
                  }}
                  onMouseEnter={() => setHover(p.id)}
                  onMouseLeave={() => setHover((h) => (h === p.id ? null : h))}
                  onFocus={() => setHover(p.id)}
                  onBlur={() => setHover((h) => (h === p.id ? null : h))}
                >
                  <title>{label}</title>
                  <polygon className="bm-shape" points={ptsAttr(p.pts, view)} />
                </g>
              );
            })}
          </g>
          <path className="bm-outline" d={SILHOUETTE} />
          {view === "back" && <path className="bm-spine" d="M120 92 L120 240" />}

          {pastHere.map((h, i) => {
            const p = PART_BY_ID.get(h.region);
            if (!p) return null;
            return <circle key={`h${i}`} className="bm-past" cx={placeX(p.cx, view)} cy={p.cy} r="5" />;
          })}

          {marks.map((m, i) => {
            if (m.view !== view) return null;
            const p = PART_BY_ID.get(m.region);
            if (!p) return null;
            const x = placeX(p.cx, view);
            return (
              <g key={`${m.region}-${i}`} className={`bm-pin t-${tone(m)}`} aria-hidden="true">
                <circle className="bm-pin-ring" cx={x} cy={p.cy} r="14" />
                <circle className="bm-pin-dot" cx={x} cy={p.cy} r="9" />
                <text x={x} y={p.cy + 3.5} textAnchor="middle">
                  {i + 1}
                </text>
              </g>
            );
          })}
        </svg>

        <p className="bm-hint" aria-live="polite">
          {hoverPart ? (view === "front" ? hoverPart.front : hoverPart.back) : readOnly ? " " : "Toque numa região para marcar"}
        </p>
      </div>
      )}

      <div className="bm-list">
        {marks.length === 0 && (
          <div className="bm-empty">
            <strong>Nada marcado ainda</strong>
            <span>
              {readOnly ? "Esta evolução não tem marcas no corpo." : "Marque onde dói, onde há lesão ou onde foi feito o procedimento."}
            </span>
            {!readOnly && history.length > 0 && (
              <span className="bm-empty-past">
                <History size={13} /> Pontos cinza: marcas de consultas anteriores.
              </span>
            )}
          </div>
        )}
        {marks.map((m, i) => {
          const info = infoParte(m.region);
          const antes = history.filter((h) => h.region === m.region).sort((a, b) => b.date.localeCompare(a.date))[0];
          return (
          <article key={`${m.region}-${m.view}-${i}`} className={`bm-card t-${tone(m)}${m.pending ? " is-pending" : ""}`}>
            <header className="bm-card-head">
              <span className="bm-num">{i + 1}</span>
              <span className="bm-card-title">
                <strong>{m.label}</strong>
                <span>{info ? `${info.tipo}${info.lado ? ` · lado ${info.lado}` : ""} · ${m.view === "front" ? "frente" : "costas"}` : m.view === "front" ? "frente" : "costas"}</span>
              </span>
              {!readOnly && (
                <button type="button" className="bm-icon" onClick={() => onChange?.(marks.filter((_, j) => j !== i))} aria-label={`Remover ${m.label}`}>
                  <Trash2 size={14} />
                </button>
              )}
            </header>
            {(info?.funcao || antes) && (
              <div className="bm-about">
                <Info size={14} aria-hidden="true" />
                <span>
                  {info?.funcao}
                  {antes && (
                    <em>
                      {info?.funcao ? " " : ""}Última consulta ({new Date(antes.date).toLocaleDateString("pt-BR")}): {BODY_MARK_KIND_LABEL[antes.kind].toLowerCase()}
                      {antes.kind === "dor" && antes.intensity !== null ? ` ${antes.intensity}/10` : ""}
                      {antes.note ? ` · ${antes.note}` : ""}.
                    </em>
                  )}
                </span>
              </div>
            )}
            {readOnly ? (
              <p className="bm-card-read">
                {BODY_MARK_KIND_LABEL[m.kind]}
                {m.kind === "dor" && m.intensity !== null ? ` · intensidade ${m.intensity}/10` : ""}
                {m.note ? ` · ${m.note}` : ""}
              </p>
            ) : (
              <>
                <span className="bm-ask">{m.pending ? "O que tem aqui?" : "Tipo"}</span>
                <div className="bm-kinds" role="radiogroup" aria-label="O que tem aqui">
                  {(Object.keys(BODY_MARK_KIND_LABEL) as BodyMark["kind"][]).map((k) => (
                    <button
                      key={k}
                      type="button"
                      role="radio"
                      aria-checked={!m.pending && m.kind === k}
                      className={!m.pending && m.kind === k ? "is-active" : ""}
                      onClick={() => update(i, { kind: k, pending: false, intensity: k === "dor" ? (m.intensity ?? 5) : null })}
                    >
                      {BODY_MARK_KIND_LABEL[k]}
                    </button>
                  ))}
                </div>
                {!m.pending && m.kind === "dor" && (
                  <label className="bm-scale">
                    <span>Intensidade</span>
                    <input
                      type="range"
                      min={0}
                      max={10}
                      value={m.intensity ?? 0}
                      onChange={(e) => update(i, { intensity: Number(e.target.value) })}
                      aria-valuetext={`${m.intensity ?? 0} de 10`}
                    />
                    <strong>{m.intensity ?? 0}/10</strong>
                  </label>
                )}
                <input
                  className="input bm-note"
                  placeholder="Detalhe (ex.: piora ao subir escada)"
                  value={m.note}
                  maxLength={240}
                  onChange={(e) => update(i, { note: e.target.value })}
                />
              </>
            )}
          </article>
          );
        })}
        {!readOnly && marks.length > 1 && (
          <button type="button" className="btn btn-ghost btn-sm bm-clear" onClick={() => onChange?.([])}>
            <RotateCcw size={13} /> Limpar marcas
          </button>
        )}
      </div>
    </div>
  );
}
