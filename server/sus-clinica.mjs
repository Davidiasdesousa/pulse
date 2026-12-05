/**
 * Radar SUS da clínica: cruza os serviços (com código SIGTAP) e os contratos
 * com prefeitura com a tabela oficial do SUS. Responde "o que isso muda para
 * mim?": preço SUS de cada serviço, o que mudou na última competência, código
 * revogado (faturar gera glosa), regras que pegam o atendimento e quanto a
 * prefeitura paga a mais (ou a menos) que a tabela.
 */
import {
  DOC_LABELS,
  SEXO_LABELS,
  formatCompetenciaLabel,
  formatSigtapCode,
  getAvailableCompetencias,
} from "./datasus.mjs";

const susPrice = (row) => (row ? (row.valor_amb_cents > 0 ? row.valor_amb_cents : row.valor_total_cents) : 0);

function ageLabel(min, max) {
  if (min >= 999 && max >= 999) return "";
  const a = min >= 999 ? 0 : min;
  // 130+ anos na tabela quer dizer "sem limite".
  const b = max >= 130 ? null : max;
  if (a === 0 && b === null) return "";
  if (b === null) return `a partir de ${a} anos`;
  if (a === 0) return `até ${b} anos`;
  return `${a} a ${b} anos`;
}

function procRow(susDb, code, cmp) {
  const digits = String(code || "").replace(/\D/g, "");
  if (!digits || !cmp) return null;
  if (digits.length === 10) {
    return susDb
      .prepare(`SELECT p.*, r.doc AS pa_doc, r.laudo AS pa_laudo, r.exig_cbo AS pa_exig_cbo, r.exig_aut AS pa_exig_aut
                FROM sus_procedimentos p LEFT JOIN sus_pa_regras r ON r.competencia = p.competencia AND r.codigo = p.codigo
                WHERE p.competencia = ? AND p.codigo = ?`)
      .get(cmp, digits);
  }
  return susDb
    .prepare(`SELECT p.*, r.doc AS pa_doc, r.laudo AS pa_laudo, r.exig_cbo AS pa_exig_cbo, r.exig_aut AS pa_exig_aut
              FROM sus_procedimentos p LEFT JOIN sus_pa_regras r ON r.competencia = p.competencia AND r.codigo = p.codigo
              WHERE p.competencia = ? AND p.codigo9 = ? LIMIT 1`)
    .get(cmp, digits.slice(0, 9));
}

/** Regras que podem barrar a cobrança, em português simples. */
function rulesOf(row) {
  const rules = [];
  if (row.sexo && row.sexo !== "A" && row.sexo !== "I") rules.push(`Só ${String(SEXO_LABELS[row.sexo] || row.sexo).toLowerCase()}`);
  const age = ageLabel(row.idade_min, row.idade_max);
  if (age) rules.push(`Idade: ${age}`);
  if (row.qtd_max > 0 && row.qtd_max < 9999) rules.push(`Até ${row.qtd_max} por paciente no mês`);
  if (row.pa_doc) rules.push(`Lança em ${DOC_LABELS[row.pa_doc] || row.pa_doc}`);
  if (row.pa_laudo && row.pa_laudo !== "00") rules.push("Precisa de laudo");
  if (row.pa_exig_aut === "S") rules.push("Precisa de autorização");
  if (row.pa_exig_cbo === "S") rules.push("Confere a profissão (CBO)");
  return rules;
}

function ruleChanges(prev, cur) {
  const out = [];
  if (!prev || !cur) return out;
  if (prev.sexo !== cur.sexo) out.push(`Sexo: ${SEXO_LABELS[prev.sexo] || prev.sexo} → ${SEXO_LABELS[cur.sexo] || cur.sexo}`);
  if (prev.idade_min !== cur.idade_min || prev.idade_max !== cur.idade_max) {
    out.push(`Idade: ${ageLabel(prev.idade_min, prev.idade_max) || "livre"} → ${ageLabel(cur.idade_min, cur.idade_max) || "livre"}`);
  }
  if (prev.qtd_max !== cur.qtd_max) {
    const q = (v) => (v >= 9999 ? "livre" : String(v));
    out.push(`Quantidade no mês: ${q(prev.qtd_max)} → ${q(cur.qtd_max)}`);
  }
  if ((prev.pa_laudo || "00") !== (cur.pa_laudo || "00")) out.push(cur.pa_laudo && cur.pa_laudo !== "00" ? "Passou a pedir laudo" : "Deixou de pedir laudo");
  if ((prev.pa_doc || "") !== (cur.pa_doc || "")) out.push(`Instrumento: ${DOC_LABELS[prev.pa_doc] || prev.pa_doc || "—"} → ${DOC_LABELS[cur.pa_doc] || cur.pa_doc || "—"}`);
  if ((prev.pa_exig_cbo || "") !== (cur.pa_exig_cbo || "")) out.push(cur.pa_exig_cbo === "S" ? "Passou a conferir a profissão (CBO)" : "Deixou de conferir a profissão (CBO)");
  return out;
}

