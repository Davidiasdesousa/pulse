import React, { useState } from "react";
import { ChevronDown, ChevronRight, ShieldAlert } from "lucide-react";
import { scoreNews2 } from "../../lib/news2.mjs";

export const ProtocolosPanel: React.FC<{
  onInsertPlan: (text: string) => void;
}> = ({ onInsertPlan }) => {
  const [open, setOpen] = useState(false);
  const [proto, setProto] = useState<"heart" | "sepse" | "tev" | "news2">("heart");

  // HEART Score (Dor Torácica / SCA)
  const [heart, setHeart] = useState({ h: 0, e: 0, a: 0, r: 0, t: 0 });
  const heartTotal = heart.h + heart.e + heart.a + heart.r + heart.t;
  const heartRisk =
    heartTotal <= 3
      ? "Faixa HEART 0–3; não exclui SCA nem define alta. Integrar história, ECG, troponinas seriadas e protocolo local."
      : heartTotal <= 6
        ? "Faixa HEART 4–6; requer avaliação clínica e protocolo local."
        : "Faixa HEART 7–10; considerar avaliação urgente conforme quadro e protocolo local.";

  // Sepse qSOFA
  const [qsofa, setQsofa] = useState({ fr22: false, mental: false, pas100: false });
  const qsofaTotal = (qsofa.fr22 ? 1 : 0) + (qsofa.mental ? 1 : 0) + (qsofa.pas100 ? 1 : 0);

  // TEV Wells TVP
  const [wells, setWells] = useState({ cancer: false, imob: false, edema: false, panturrilha: false, altDiag: false });
  const wellsTotal =
    (wells.cancer ? 1 : 0) + (wells.imob ? 1 : 0) + (wells.edema ? 1 : 0) + (wells.panturrilha ? 1 : 0) - (wells.altDiag ? 2 : 0);

  const [news2, setNews2] = useState({
    respiratoryRate: "", oxygenSaturation: "", saturationScale: 1 as 1 | 2,
    oxygenStatus: "" as "" | "air" | "oxygen", systolicBloodPressure: "", pulse: "",
    temperature: "", consciousness: "" as "" | "alert" | "cvpu",
  });
  const numeric = (value: string) => value.trim() === "" ? null : Number(value);
  const news2Result = scoreNews2({
    respiratoryRate: numeric(news2.respiratoryRate),
    oxygenSaturation: numeric(news2.oxygenSaturation),
    saturationScale: news2.saturationScale,
    oxygenStatus: news2.oxygenStatus || null,
    systolicBloodPressure: numeric(news2.systolicBloodPressure),
    pulse: numeric(news2.pulse),
    temperature: numeric(news2.temperature),
    consciousness: news2.consciousness || null,
  });

  return (
    <div className="esp-acc" style={{ marginBottom: 12 }}>
      <button type="button" className="esp-acc-trigger" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="esp-acc-left">
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          <ShieldAlert size={14} /> Protocolos Gerenciados (Dor Torácica HEART · Sepse qSOFA · TEV Wells)
        </span>
        <span className="esp-acc-meta">Recolhido</span>
      </button>

      {open && (
        <div className="esp-acc-body">
          <div className="esp-card-sub">
            <strong>Governança clínica:</strong> escores de apoio à decisão — protocolos, fluxos e limiares devem ser revisados e homologados pelo responsável técnico da clínica.
          </div>
          <div className="esp-chips">
            <button type="button" className={`esp-chip${proto === "heart" ? " is-on" : ""}`} onClick={() => setProto("heart")}>
              Dor Torácica (HEART: {heartTotal})
            </button>
            <button type="button" className={`esp-chip${proto === "sepse" ? " is-on" : ""}`} onClick={() => setProto("sepse")}>
              Sepse (qSOFA: {qsofaTotal})
            </button>
            <button type="button" className={`esp-chip${proto === "tev" ? " is-on" : ""}`} onClick={() => setProto("tev")}>
              TEV / TVP (Wells: {wellsTotal})
            </button>
            <button type="button" className={`esp-chip${proto === "news2" ? " is-on" : ""}`} onClick={() => setProto("news2")}>
              NEWS2{news2Result.complete ? `: ${news2Result.total}` : ""}
            </button>
          </div>

          {proto === "heart" && (
            <div className="esp-subbox">
              <div className="cardio-score-row">
                <div>
                  <strong>Apoio à avaliação de dor torácica · HEART</strong>
                  <div className="esp-card-sub">{heartRisk}</div>
                </div>
                <span className="cardio-score-num">{heartTotal}</span>
              </div>
              <div className="esp-grid-3">
                {(
                  [
                    ["h", "História", ["Pouco suspeita (0)", "Moderada (1)", "Altamente suspeita (2)"]],
                    ["e", "ECG", ["Normal (0)", "Alt. inespecífica (1)", "Desvio ST significativo (2)"]],
                    ["a", "Idade", ["< 45 anos (0)", "45–64 anos (1)", "≥ 65 anos (2)"]],
                    ["r", "Fatores de Risco", ["Nenhum (0)", "1–2 fatores (1)", "≥ 3 ou DAC prévia (2)"]],
                    ["t", "Troponina", ["≤ normal (0)", "1–3x normal (1)", "> 3x normal (2)"]],
                  ] as const
                ).map(([k, label, opts]) => (
                  <div key={k}>
                    <label className="field-label">{label}</label>
                    <select
                      className="select"
                      value={heart[k]}
                      onChange={(e) => setHeart({ ...heart, [k]: Number(e.target.value) })}
                    >
                      {opts.map((o, idx) => (
                        <option key={idx} value={idx}>{o}</option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onInsertPlan(`Protocolo Dor Torácica (HEART ${heartTotal}/10): ${heartRisk}.`)}
              >
                + Jogar HEART Score na Conduta
              </button>
            </div>
          )}

          {proto === "sepse" && (
            <div className="esp-subbox">
              <div className="cardio-score-row">
                <div>
                  <strong>Sepse · qSOFA (escore de alerta)</strong>
                  <div className="esp-card-sub">
                    {qsofaTotal >= 2
                      ? "qSOFA ≥ 2: sinal de alerta para avaliação clínica imediata; aplicar protocolo institucional."
                      : "qSOFA < 2 não exclui sepse. Avaliar o quadro completo e aplicar protocolo institucional."}
                  </div>
                </div>
                <span className="cardio-score-num">{qsofaTotal}</span>
              </div>
              <div className="cardio-check-grid">
                <label className="cardio-check">
                  <input type="checkbox" checked={qsofa.fr22} onChange={(e) => setQsofa({ ...qsofa, fr22: e.target.checked })} />
                  FR ≥ 22 irpm (+1)
                </label>
                <label className="cardio-check">
                  <input type="checkbox" checked={qsofa.mental} onChange={(e) => setQsofa({ ...qsofa, mental: e.target.checked })} />
                  Alteração do nível de consciência (+1)
                </label>
                <label className="cardio-check">
                  <input type="checkbox" checked={qsofa.pas100} onChange={(e) => setQsofa({ ...qsofa, pas100: e.target.checked })} />
                  PAS ≤ 100 mmHg (+1)
                </label>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  onInsertPlan(
                    `Apoio à avaliação de sepse (qSOFA ${qsofaTotal}/3): ${qsofaTotal >= 2 ? "sinal de alerta; avaliar imediatamente e seguir protocolo institucional." : "qSOFA baixo não exclui sepse; avaliar quadro completo e protocolo institucional."}`,
                  )
                }
              >
                + Jogar Protocolo Sepse na Conduta
              </button>
            </div>
          )}

          {proto === "tev" && (
            <div className="esp-subbox">
              <div className="cardio-score-row">
                <div>
                  <strong>Protocolo TEV / TVP · Escore de Wells</strong>
                  <div className="esp-card-sub">
                    {wellsTotal >= 2
                      ? "Pontuação parcial ≥ 2; requer avaliação clínica conforme protocolo institucional."
                      : "Pontuação parcial < 2 não exclui TVP; avaliação incompleta, considerar protocolo institucional."}
                  </div>
                </div>
                <span className="cardio-score-num">{wellsTotal}</span>
              </div>
              <div className="cardio-check-grid">
                <label className="cardio-check">
                  <input type="checkbox" checked={wells.cancer} onChange={(e) => setWells({ ...wells, cancer: e.target.checked })} />
                  Câncer ativo (+1)
                </label>
                <label className="cardio-check">
                  <input type="checkbox" checked={wells.imob} onChange={(e) => setWells({ ...wells, imob: e.target.checked })} />
                  Imobilização / cirurgia recente (+1)
                </label>
                <label className="cardio-check">
                  <input type="checkbox" checked={wells.edema} onChange={(e) => setWells({ ...wells, edema: e.target.checked })} />
                  Edema assimétrico de todo membro (+1)
                </label>
                <label className="cardio-check">
                  <input type="checkbox" checked={wells.panturrilha} onChange={(e) => setWells({ ...wells, panturrilha: e.target.checked })} />
                  Panturrilha &gt; 3 cm em relação à contralateral (+1)
                </label>
                <label className="cardio-check">
                  <input type="checkbox" checked={wells.altDiag} onChange={(e) => setWells({ ...wells, altDiag: e.target.checked })} />
                  Diagnóstico alternativo tão provável (-2)
                </label>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  onInsertPlan(
                    `Apoio à avaliação de TVP (itens parciais de Wells = ${wellsTotal}): escore incompleto, não classifica probabilidade; completar critérios e aplicar protocolo institucional.`,
                  )
                }
              >
                + Jogar Wells TEV na Conduta
              </button>
            </div>
          )}

          {proto === "news2" && (
            <div className="esp-subbox">
              <div className="cardio-score-row">
                <div>
                  <strong>NEWS2 - pontuação dos parâmetros fisiológicos</strong>
                  <div className="esp-card-sub">
                    {news2Result.complete
                      ? `Escore ${news2Result.total}/20${news2Result.anyThree ? " - há parâmetro com pontuação 3" : ""}. O escore não substitui avaliação clínica nem define conduta.`
                      : `Preencha todos os parâmetros. Faltam: ${news2Result.missing.join(", ")}.`}
                  </div>
                </div>
                <span className="cardio-score-num">{news2Result.complete ? news2Result.total : "-"}</span>
              </div>
              <div className="esp-grid-3">
                <div><label className="field-label">Frequência respiratória (irpm)</label><input className="input" type="number" min="0" value={news2.respiratoryRate} onChange={(e) => setNews2({ ...news2, respiratoryRate: e.target.value })} /></div>
                <div><label className="field-label">SpO2 (%)</label><input className="input" type="number" min="0" max="100" value={news2.oxygenSaturation} onChange={(e) => setNews2({ ...news2, oxygenSaturation: e.target.value })} /></div>
                <div><label className="field-label">Escala de SpO2</label><select className="select" value={news2.saturationScale} onChange={(e) => setNews2({ ...news2, saturationScale: Number(e.target.value) as 1 | 2 })}><option value={1}>Escala 1</option><option value={2}>Escala 2 (insuficiência hipercápnica, se indicada)</option></select></div>
                <div><label className="field-label">Ar ambiente ou oxigênio?</label><select className="select" value={news2.oxygenStatus} onChange={(e) => setNews2({ ...news2, oxygenStatus: e.target.value as typeof news2.oxygenStatus })}><option value="">Selecione</option><option value="air">Ar ambiente</option><option value="oxygen">Oxigênio suplementar</option></select></div>
                <div><label className="field-label">Pressão sistólica (mmHg)</label><input className="input" type="number" min="0" value={news2.systolicBloodPressure} onChange={(e) => setNews2({ ...news2, systolicBloodPressure: e.target.value })} /></div>
                <div><label className="field-label">Pulso (bpm)</label><input className="input" type="number" min="0" value={news2.pulse} onChange={(e) => setNews2({ ...news2, pulse: e.target.value })} /></div>
                <div><label className="field-label">Temperatura (°C)</label><input className="input" type="number" min="0" max="50" step="0.1" value={news2.temperature} onChange={(e) => setNews2({ ...news2, temperature: e.target.value })} /></div>
                <div><label className="field-label">Consciência</label><select className="select" value={news2.consciousness} onChange={(e) => setNews2({ ...news2, consciousness: e.target.value as typeof news2.consciousness })}><option value="">Selecione</option><option value="alert">Alerta</option><option value="cvpu">Confusão nova / responde à voz, dor ou não responde</option></select></div>
              </div>
              <div className="esp-card-sub">Escores NEWS2 são para adultos. Use a Escala 2 somente para insuficiência respiratória hipercápnica quando indicada pelo profissional responsável. O painel apenas soma os pontos, sem aplicar protocolo de resposta. <a href="https://www.rcp.ac.uk/media/alxev00t/news2-chart-1_the-news-scoring-system_0_0.pdf" target="_blank" rel="noreferrer">Tabela oficial do RCP</a>.</div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!news2Result.complete}
                onClick={() => onInsertPlan(`NEWS2 ${news2Result.total}/20 (escala SpO2 ${news2.saturationScale}; FR ${news2.respiratoryRate}; SpO2 ${news2.oxygenSaturation}%; ${news2.oxygenStatus === "oxygen" ? "oxigênio suplementar" : "ar ambiente"}; PAS ${news2.systolicBloodPressure} mmHg; pulso ${news2.pulse} bpm; temperatura ${news2.temperature} °C; consciência ${news2.consciousness === "alert" ? "alerta" : "confusão nova/alteração de resposta"}). Pontuação de apoio; interpretar conforme avaliação clínica e protocolo institucional.`)}
              >
                + Registrar NEWS2 na Conduta
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
