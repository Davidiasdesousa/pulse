export type PrescriptionType =
  | "simples"
  | "antimicrobiano"
  | "controle_especial_c1"
  | "notificacao_b"
  | "notificacao_a";

export interface RxDraftItem {
  drug: string;
  dcbCode?: string;
  activeIngredient?: string;
  concentration?: string;
  pharmaceuticalForm?: string;
  dosage: string;
  instructions: string;
  route?: string;
  frequency?: string;
  duration?: string;
  quantity?: string;
  continuousUse?: boolean;
  prescriptionType?: PrescriptionType;
  anvisaList?: string;
  notificationNumber?: string;
  overrideReason?: string;
}

export interface CdsAlert {
  id: string;
  severity: "hard" | "warn";
  drug: string;
  title: string;
  detail: string;
}

const norm = (s: string) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

const ALLERGY_GROUPS: Array<{ name: string; triggers: string[]; drugs: string[] }> = [
  {
    name: "Penicilinas / Betalactâmicos",
    triggers: ["penicilina", "amoxicilina", "ampicilina", "betalactamico", "clavulanato"],
    drugs: ["penicilina", "amoxicilina", "ampicilina", "clavulanato", "piperacilina", "benzetacil", "oxacilina"],
  },
  {
    name: "Dipirona / Metamizol",
    triggers: ["dipirona", "metamizol", "novalgina"],
    drugs: ["dipirona", "metamizol", "novalgina", "dorflex", "buscopan composto"],
  },
  {
    name: "AINEs / Anti-inflamatórios",
    triggers: ["aine", "anti-inflamatorio", "ibuprofeno", "diclofenaco", "aas", "aspirina", "naproxeno", "nimesulida", "cetoprofeno"],
    drugs: ["ibuprofeno", "diclofenaco", "aas", "aspirina", "naproxeno", "nimesulida", "cetoprofeno", "meloxicam", "piroxicam", "celecoxibe"],
  },
  {
    name: "Sulfonamidas",
    triggers: ["sulfa", "sulfametoxazol", "bactrim"],
    drugs: ["sulfametoxazol", "bactrim", "sulfadiazina", "sulfassalazina"],
  },
  {
    name: "Iodo / Contraste iodado",
    triggers: ["iodo", "contraste"],
    drugs: ["amiodarona", "iodopovidona", "iodo"],
  },
];

const QT_PROLONGING = [
  "amiodarona",
  "sotalol",
  "azitromicina",
  "claritromicina",
  "ciprofloxacino",
  "levofloxacino",
  "moxifloxacino",
  "ondansetrona",
  "haloperidol",
  "citalopram",
  "escitalopram",
];

const SEVERE_INTERACTIONS: Array<{
  a: string[];
  b: string[];
  severity: "hard" | "warn";
  title: string;
  detail: string;
}> = [
  {
    a: ["isossorbida", "monocordil", "nitroglicerina", "nitrato"],
    b: ["sildenafila", "tadalafila", "vardenafila", "viagra", "cialis"],
    severity: "hard",
    title: "Contraindicação absoluta: Nitrato + Inibidor PDE5",
    detail: "Risco de hipotensão refratária grave e colapso hemodinâmico.",
  },
  {
    a: ["varfarina", "marevan", "rivaroxabana", "xarelto", "apixabana", "eliquis", "dabigatrana", "edoxabana"],
    b: ["ibuprofeno", "diclofenaco", "naproxeno", "nimesulida", "cetoprofeno", "meloxicam", "aas"],
    severity: "hard",
    title: "Interação grave: Anticoagulante + AINE/Antiagregante",
    detail: "Risco elevado de sangramento digestivo e hemorragia maior.",
  },
  {
    a: ["losartana", "valsartana", "enalapril", "captopril", "ramipril", "lisinopril"],
    b: ["espironolactona", "ibuprofeno", "diclofenaco", "naproxeno", "nimesulida"],
    severity: "warn",
    title: "Atenção renal/potássio: IECA/BRA + Espironolactona ou AINE",
    detail: "Monitorar creatinina e potássio sérico (risco de hipercalemia e LRA).",
  },
];

