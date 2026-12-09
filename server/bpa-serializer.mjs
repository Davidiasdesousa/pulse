/**
 * Gerador do arquivo BPA-I (BPA Magnético / SIA-SUS).
 *
 * Cópia fiel das regras do projeto bpa_automatico (src/lib/bpa-serializer.ts e
 * bpa-file.ts), que gera arquivos aceitos na importação do BPA Magnético.
 * Mudar uma regra aqui é mudar o arquivo que a prefeitura recebe: altere só
 * junto com o bpa_automatico.
 *
 * Registro BPA-I: 350 posições. Cabeçalho: 130. Linhas com CRLF, texto Latin-1.
 */

export const BPA_RECORD_LENGTH = 350;
export const BPA_HEADER_LENGTH = 130;
export const BPA_CRLF = "\r\n";
export const BPA_TEXT_ENCODING = "latin1";
export const BPA_ORIGIN = "BPA";
/** Posições por folha (01 a 99), como no bpa_automatico. */
export const BPA_SHEET_SIZE = 99;

export class BpaSerializationError extends Error {
  constructor(message) {
    super(message);
    this.name = "BpaSerializationError";
  }
}

export function writeBlank(length) {
  if (!Number.isInteger(length) || length < 0) throw new BpaSerializationError("A largura do campo deve ser um inteiro não negativo.");
  return " ".repeat(length);
}

export function writeAlpha(value, length, location) {
  if (value === null || value === undefined || value === "") return writeBlank(length);
  assertSingleByteText(value, location);
  assertMaximumLength(value, length, location);
  return value.padEnd(length, " ");
}

export function fixedText(value, length, location) {
  return writeAlpha(value.normalize("NFC").slice(0, length), length, location);
}

/** padding: "ZERO_LEFT" | "SPACE_RIGHT" | "EXACT" */
export function writeNumeric(value, length, padding, location) {
  if (value === null || value === undefined || value === "") return writeBlank(length);
  const text = String(value);
  if (!/^[0-9]+$/.test(text)) throw fieldError(location, `deve conter somente números; tamanho encontrado ${text.length}, tamanho permitido ${length}`);
  assertMaximumLength(text, length, location);
  if (padding === "EXACT" && text.length !== length) throw fieldError(location, `possui tamanho ${text.length}; tamanho exigido ${length}`);
  return padding === "ZERO_LEFT" ? text.padStart(length, "0") : text.padEnd(length, " ");
}

export function calculateAge(birthDate, attendanceDate) {
  const birth = parseNormalizedDate(birthDate, { field: "prd-dtnasc" });
  const attendance = parseNormalizedDate(attendanceDate, { field: "prd-dtaten" });
  let age = attendance.year - birth.year;
  if (attendance.month < birth.month || (attendance.month === birth.month && attendance.day < birth.day)) age -= 1;
  if (age < 0) throw new BpaSerializationError("A data de nascimento é posterior à data de atendimento.");
  return age;
}

export function calculateControlField(records) {
  let remainder = 0;
  for (const record of records) {
    const label = recordLabel(record);
    const procedure = requiredInteger(record.values.codigo_procedimento, 10, { field: "prd-pa", recordLabel: label });
    const quantity = requiredInteger(record.values.quantidade, 6, { field: "prd-qt", recordLabel: label });
    remainder = (remainder + (procedure % 1111) + (quantity % 1111)) % 1111;
  }
  return String(1111 + remainder).padStart(4, "0");
}

/**
 * production: { cnes, competenceYear, competenceMonth, cnsProfessional, cbo, team }
 * record: { id, sourceRow, sheetNumber, sequence, values: { chave: texto|null } }
 */