/**
 * Situação de um código SIGTAP na tabela atual. Usado para cada serviço e
 * para cada item de contrato com prefeitura.
 */
function codeSituation(susDb, code, latest, previous, history) {
  const cur = procRow(susDb, code, latest);
  const prev = previous ? procRow(susDb, code, previous) : null;
  if (!cur) {
    const last = susDb
      .prepare("SELECT competencia, descricao FROM sus_procedimentos WHERE codigo = ? OR codigo9 = ? ORDER BY competencia DESC LIMIT 1")
      .get(String(code).replace(/\D/g, ""), String(code).replace(/\D/g, "").slice(0, 9));
    return last
      ? { status: "revogado", procName: last.descricao, lastSeen: last.competencia, lastSeenLabel: formatCompetenciaLabel(last.competencia), susCents: 0, prevCents: 0, pct: null, rules: [], changes: [], history: [] }
      : { status: "nao_encontrado", procName: "", susCents: 0, prevCents: 0, pct: null, rules: [], changes: [], history: [] };
  }
  const susCents = susPrice(cur);
  const prevCents = prev ? susPrice(prev) : susCents;
  const pct = prev && prevCents > 0 && prevCents !== susCents ? Math.round(((susCents - prevCents) / prevCents) * 1000) / 10 : prev && prevCents !== susCents ? null : 0;
  const changes = ruleChanges(prev, cur);
  let status = "ok";
  if (!prev && previous) status = "novo";
  else if (susCents < prevCents) status = "caiu";
  else if (susCents > prevCents) status = "subiu";
  else if (changes.length) status = "regra";
  return {
    status,
    codigo: cur.codigo,
    procName: cur.descricao,
    susCents,
    prevCents,
    pct,
    rules: rulesOf(cur),
    changes,
    history: history
      .map((cmp) => {
        const h = susDb.prepare("SELECT valor_amb_cents, valor_total_cents FROM sus_procedimentos WHERE competencia = ? AND codigo = ?").get(cmp, cur.codigo);
        return { competencia: cmp, label: formatCompetenciaLabel(cmp), cents: h ? susPrice(h) : null };
      })
      .reverse(),
  };
}

const ALERT = new Set(["revogado", "nao_encontrado", "caiu", "regra"]);

const SQL_USO_30D = `SELECT service_id, COUNT(*) AS n FROM appointments
                WHERE clinic_id = ? AND status = 'completed' AND kind != 'block' AND substr(starts_at, 1, 10) >= ?
                GROUP BY service_id`;
const SQL_SERVICOS = "SELECT id, name, category, price_cents, sigtap_code, sigtap_name FROM services WHERE clinic_id = ? AND active = 1 ORDER BY sort_order, name";
const SQL_CONTRATOS = `SELECT id, number, title, client_type, client_name, status, items_json, monthly_cap_cents, starts_on, ends_on
              FROM contracts WHERE clinic_id = ? AND kind = 'convenio' AND status IN ('rascunho', 'ativo') ORDER BY status, client_name`;

function desde30Dias() {
  return new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
}

/**
 * Versao sincrona (repasse legado do banco principal): usada por routes-sus.mjs (nucleo).
 * Fronteira da M1-T6.G1; a integracao (M1-T6.INT) converte junto com o chamador.
 */
export function buildClinicSusRadar(db, susDb, clinicId) {
  const since = desde30Dias();
  const usageRows = db.prepare(SQL_USO_30D).all(clinicId, since);
  const serviceRows = db.prepare(SQL_SERVICOS).all(clinicId);
  const contractRows = db.prepare(SQL_CONTRATOS).all(clinicId);
  return montarRadar(susDb, usageRows, serviceRows, contractRows);
}

