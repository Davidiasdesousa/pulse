/**
 * SUS no consultorio: catalogo CIAP-2 (Classificacao Internacional de Atencao Primaria, usada no
 * PEC/e-SUS APS), ao lado do CID-10 na evolucao.
 *
 * Frente PRONT (porte do projeto original): so a parte do CIAP-2. A exportacao BPA-I do original
 * (buildBpaIExport) e da frente SUS e entra neste mesmo arquivo na integracao.
 */

export const CIAP2_CATALOG = [
  { code: "A03", label: "Febre", chapter: "A - Geral e inespecífico" },
  { code: "A04", label: "Debilidade / cansaço geral / fadiga", chapter: "A - Geral e inespecífico" },
  { code: "A97", label: "Sem doença / exame preventivo de rotina", chapter: "A - Geral e inespecífico" },
  { code: "A98", label: "Medicina preventiva / manutenção da saúde", chapter: "A - Geral e inespecífico" },
  { code: "D01", label: "Dor abdominal generalizada / cólicas", chapter: "D - Digestivo" },
  { code: "D02", label: "Dores abdominais epigástricas", chapter: "D - Digestivo" },
  { code: "D06", label: "Outras dores abdominais localizadas", chapter: "D - Digestivo" },
  { code: "D11", label: "Diarreia", chapter: "D - Digestivo" },
  { code: "D19", label: "Sinais / sintomas dos dentes e gengivas", chapter: "D - Digestivo" },
  { code: "D82", label: "Doença dos dentes ou gengivas (cárie / periodontite)", chapter: "D - Digestivo" },
  { code: "F02", label: "Olho vermelho", chapter: "F - Olhos" },
  { code: "H01", label: "Dor de ouvido / otalgia", chapter: "H - Ouvidos" },
  { code: "K01", label: "Dor atribuída ao coração / precordialgia", chapter: "K - Circulatório" },
  { code: "K02", label: "Sensação de pressão / aperto atribuída ao coração", chapter: "K - Circulatório" },
  { code: "K04", label: "Palpitações / percepção dos batimentos cardíacos", chapter: "K - Circulatório" },
  { code: "K07", label: "Tornozelos inchados / edema", chapter: "K - Circulatório" },
  { code: "K74", label: "Doença cardíaca isquêmica com angina", chapter: "K - Circulatório" },
  { code: "K75", label: "Infarto agudo do miocárdio", chapter: "K - Circulatório" },
  { code: "K77", label: "Insuficiência cardíaca", chapter: "K - Circulatório" },
  { code: "K78", label: "Fibrilação / flutter atrial", chapter: "K - Circulatório" },
  { code: "K86", label: "Hipertensão sem complicações", chapter: "K - Circulatório" },
  { code: "K87", label: "Hipertensão com complicações", chapter: "K - Circulatório" },
  { code: "K95", label: "Veias varicosas da perna", chapter: "K - Circulatório" },
  { code: "L01", label: "Sinais / sintomas do pescoço (cervicalgia)", chapter: "L - Musculoesquelético" },
  { code: "L02", label: "Sinais / sintomas da região dorsal (dorsalgia)", chapter: "L - Musculoesquelético" },
  { code: "L03", label: "Sinais / sintomas da região lombar (lombalgia)", chapter: "L - Musculoesquelético" },
  { code: "L08", label: "Sinais / sintomas dos ombros", chapter: "L - Musculoesquelético" },
  { code: "L15", label: "Sinais / sintomas do joelho", chapter: "L - Musculoesquelético" },
  { code: "L84", label: "Síndrome da coluna sem irradiação de dor", chapter: "L - Musculoesquelético" },
  { code: "L86", label: "Síndrome vertebral com irradiação de dor", chapter: "L - Musculoesquelético" },
  { code: "N01", label: "Cefaleia", chapter: "N - Neurológico" },
  { code: "N17", label: "Vertigens / tonturas", chapter: "N - Neurológico" },
  { code: "P01", label: "Sensação de ansiedade / nervosismo / tensão", chapter: "P - Psicológico" },
  { code: "P03", label: "Tristeza / sensação de depressão", chapter: "P - Psicológico" },
  { code: "P06", label: "Perturbação do sono / insônia", chapter: "P - Psicológico" },
  { code: "P74", label: "Distúrbio ansioso / estado de ansiedade", chapter: "P - Psicológico" },
  { code: "P76", label: "Perturbações depressivas", chapter: "P - Psicológico" },
  { code: "R02", label: "Falta de ar / dispneia", chapter: "R - Respiratório" },
  { code: "R05", label: "Tosse", chapter: "R - Respiratório" },
  { code: "R21", label: "Sinais / sintomas da garganta", chapter: "R - Respiratório" },
  { code: "R74", label: "Infecção aguda do aparelho respiratório superior (IVAS)", chapter: "R - Respiratório" },
  { code: "R96", label: "Asma", chapter: "R - Respiratório" },
  { code: "S06", label: "Erupção cutânea localizada", chapter: "S - Pele" },
  { code: "T82", label: "Obesidade", chapter: "T - Endócrino / Metabólico" },
  { code: "T89", label: "Diabetes insulinodependente (DM1)", chapter: "T - Endócrino / Metabólico" },
  { code: "T90", label: "Diabetes não insulinodependente (DM2)", chapter: "T - Endócrino / Metabólico" },
  { code: "T93", label: "Alteração no metabolismo dos lipídeos (dislipidemia)", chapter: "T - Endócrino / Metabólico" },
  { code: "U71", label: "Cistite / outra infecção urinária", chapter: "U - Urinário" },
  { code: "W78", label: "Gravidez / pré-natal", chapter: "W - Gravidez e Planejamento Familiar" },
  { code: "X37", label: "Exame citológico / preventivo ginecológico", chapter: "X - Genital Feminino" },
  { code: "Y06", label: "Sinais / sintomas da próstata", chapter: "Y - Genital Masculino" },
  { code: "Z01", label: "Pobreza / problemas econômicos", chapter: "Z - Problemas Sociais" },
];

function normText(v) {
  return String(v || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export function isValidCiap2(code) {
  return /^[A-Z]\d{2}$/.test(String(code || "").trim().toUpperCase());
}

export function searchCiap2(q = "", limit = 20) {
  const term = normText(q);
  const max = Math.max(1, Math.min(100, Number(limit) || 20));
  if (!term) return CIAP2_CATALOG.slice(0, max);
  return CIAP2_CATALOG.filter(
    (item) => normText(item.code).includes(term) || normText(item.label).includes(term) || normText(item.chapter).includes(term),
  ).slice(0, max);
}