export function serializeBpaIRecord(production, record) {
  const values = record.values;
  const label = recordLabel(record);
  const attendanceDate = requiredDate(values.data_atendimento, { field: "prd-dtaten", recordLabel: label });
  const birthDate = optionalDate(values.data_nascimento, { field: "prd-dtnasc", recordLabel: label });
  const age = birthDate ? calculateAge(birthDate, attendanceDate) : null;
  const patientCns = values.cns || null;
  const patientCpf = patientCns ? null : values.cpf || null;

  const fields = [
    writeNumeric("03", 2, "EXACT", { field: "prd-ident", recordLabel: label }),
    writeNumeric(production.cnes, 7, "ZERO_LEFT", { field: "prd-cnes", recordLabel: label }),
    writeNumeric(formatCompetence(production.competenceYear, production.competenceMonth), 6, "EXACT", { field: "prd-cmp", recordLabel: label }),
    writeNumeric(production.cnsProfessional, 15, "EXACT", { field: "prd_cnsmed", recordLabel: label }),
    writeAlpha(production.cbo, 6, { field: "prd_cbo", recordLabel: label }),
    writeNumeric(dateDigits(attendanceDate), 8, "EXACT", { field: "prd_dtaten", recordLabel: label }),
    writeNumeric(record.sheetNumber, 3, "ZERO_LEFT", { field: "prd-flh", recordLabel: label }),
    writeNumeric(record.sequence, 2, "ZERO_LEFT", { field: "prd-seq", recordLabel: label }),
    writeNumeric(values.codigo_procedimento, 10, "ZERO_LEFT", { field: "prd-pa", recordLabel: label }),
    writeNumeric(patientCns, 15, "EXACT", { field: "prd-cnspac", recordLabel: label }),
    writeAlpha(values.sexo, 1, { field: "prd-sexo", recordLabel: label }),
    writeNumeric(values.municipio_residencia, 6, "EXACT", { field: "prd-ibge", recordLabel: label }),
    writeAlpha(values.cid, 4, { field: "prd-cid", recordLabel: label }),
    writeNumeric(age, 3, "ZERO_LEFT", { field: "prd-ldade", recordLabel: label }),
    writeNumeric(values.quantidade, 6, "ZERO_LEFT", { field: "prd-qt", recordLabel: label }),
    writeNumeric(values.carater_atendimento, 2, "ZERO_LEFT", { field: "prd-caten", recordLabel: label }),
    writeAlpha(values.numero_autorizacao, 13, { field: "prd-naut", recordLabel: label }),
    writeAlpha(BPA_ORIGIN, 3, { field: "prd-org", recordLabel: label }),
    writeAlpha(values.nome?.slice(0, 30), 30, { field: "prd-nmpac", recordLabel: label }),
    writeNumeric(birthDate ? dateDigits(birthDate) : null, 8, "EXACT", { field: "prd-dtnasc", recordLabel: label }),
    writeNumeric(values.raca_cor, 2, "ZERO_LEFT", { field: "prd-raca", recordLabel: label }),
    writeNumeric(values.etnia, 4, "EXACT", { field: "prd-etnia", recordLabel: label }),
    writeNumeric(values.nacionalidade, 3, "EXACT", { field: "prd-nac", recordLabel: label }),
    writeNumeric(values.servico, 3, "EXACT", { field: "prd_srv", recordLabel: label }),
    writeNumeric(values.classificacao, 3, "EXACT", { field: "prd_clf", recordLabel: label }),
    writeBlank(8),
    writeBlank(4),
    writeNumeric(values.cnpj, 14, "EXACT", { field: "prd_cnpj", recordLabel: label }),
    writeNumeric(values.cep, 8, "EXACT", { field: "prd_cep_pcnte", recordLabel: label }),
    writeNumeric(values.codigo_logradouro, 3, "EXACT", { field: "prd_lograd_pcnte", recordLabel: label }),
    writeAlpha(values.endereco?.slice(0, 30), 30, { field: "prd_end_pcnte", recordLabel: label }),
    writeAlpha(values.complemento, 10, { field: "prd_compl_pcnte", recordLabel: label }),
    writeAlpha(values.numero, 5, { field: "prd_num_pcnte", recordLabel: label }),
    writeAlpha(values.bairro, 30, { field: "prd_bairro_pcnte", recordLabel: label }),
    writeNumeric(values.telefone, 11, "SPACE_RIGHT", { field: "prd_ddtel_pcnte", recordLabel: label }),
    writeAlpha(values.email, 40, { field: "prd_email_pcnte", recordLabel: label }),
    writeNumeric(production.team, 10, "ZERO_LEFT", { field: "prd_ine", recordLabel: label }),
    writeNumeric(patientCpf, 11, "EXACT", { field: "prd_cpf_pcnte", recordLabel: label }),
    writeAlpha(values.situacao_rua, 1, { field: "prd_situacao_rua", recordLabel: label }),
  ];

  return assertLineLength(fields.join(""), BPA_RECORD_LENGTH, `Registro BPA-I ${label}`);
}

/** settings: { responsibleName, responsibleAcronym, responsibleDocument, destinationName, destinationIndicator, systemVersion } */
export function serializeRemittanceHeader(input) {
  const fields = [
    writeNumeric("01", 2, "EXACT", { field: "cbc-hdr" }),
    writeAlpha("#BPA#", 5, { field: "cbc-marcador" }),
    writeNumeric(formatCompetence(input.competenceYear, input.competenceMonth), 6, "EXACT", { field: "cbc-mvm" }),
    writeNumeric(input.recordCount, 6, "ZERO_LEFT", { field: "cbc-lin" }),
    writeNumeric(input.sheetCount, 6, "ZERO_LEFT", { field: "cbc-flh" }),
    writeNumeric(input.control, 4, "EXACT", { field: "cbc-smt-vrf" }),
    fixedText(input.settings.responsibleName, 30, { field: "cbc-rsp" }),
    writeAlpha(input.settings.responsibleAcronym, 6, { field: "cbc-sgl" }),
    writeNumeric(input.settings.responsibleDocument, 14, "ZERO_LEFT", { field: "cbc-cgccpf" }),
    writeAlpha(input.settings.destinationName, 40, { field: "cbc-dst" }),
    writeAlpha(input.settings.destinationIndicator, 1, { field: "cbc-dst-in" }),
    writeAlpha(input.settings.systemVersion, 10, { field: "cbc_versao" }),
  ];
  return assertLineLength(fields.join(""), BPA_HEADER_LENGTH, "Cabeçalho da remessa BPA");
}