export function checkPrescriptionCds(
  rxItems: RxDraftItem[],
  allergiesRaw?: string,
  currentMedsRaw?: string,
  qtcMsRaw?: string | number | null,
): CdsAlert[] {
  const alerts: CdsAlert[] = [];
  const allergies = norm(allergiesRaw || "");
  const hasRealAllergy = Boolean(allergies && !/^nenhuma|nega|sem alergia/.test(allergies));
  const currentMeds = norm(currentMedsRaw || "");
  const qtc = parseFloat(String(qtcMsRaw || "").replace(",", "."));
  const longQt = Number.isFinite(qtc) && qtc >= 470;

  const prescribedEntries = rxItems
    .map((r) => ({
      item: r,
      label: (r.drug || r.activeIngredient || "").trim(),
      searchText: [r.drug, r.activeIngredient].filter(Boolean).join(" ").trim(),
    }))
    .filter((e) => e.label.length > 0);
  const allActiveText = `${currentMeds} ${prescribedEntries.map((e) => norm(e.searchText)).join(" ")}`;

  // Checagem regulatória: mistura de Notificação A/B com outras classes ou falta de nº do talonário
  const rxTypes = new Set(prescribedEntries.map((e) => e.item.prescriptionType || "simples"));
  if (rxTypes.size > 1 && (rxTypes.has("notificacao_a") || rxTypes.has("notificacao_b"))) {
    alerts.push({
      id: "reg-mistura-notificacao",
      severity: "warn",
      drug: "Receituário",
      title: "Atenção regulatória (Portaria 344/98): classes incompatíveis na mesma folha",
      detail: "Notificação de Receita A (amarela) ou B (azul) exige talonário exclusivo separado de receitas simples, antimicrobianos ou C1.",
    });
  }
  for (const entry of prescribedEntries) {
    const t = entry.item.prescriptionType || "simples";
    if ((t === "notificacao_a" || t === "notificacao_b") && !String(entry.item.notificationNumber || "").trim()) {
      alerts.push({
        id: `reg-num-${norm(entry.label)}`,
        severity: "warn",
        drug: entry.label,
        title: `Número da Notificação de Receita ${t === "notificacao_a" ? "A" : "B"} não informado`,
        detail: "Informe a numeração do talonário autorizado pela Vigilância Sanitária para emissão controlada (Portaria SVS/MS 344/98).",
      });
    }
  }

  for (const entry of prescribedEntries) {
    const rawDrug = entry.label;
    const d = norm(entry.searchText);

    // 1. Alergia direta ou cruzada
    if (hasRealAllergy) {
      let matched = false;
      for (const grp of ALLERGY_GROUPS) {
        if (grp.triggers.some((t) => allergies.includes(t)) && grp.drugs.some((m) => d.includes(m))) {
          alerts.push({
            id: `alergia-${d}-${grp.name}`,
            severity: "hard",
            drug: rawDrug,
            title: `BLOQUEIO DE ALERGIA: ${rawDrug} (${grp.name})`,
            detail: `Paciente possui alergia registrada ("${allergiesRaw}"). Remova o item ou justifique o override clínico.`,
          });
          matched = true;
          break;
        }
      }
      if (!matched && d.length >= 4 && allergies.includes(d.split(/\s+/)[0])) {
        alerts.push({
          id: `alergia-direta-${d}`,
          severity: "hard",
          drug: rawDrug,
          title: `BLOQUEIO DE ALERGIA DIRETA: ${rawDrug}`,
          detail: `Termo compatível com alergia registrada ("${allergiesRaw}"). Remova o item ou justifique o override.`,
        });
      }
    }

    // 2. QTc prolongado
    if (longQt && QT_PROLONGING.some((q) => d.includes(q))) {
      alerts.push({
        id: `qtc-${d}`,
        severity: "hard",
        drug: rawDrug,
        title: `RISCO DE ARRITMIA (QTc ${qtc} ms): ${rawDrug}`,
        detail: "Fármaco prolongador de intervalo QT com risco de Torsades de Pointes.",
      });
    }

    // 3. Interações graves com medicações em uso ou outros itens da receita
    for (const inter of SEVERE_INTERACTIONS) {
      const inA = inter.a.some((k) => d.includes(k));
      const inB = inter.b.some((k) => d.includes(k));
      if (inA && inter.b.some((k) => allActiveText.includes(k))) {
        alerts.push({ id: `int-${inter.title}-${d}`, severity: inter.severity, drug: rawDrug, title: inter.title, detail: inter.detail });
      } else if (inB && inter.a.some((k) => allActiveText.includes(k))) {
        alerts.push({ id: `int-${inter.title}-${d}`, severity: inter.severity, drug: rawDrug, title: inter.title, detail: inter.detail });
      }
    }
  }

  // Deduplica por id
  const seen = new Set<string>();
  return alerts.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
}
