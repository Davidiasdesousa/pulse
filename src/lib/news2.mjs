const PARAMETER_LABELS = {
  respiratoryRate: "frequência respiratória",
  oxygenSaturation: "SpO₂",
  systolicBloodPressure: "pressão sistólica",
  pulse: "pulso",
  temperature: "temperatura",
  consciousness: "consciência",
  oxygenTherapy: "suporte de oxigênio",
};

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function scoreRespiratoryRate(value) {
  if (value <= 8) return 3;
  if (value <= 11) return 1;
  if (value <= 20) return 0;
  if (value <= 24) return 2;
  return 3;
}

function scoreOxygenSaturation(value, scale, oxygenStatus) {
  if (scale === 2) {
    if (value <= 83) return 3;
    if (value <= 85) return 2;
    if (value <= 87) return 1;
    if (value <= 92) return 0;
    if (oxygenStatus === "air") return 0;
    if (value <= 94) return 1;
    if (value <= 96) return 2;
    return 3;
  }
  if (value <= 91) return 3;
  if (value <= 93) return 2;
  if (value <= 95) return 1;
  return 0;
}

function scoreSystolicBloodPressure(value) {
  if (value <= 90) return 3;
  if (value <= 100) return 2;
  if (value <= 110) return 1;
  if (value <= 219) return 0;
  return 3;
}

function scorePulse(value) {
  if (value <= 40) return 3;
  if (value <= 50) return 1;
  if (value <= 90) return 0;
  if (value <= 110) return 1;
  if (value <= 130) return 2;
  return 3;
}

function scoreTemperature(value) {
  const rounded = Math.round(value * 10) / 10;
  if (rounded <= 35) return 3;
  if (rounded <= 36) return 1;
  if (rounded <= 38) return 0;
  if (rounded <= 39) return 1;
  return 2;
}

/** NEWS2 chart scoring only; it does not supply a diagnosis or response protocol. */
export function scoreNews2(input) {
  const values = input && typeof input === "object" ? input : {};
  const scale = values.saturationScale === 2 ? 2 : 1;
  const scores = {};
  const missing = [];
  const add = (key, score) => {
    if (score == null) missing.push(PARAMETER_LABELS[key]);
    else scores[key] = score;
  };

  add("respiratoryRate", finite(values.respiratoryRate) && values.respiratoryRate >= 0 ? scoreRespiratoryRate(values.respiratoryRate) : null);
  add("oxygenSaturation", finite(values.oxygenSaturation) && values.oxygenSaturation >= 0 && values.oxygenSaturation <= 100 && (values.oxygenStatus === "air" || values.oxygenStatus === "oxygen")
    ? scoreOxygenSaturation(values.oxygenSaturation, scale, values.oxygenStatus)
    : null);
  add("systolicBloodPressure", finite(values.systolicBloodPressure) && values.systolicBloodPressure >= 0 ? scoreSystolicBloodPressure(values.systolicBloodPressure) : null);
  add("pulse", finite(values.pulse) && values.pulse >= 0 ? scorePulse(values.pulse) : null);
  add("temperature", finite(values.temperature) ? scoreTemperature(values.temperature) : null);
  add("consciousness", values.consciousness === "alert" ? 0 : values.consciousness === "cvpu" ? 3 : null);
  add("oxygenTherapy", values.oxygenStatus === "air" ? 0 : values.oxygenStatus === "oxygen" ? 2 : null);

  const complete = missing.length === 0;
  return {
    complete,
    total: complete ? Object.values(scores).reduce((sum, value) => sum + value, 0) : null,
    missing,
    scores,
    anyThree: Object.values(scores).some((value) => value === 3),
  };
}