/** Folha e sequência da posição N (1, 2, 3...) dentro do profissional. */
export function sheetSequence(position) {
  if (!Number.isInteger(position) || position < 1) throw new Error("A posição do registro deve começar em 1.");
  return { sheetNumber: Math.floor((position - 1) / BPA_SHEET_SIZE) + 1, sequence: ((position - 1) % BPA_SHEET_SIZE) + 1 };
}

/**
 * Arquivo com vários profissionais (bpa-file.ts, multipleFile): cada
 * profissional numera as próprias folhas a partir de 001, e as linhas saem
 * ordenadas por CNS do profissional, folha e sequência.
 *
 * items: [{ professional: { key, cns, cbo, cnes, team }, record: { id, sourceRow, values } }]
 * na ordem de atendimento; folha e sequência são distribuídas aqui.
 */
export function serializeMultipleProfessionalFile({ competenceYear, competenceMonth, items, settings }) {
  if (!items.length) throw new BpaSerializationError("Não existem registros válidos para gerar o arquivo BPA.");
  const positions = new Map();
  const pairs = items.map(({ professional, record }) => {
    if (!professional) throw new BpaSerializationError("Existe registro válido sem profissional identificado.");
    const position = (positions.get(professional.key) || 0) + 1;
    positions.set(professional.key, position);
    const allocation = sheetSequence(position);
    if (allocation.sheetNumber > 999) throw new BpaSerializationError("Um profissional excede o limite de 999 folhas.");
    return { professional, record: { ...record, ...allocation } };
  });
  const records = pairs.map((p) => p.record);
  pairs.sort((a, b) =>
    a.professional.cns.localeCompare(b.professional.cns)
    || a.record.sheetNumber - b.record.sheetNumber
    || a.record.sequence - b.record.sequence);
  const control = calculateControlField(records);
  const sheetCount = new Set(pairs.map((item) => `${item.professional.cns}:${item.record.sheetNumber}`)).size;
  const header = serializeRemittanceHeader({ competenceYear, competenceMonth, recordCount: records.length, sheetCount, control, settings });
  const details = pairs.map((item) => serializeBpaIRecord({
    cnes: item.professional.cnes,
    competenceYear,
    competenceMonth,
    cnsProfessional: item.professional.cns,
    cbo: item.professional.cbo,
    team: item.professional.team,
  }, item.record));
  const content = [header, ...details].join(BPA_CRLF) + BPA_CRLF;
  return {
    content,
    bytes: encodeBpaText(content),
    fileName: `BPA-${formatCompetence(competenceYear, competenceMonth)}.txt`,
    recordCount: records.length,
    sheetCount,
    control,
    placement: pairs.map((item) => ({ id: item.record.id, sheetNumber: item.record.sheetNumber, sequence: item.record.sequence })),
  };
}

export function encodeBpaText(content) {
  for (const character of content) {
    const code = character.codePointAt(0) ?? 0;
    if (code > 255) throw new BpaSerializationError("O arquivo contém caractere incompatível com a codificação Latin-1 do BPA.");
  }
  return Buffer.from(content, BPA_TEXT_ENCODING);
}

export function formatCompetence(year, month) {
  if (!Number.isInteger(year) || year < 2000 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new BpaSerializationError("A competência da produção é inválida.");
  }
  return `${String(year).padStart(4, "0")}${String(month).padStart(2, "0")}`;
}

function requiredInteger(value, maxLength, location) {
  if (!value || !/^[0-9]+$/.test(value)) throw fieldError(location, "é obrigatório e deve conter somente números");
  assertMaximumLength(value, maxLength, location);
  return Number(value);
}

function requiredDate(value, location) {
  if (!value) throw fieldError(location, "é obrigatório");
  parseNormalizedDate(value, location);
  return value;
}

function optionalDate(value, location) {
  if (!value) return null;
  parseNormalizedDate(value, location);
  return value;
}

export function parseNormalizedDate(value, location) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw fieldError(location, "deve estar no formato interno AAAA-MM-DD");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) throw fieldError(location, "contém uma data inválida");
  return { year, month, day };
}

function dateDigits(value) {
  return value.replaceAll("-", "");
}

function assertSingleByteText(value, location) {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 || code > 255) throw fieldError(location, "contém caractere incompatível com a codificação Latin-1 do BPA");
  }
}

function assertMaximumLength(value, length, location) {
  if (value.length > length) throw fieldError(location, `possui tamanho ${value.length}; tamanho permitido ${length}`);
}

function assertLineLength(line, expected, label) {
  if (line.length !== expected) throw new BpaSerializationError(`${label} possui ${line.length} caracteres; tamanho exigido ${expected}.`);
  return line;
}

function fieldError(location, problem) {
  const record = location.recordLabel ? ` do ${location.recordLabel}` : "";
  return new BpaSerializationError(`Campo ${location.field}${record} ${problem}.`);
}

function recordLabel(record) {
  return `registro da linha ${record.sourceRow} (${record.id})`;
}