/** Versao assincrona: o banco principal `db` e a interface Db; o sus.sqlite (susDb) segue sincrono. */
export async function buildClinicSusRadarAsync(db, susDb, clinicId) {
  const since = desde30Dias();
  const usageRows = await db.all(SQL_USO_30D, [clinicId, since]);
  const serviceRows = await db.all(SQL_SERVICOS, [clinicId]);
  const contractRows = await db.all(SQL_CONTRATOS, [clinicId]);
  return montarRadar(susDb, usageRows, serviceRows, contractRows);
}

function montarRadar(susDb, usageRows, serviceRows, contractRows) {
  const available = susDb ? getAvailableCompetencias(susDb) : [];
  const latest = available[0] || null;
  const previous = available[1] || null;
  const history = available.slice(0, 6);

  const usage = new Map(usageRows.map((r) => [r.service_id, r.n]));

  const services = serviceRows
    .map((s) => {
      const base = {
        serviceId: s.id,
        name: s.name,
        category: s.category,
        priceCents: s.price_cents,
        sigtapCode: s.sigtap_code || "",
        sigtapCodeFormatted: s.sigtap_code ? formatSigtapCode(s.sigtap_code) : "",
        sigtapName: s.sigtap_name || "",
        doneLast30: usage.get(s.id) || 0,
      };
      if (!s.sigtap_code) return { ...base, status: "sem_codigo", susCents: 0, prevCents: 0, pct: null, rules: [], changes: [], history: [] };
      if (!latest) return { ...base, status: "sem_base", susCents: 0, prevCents: 0, pct: null, rules: [], changes: [], history: [] };
      const sit = codeSituation(susDb, s.sigtap_code, latest, previous, history);
      return {
        ...base,
        ...sit,
        // Quanto a tabela SUS paga perto do preço particular (100 = igual).
        susVsPricePct: s.price_cents > 0 && sit.susCents > 0 ? Math.round((sit.susCents / s.price_cents) * 1000) / 10 : null,
      };
    });

  const contracts = contractRows
    .map((c) => {
      let items = [];
      try {
        items = JSON.parse(c.items_json || "[]");
      } catch {
        items = [];
      }
      const svcById = new Map(services.map((s) => [s.serviceId, s]));
      const rows = items.map((it) => {
        const code = String(it.sigtapCode || svcById.get(it.serviceId)?.sigtapCode || "").replace(/\D/g, "");
        const base = { serviceId: it.serviceId || null, name: it.name || svcById.get(it.serviceId)?.name || "Serviço", unitCents: Number(it.unitCents) || 0, sigtapCode: code };
        if (!code || !latest) return { ...base, status: code ? "sem_base" : "sem_codigo", susCents: 0, multiplier: null };
        const sit = codeSituation(susDb, code, latest, previous, []);
        return {
          ...base,
          status: sit.status,
          procName: sit.procName,
          susCents: sit.susCents,
          multiplier: sit.susCents > 0 && base.unitCents > 0 ? Math.round((base.unitCents / sit.susCents) * 100) / 100 : null,
        };
      });
      return {
        id: c.id,
        number: c.number,
        title: c.title,
        clientType: c.client_type,
        clientName: c.client_name,
        status: c.status,
        monthlyCapCents: c.monthly_cap_cents,
        items: rows,
        alerts: rows.filter((r) => ALERT.has(r.status)).length,
      };
    });

  const linked = services.filter((s) => s.sigtapCode);
  const alerts = linked.filter((s) => ALERT.has(s.status)).length + contracts.reduce((n, c) => n + c.alerts, 0);
  return {
    indexed: Boolean(latest),
    competencia: latest,
    competenciaLabel: latest ? formatCompetenciaLabel(latest) : "",
    previous,
    previousLabel: previous ? formatCompetenciaLabel(previous) : "",
    summary: {
      services: services.length,
      linked: linked.length,
      unlinked: services.length - linked.length,
      alerts,
      revoked: linked.filter((s) => s.status === "revogado" || s.status === "nao_encontrado").length,
      priceUp: linked.filter((s) => s.status === "subiu").length,
      priceDown: linked.filter((s) => s.status === "caiu").length,
      ruleChanged: linked.filter((s) => s.changes.length > 0).length,
      prefeituraContracts: contracts.length,
    },
    services,
    contracts,
  };
}

/** Número do selo no menu: só o que pede ação nesta clínica. */
export async function countClinicSusAlerts(db, susDb, clinicId) {
  try {
    return (await buildClinicSusRadarAsync(db, susDb, clinicId)).summary.alerts;
  } catch {
    return 0;
  }
}
