/**
 * Assistente de IA das Conversas (portado do ZapFlow e adaptado para clinica).
 *
 * - Provedores com a chave da propria clinica (BYOK): Anthropic, OpenAI, Gemini, Grok, DeepSeek,
 *   OpenRouter e qualquer endpoint compativel com OpenAI (Ollama, LM Studio).
 * - Respostas por regra (boas-vindas, fora do horario, palavra-chave) antes da IA.
 * - Espera o paciente parar de digitar, pausa quando um atendente assume, limite diario.
 * - Regras de saude: nao diagnostica, nao prescreve, emergencia vai para o SAMU 192, e passa
 *   para a equipe quando nao sabe. Para a IA vai so o necessario (nada de prontuario).
 */
import crypto from "node:crypto";
import { ordemMensagem } from "./db.mjs";
import { humanizeText } from "./humanize.mjs";
import { safeFetch } from "./net-guard.mjs";
import { decryptJson, encryptJson } from "./secrets.mjs";
import { isProduction } from "./security.mjs";
import { QUEUES, createMemoryJobs } from "./jobs/boss.mjs";
import { DOLAR_PADRAO, MODELOS_SUGERIDOS, ensureIaUsageTable, gastoDoMesCents, precoDoModelo, registrarUso, resumoGastosIa } from "./ia-custos.mjs";

export const AI_PROVIDERS = {
  anthropic: { label: "Anthropic (Claude)", defaultModel: "claude-sonnet-5-5", needsKey: true },
  openai: { label: "OpenAI", defaultModel: "gpt-5-mini", needsKey: true },
  gemini: { label: "Google Gemini", defaultModel: "gemini-flash-latest", needsKey: true },
  grok: { label: "xAI Grok", defaultModel: "grok-4.3", needsKey: true },
  deepseek: { label: "DeepSeek", defaultModel: "deepseek-chat", needsKey: true },
  openrouter: { label: "OpenRouter", defaultModel: "openai/gpt-5-mini", needsKey: true },
  ollama: { label: "Ollama / compatível com OpenAI", defaultModel: "llama3.2", needsKey: false },
};

const ENDPOINTS = {
  openai: "https://api.openai.com/v1/chat/completions",
  grok: "https://api.x.ai/v1/chat/completions",
  deepseek: "https://api.deepseek.com/v1/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  ollama: "http://127.0.0.1:11434/v1/chat/completions",
};

export const HANDOFF_MARKER = "[ATENDENTE]";
/** Agente manda a conversa para outro setor: [SETOR: Financeiro]. */
const ROUTE_MARKER_RE = /\[SETOR:\s*([^\]]{1,60})\]/i;
const ROUTE_MARKER_HINT = "[SETOR: NOME]";

export const AI_SETTINGS_DEFAULTS = {
  autoReply: false,
  debounceSec: 8,
  humanPauseHours: 12,
  maxRepliesPerDay: 300,
  instructions: "",
  welcome: {
    enabled: false,
    text: "Oi, {nome}! 👋 Aqui é da {clinica}. Já vamos te atender. Me conta: como podemos ajudar?",
  },
  away: {
    enabled: false,
    start: "08:00",
    end: "18:00",
    days: [1, 2, 3, 4, 5],
    text: "Oi, {nome}! Nosso atendimento é de seg a sex, das 8h às 18h. Deixa sua mensagem que a equipe responde assim que abrir. Se for urgência, ligue 192 (SAMU).",
  },
  keywords: [],
  // Modelo de cada uso ("" = o modelo padrão da chave). Cada agente pode ter o seu.
  modelos: { whatsapp: "", medico: "" },
  // O que cada IA pode fazer.
  permissoes: {
    whatsapp: { precos: true, linkAgendamento: true, proximaConsulta: true, encaminharSetor: true },
    medico: { ativo: true, profissional: true, enfermagem: false, dadosDaConsulta: true },
  },
  // Custos: cotação do dólar, preço por modelo corrigido pela clínica e teto mensal (0 = sem teto).
  custos: { dolar: 5.5, tetoMensalReais: 0, precos: {} },
};

const isOpenAiReasoning = (model) => {
  const m = String(model || "").trim().toLowerCase().replace(/^openai\//, "");
  if (/^o\d/.test(m)) return true;
  const gpt = m.match(/^gpt-(\d+)/);
  return Boolean(gpt && Number(gpt[1]) >= 5);
};

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

const toMin = (hhmm) => {
  const [h, m] = String(hhmm || "00:00").split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
};

function nowSaoPaulo(date = new Date()) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const dias = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { day: dias[p.weekday], minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

export function isOutsideHours(away, date = new Date()) {
  const { day, minutes } = nowSaoPaulo(date);
  if (!Array.isArray(away?.days) || !away.days.includes(day)) return true;
  const ini = toMin(away.start);
  const fim = toMin(away.end);
  return ini <= fim ? minutes < ini || minutes >= fim : minutes < ini && minutes >= fim;
}

/** "AAAA-MM-DDTHH:mm:ss" no horario de Sao Paulo (formato das consultas no banco). */
function nowSpLocal() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
      .formatToParts(new Date())
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${String(Number(p.hour) % 24).padStart(2, "0")}:${p.minute}:${p.second}`;
}

function todayStartIso() {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  return new Date(`${ymd}T00:00:00-03:00`).toISOString();
}

const brl = (cents) => (Number(cents || 0) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function allowPrivateAiUrl() {
  if (process.env.PULSO_ALLOW_PRIVATE_GATEWAYS === "1") return true;
  if (process.env.PULSO_ALLOW_PRIVATE_GATEWAYS === "0") return false;
  return !isProduction();
}

export function createAiService(db, wa, { log = console, fetchImpl = (...args) => globalThis.fetch(...args), jobs = null } = {}) {
  // Fila do debounce (M3-T3). Sem fila do app (testes que montam o servico sozinho): uma fila
  // no processo, com o handler registrado aqui mesmo.
  const filaPropria = !jobs;
  const fila = jobs || createMemoryJobs({ log });
  if (db.dialect === "sqlite") {
    // M2-T7: remover ramo sqlite (Postgres: o schema vem das migracoes)
    db.raw.exec(`
      CREATE TABLE IF NOT EXISTS clinic_ai (
        clinic_id TEXT PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
        config_enc TEXT NOT NULL DEFAULT '',
        settings_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      )
    `);

    // Agentes de IA: cada um com nome, instruções e setor. Entram na distribuição como um atendente.
    db.raw.exec(`
      CREATE TABLE IF NOT EXISTS wa_ai_agents (
        id TEXT PRIMARY KEY,
        clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        instructions TEXT NOT NULL DEFAULT '',
        department_id TEXT DEFAULT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      )
    `);
    ensureIaUsageTable(db.raw);
    try {
      db.raw.prepare("SELECT model FROM wa_ai_agents LIMIT 1").get();
    } catch {
      db.raw.exec("ALTER TABLE wa_ai_agents ADD COLUMN model TEXT NOT NULL DEFAULT ''");
    }
    try {
      db.raw.prepare("SELECT assigned_agent_id FROM wa_contacts LIMIT 1").get();
    } catch {
      db.raw.exec("ALTER TABLE wa_contacts ADD COLUMN assigned_agent_id TEXT DEFAULT NULL");
    }
  }

  /** Ponte com o multiatendimento (atendimento.mjs liga isto): passar para a equipe e trocar de setor. */
  let teamBridge = { handoff: () => {}, route: () => false };
  function setTeamBridge(bridge) {
    teamBridge = { ...teamBridge, ...bridge };
  }

  const formatAgent = (a) => ({
    id: a.id,
    name: a.name,
    instructions: a.instructions,
    departmentId: a.department_id || null,
    active: Boolean(a.active),
    model: a.model || "",
  });

  async function listAgents(clinicId) {
    return (await db.all("SELECT * FROM wa_ai_agents WHERE clinic_id = ? ORDER BY created_at", [clinicId])).map(formatAgent);
  }

  async function getAgent(clinicId, agentId) {
    if (!agentId) return null;
    const a = await db.one("SELECT * FROM wa_ai_agents WHERE id = ? AND clinic_id = ?", [agentId, clinicId]);
    return a ? formatAgent(a) : null;
  }

  /** Agente ativo que atende este setor (null = conversas sem setor, a triagem). */
  async function agentForDepartment(clinicId, departmentId) {
    const a = departmentId
      ? await db.one("SELECT * FROM wa_ai_agents WHERE clinic_id = ? AND department_id = ? AND active = 1 ORDER BY created_at LIMIT 1", [clinicId, departmentId])
      : await db.one("SELECT * FROM wa_ai_agents WHERE clinic_id = ? AND department_id IS NULL AND active = 1 ORDER BY created_at LIMIT 1", [clinicId]);
    return a ? formatAgent(a) : null;
  }

  async function saveAgent(clinicId, { id, name, instructions, departmentId, active, model }) {
    const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
    const cleanName = String(name || "").trim().slice(0, 40);
    if (!cleanName) throw fail(400, "Dê um nome ao agente.", "INVALID_NAME");
    const dep = departmentId ? String(departmentId) : null;
    if (dep && !(await db.one("SELECT 1 FROM wa_departments WHERE id = ? AND clinic_id = ?", [dep, clinicId]))) {
      throw fail(404, "Setor não encontrado.", "NOT_FOUND");
    }
    const text = String(instructions || "").slice(0, 4000);
    const on = active === false ? 0 : 1;
    const modelo = String(model || "").trim().slice(0, 120);
    if (id) {
      await db.tx(async (tx) => {
        const cur = await tx.one("SELECT id FROM wa_ai_agents WHERE id = ? AND clinic_id = ?", [id, clinicId]);
        if (!cur) throw fail(404, "Agente não encontrado.", "NOT_FOUND");
        await tx.run("UPDATE wa_ai_agents SET name = ?, instructions = ?, department_id = ?, active = ?, model = ? WHERE id = ?", [cleanName, text, dep, on, modelo, id]);
        // Desligado ou mudou de setor: as conversas dele voltam para a fila do setor.
        if (!on) await tx.run("UPDATE wa_contacts SET assigned_agent_id = NULL WHERE clinic_id = ? AND assigned_agent_id = ?", [clinicId, id]);
      });
      return await getAgent(clinicId, id);
    }
    const newId = `agt_${crypto.randomBytes(8).toString("hex")}`;
    await db.run("INSERT INTO wa_ai_agents (id, clinic_id, name, instructions, department_id, active, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      newId,
      clinicId,
      cleanName,
      text,
      dep,
      on,
      modelo,
      new Date().toISOString(),
    ]);
    return await getAgent(clinicId, newId);
  }

  async function deleteAgent(clinicId, agentId) {
    await db.tx(async (tx) => {
      const cur = await tx.one("SELECT id FROM wa_ai_agents WHERE id = ? AND clinic_id = ?", [agentId, clinicId]);
      if (!cur) throw Object.assign(new Error("Agente não encontrado."), { status: 404, code: "NOT_FOUND" });
      await tx.run("UPDATE wa_contacts SET assigned_agent_id = NULL WHERE clinic_id = ? AND assigned_agent_id = ?", [clinicId, agentId]);
      await tx.run("DELETE FROM wa_ai_agents WHERE id = ?", [agentId]);
    });
  }

  // Estado do debounce e do aviso de ausencia mora em wa_contacts (ai_ticket, last_away_at):
  // vale entre instancias da API e sobrevive a restart (M3-T3, spec D8).

  // ---------------------------------------------------------------------------
  // Configuracao
  // ---------------------------------------------------------------------------

  async function getRow(clinicId) {
    let row = await db.one("SELECT * FROM clinic_ai WHERE clinic_id = ?", [clinicId]);
    if (!row) {
      await db.run("INSERT INTO clinic_ai (clinic_id, updated_at) VALUES (?, ?) ON CONFLICT DO NOTHING", [clinicId, new Date().toISOString()]);
      row = await db.one("SELECT * FROM clinic_ai WHERE clinic_id = ?", [clinicId]);
    }
    return row;
  }

  async function lerSettings(clinicId) {
    let cur = {};
    try {
      cur = JSON.parse((await getRow(clinicId)).settings_json || "{}");
    } catch {}
    return montarSettings(cur);
  }

  function montarSettings(cur) {
    return {
      ...AI_SETTINGS_DEFAULTS,
      ...cur,
      welcome: { ...AI_SETTINGS_DEFAULTS.welcome, ...(cur.welcome || {}) },
      away: { ...AI_SETTINGS_DEFAULTS.away, ...(cur.away || {}) },
      keywords: Array.isArray(cur.keywords) ? cur.keywords : [],
      modelos: { ...AI_SETTINGS_DEFAULTS.modelos, ...(cur.modelos || {}) },
      permissoes: {
        whatsapp: { ...AI_SETTINGS_DEFAULTS.permissoes.whatsapp, ...(cur.permissoes?.whatsapp || {}) },
        medico: { ...AI_SETTINGS_DEFAULTS.permissoes.medico, ...(cur.permissoes?.medico || {}) },
      },
      custos: { ...AI_SETTINGS_DEFAULTS.custos, ...(cur.custos || {}), precos: { ...(cur.custos?.precos || {}) } },
    };
  }

  function calcSettings(base, input = {}) {
    const clampNum = (v, min, max, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    };
    const hhmm = (v, fallback) => (/^\d{2}:\d{2}$/.test(String(v || "")) ? String(v) : fallback);
    const next = {
      autoReply: input.autoReply ?? base.autoReply,
      debounceSec: clampNum(input.debounceSec ?? base.debounceSec, 0, 60, 8),
      humanPauseHours: clampNum(input.humanPauseHours ?? base.humanPauseHours, 0, 720, 12),
      maxRepliesPerDay: clampNum(input.maxRepliesPerDay ?? base.maxRepliesPerDay, 0, 5000, 300),
      instructions: String(input.instructions ?? base.instructions).slice(0, 4000),
      welcome: {
        enabled: Boolean(input.welcome?.enabled ?? base.welcome.enabled),
        text: String(input.welcome?.text ?? base.welcome.text).slice(0, 1000).trim() || AI_SETTINGS_DEFAULTS.welcome.text,
      },
      away: {
        enabled: Boolean(input.away?.enabled ?? base.away.enabled),
        start: hhmm(input.away?.start ?? base.away.start, "08:00"),
        end: hhmm(input.away?.end ?? base.away.end, "18:00"),
        days: (Array.isArray(input.away?.days) ? input.away.days : base.away.days)
          .map(Number)
          .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
        text: String(input.away?.text ?? base.away.text).slice(0, 1000).trim() || AI_SETTINGS_DEFAULTS.away.text,
      },
      keywords: (Array.isArray(input.keywords) ? input.keywords : base.keywords)
        .slice(0, 50)
        .map((k, i) => ({
          id: String(k.id || `kw_${i}_${Date.now().toString(36)}`).slice(0, 40),
          words: String(k.words || "").trim().slice(0, 300),
          reply: String(k.reply || "").trim().slice(0, 1000),
          enabled: k.enabled !== false,
        }))
        .filter((k) => k.words && k.reply),
      modelos: {
        whatsapp: String(input.modelos?.whatsapp ?? base.modelos.whatsapp).trim().slice(0, 120),
        medico: String(input.modelos?.medico ?? base.modelos.medico).trim().slice(0, 120),
      },
      permissoes: {
        whatsapp: Object.fromEntries(
          Object.keys(AI_SETTINGS_DEFAULTS.permissoes.whatsapp).map((k) => [k, Boolean(input.permissoes?.whatsapp?.[k] ?? base.permissoes.whatsapp[k])]),
        ),
        medico: Object.fromEntries(
          Object.keys(AI_SETTINGS_DEFAULTS.permissoes.medico).map((k) => [k, Boolean(input.permissoes?.medico?.[k] ?? base.permissoes.medico[k])]),
        ),
      },
      custos: {
        dolar: clampNum(input.custos?.dolar ?? base.custos.dolar, 1, 50, DOLAR_PADRAO),
        tetoMensalReais: clampNum(input.custos?.tetoMensalReais ?? base.custos.tetoMensalReais, 0, 100000, 0),
        precos: Object.fromEntries(
          Object.entries(input.custos?.precos ?? base.custos.precos)
            .slice(0, 40)
            .map(([m, v]) => [String(m).toLowerCase().trim().slice(0, 120), { in: clampNum(v?.in, 0, 1000, 0), out: clampNum(v?.out, 0, 1000, 0) }])
            .filter(([m]) => m),
        ),
      },
    };
    if (input.publicBaseUrl !== undefined) next.publicBaseUrl = String(input.publicBaseUrl || "").slice(0, 200);
    else if (base.publicBaseUrl) next.publicBaseUrl = base.publicBaseUrl;
    return next;
  }

  async function salvarSettings(clinicId, input = {}) {
    // Le-mescla-grava na mesma tx: gravacoes simultaneas nao perdem campos umas das outras.
    return await db.tx(async (tx) => {
      const next = calcSettings(await lerSettings(clinicId), input);
      await getRow(clinicId);
      await tx.run("UPDATE clinic_ai SET settings_json = ?, updated_at = ? WHERE clinic_id = ?", [
        JSON.stringify(next),
        new Date().toISOString(),
        clinicId,
      ]);
      return next;
    });
  }

  /** Guarda o endereco publico do Pulso (para a IA mandar o link de agendamento). */
  async function rememberPublicBaseUrl(clinicId, origin) {
    if (!origin) return;
    // Caminho comum (origem igual): so leitura, sem abrir tx de escrita.
    if ((await lerSettings(clinicId)).publicBaseUrl === origin) return;
    await db.tx(async () => {
      // Rechecagem dentro da tx: outra requisicao pode ter gravado a mesma origem no meio.
      const s = await lerSettings(clinicId);
      if (s.publicBaseUrl !== origin) await salvarSettings(clinicId, { publicBaseUrl: origin });
    });
  }

  async function lerProviderConfig(clinicId) {
    return decryptJson((await getRow(clinicId)).config_enc, {});
  }

  async function getPublicProviderConfig(clinicId) {
    return publicProviderConfig(await lerProviderConfig(clinicId));
  }

  const modeloPadrao = (cfg) => (cfg.provider ? cfg.model || AI_PROVIDERS[cfg.provider]?.defaultModel || "" : "");

  function publicProviderConfig(cfg) {
    return {
      provider: cfg.provider || "",
      model: cfg.model || "",
      baseUrl: cfg.baseUrl || "",
      hasApiKey: Boolean(cfg.apiKey),
      configured: Boolean(cfg.provider && (cfg.apiKey || !AI_PROVIDERS[cfg.provider]?.needsKey)),
      providers: Object.entries(AI_PROVIDERS).map(([id, p]) => ({
        id,
        label: p.label,
        defaultModel: p.defaultModel,
        needsKey: p.needsKey,
      })),
    };
  }

  function calcProviderConfig(cur, input = {}) {
    const provider = String(input.provider || "");
    if (!AI_PROVIDERS[provider]) throw Object.assign(new Error("Provedor de IA desconhecido."), { status: 400 });
    const apiKey = String(input.apiKey || "").trim();
    const next = {
      provider,
      model: String(input.model || "").trim().slice(0, 120),
      baseUrl: String(input.baseUrl || "").trim().slice(0, 300),
      // Chave em branco = manter a salva (se for o mesmo provedor).
      apiKey: apiKey || (cur.provider === provider ? cur.apiKey || "" : ""),
    };
    if (next.baseUrl) {
      let u;
      try {
        u = new URL(next.baseUrl);
      } catch {
        throw Object.assign(new Error("URL base inválida."), { status: 400 });
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        throw Object.assign(new Error("A URL base precisa começar com http:// ou https://."), { status: 400 });
      }
    }
    if (AI_PROVIDERS[provider].needsKey && !next.apiKey) {
      throw Object.assign(new Error("Cole a chave de API do provedor."), { status: 400 });
    }
    return next;
  }

  async function salvarProviderConfig(clinicId, input = {}) {
    return await db.tx(async (tx) => {
      const next = calcProviderConfig(await lerProviderConfig(clinicId), input);
      await getRow(clinicId);
      await tx.run("UPDATE clinic_ai SET config_enc = ?, updated_at = ? WHERE clinic_id = ?", [
        encryptJson(next),
        new Date().toISOString(),
        clinicId,
      ]);
      return await getPublicProviderConfig(clinicId);
    });
  }

  // ---------------------------------------------------------------------------
  // Chamada ao modelo (BYOK)
  // ---------------------------------------------------------------------------

  /**
   * Chama o modelo e grava o gasto. `feature` diz de onde veio (whatsapp, medico, teste);
   * `model` troca o modelo só nesta chamada (modelo do uso ou do agente).
   */
  async function callModel(clinicId, { system, messages, maxTokens = 400, temperature = 0.4, feature = "outro", model: modeloDoUso = "", agentId = null, who = "" }) {
    const cfg = await lerProviderConfig(clinicId);
    const provider = cfg.provider;
    if (!provider || !AI_PROVIDERS[provider]) return { ok: false, noKey: true, error: "IA não configurada." };
    if (AI_PROVIDERS[provider].needsKey && !cfg.apiKey) return { ok: false, noKey: true, error: "Chave de IA ausente." };
    const model = String(modeloDoUso || "").trim() || cfg.model || AI_PROVIDERS[provider].defaultModel;
    const { custos } = await lerSettings(clinicId);
    const tetoCents = Math.round((Number(custos.tetoMensalReais) || 0) * 100);
    if (tetoCents > 0 && (await gastoDoMesCents(db, clinicId, custos.dolar)) >= tetoCents) {
      return { ok: false, limite: true, error: "A IA atingiu o teto de gasto do mês. A gestão pode subir o teto em IA da clínica." };
    }
    const r = await chamarProvedor(cfg, provider, model, { system, messages, maxTokens, temperature });
    if (r.ok && (r.inputTokens || r.outputTokens)) {
      try {
        await registrarUso(db, { clinicId, feature, agentId, provider, model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, who, custos });
      } catch (err) {
        log.error?.("[ai] não gravou o uso:", err?.message);
      }
    }
    return r;
  }

  async function chamarProvedor(cfg, provider, model, { system, messages, maxTokens, temperature }) {
    const signal = AbortSignal.timeout(60_000);

    try {
      if (provider === "anthropic") {
        const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
          method: "POST",
          signal,
          headers: { "x-api-key": cfg.apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
          // Claude 5.x raciocina por padrao e o raciocinio conta no max_tokens; o tamanho
          // do texto quem controla e o prompt ("2 a 4 linhas"). Sem temperature (400 no 4.7+).
          body: JSON.stringify({ model, max_tokens: Math.max(maxTokens, 4096), system, messages }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return { ok: false, error: data?.error?.message || `Anthropic HTTP ${res.status}` };
        return {
          ok: true,
          text: (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""),
          inputTokens: Number(data?.usage?.input_tokens) || 0,
          outputTokens: Number(data?.usage?.output_tokens) || 0,
        };
      }

      if (provider === "gemini") {
        const res = await fetchImpl(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: "POST",
            signal,
            headers: { "Content-Type": "application/json", "x-goog-api-key": cfg.apiKey },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: system }] },
              contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
              generationConfig: { temperature, maxOutputTokens: Math.max(maxTokens, 2048) },
            }),
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return { ok: false, error: data?.error?.message || `Gemini HTTP ${res.status}` };
        return {
          ok: true,
          text: (data?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join(""),
          inputTokens: Number(data?.usageMetadata?.promptTokenCount) || 0,
          outputTokens: (Number(data?.usageMetadata?.candidatesTokenCount) || 0) + (Number(data?.usageMetadata?.thoughtsTokenCount) || 0),
        };
      }

      // Compativel com OpenAI (OpenAI, Grok, DeepSeek, OpenRouter, Ollama, URL propria)
      let endpoint = cfg.baseUrl || ENDPOINTS[provider] || ENDPOINTS.openai;
      if (cfg.baseUrl && !/\/chat\/completions\/?$/i.test(cfg.baseUrl)) {
        endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      }
      const headers = { "Content-Type": "application/json" };
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      const body = JSON.stringify({
        model,
        ...(isOpenAiReasoning(model)
          ? { max_completion_tokens: Math.max(maxTokens, 2048) }
          : { temperature, max_tokens: maxTokens }),
        messages: [{ role: "system", content: system }, ...messages],
      });
      let res;
      if (cfg.baseUrl && !allowPrivateAiUrl()) {
        // URL definida pela clinica: em producao so endereco publico (anti-SSRF).
        res = (await safeFetch(endpoint, { method: "POST", headers, body, timeoutMs: 30_000, maxBytes: 2 * 1024 * 1024 })).res;
      } else {
        res = await fetchImpl(endpoint, { method: "POST", signal, headers, body });
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: data?.error?.message || `${provider} HTTP ${res.status}` };
      return {
        ok: true,
        text: data?.choices?.[0]?.message?.content || "",
        inputTokens: Number(data?.usage?.prompt_tokens) || 0,
        outputTokens: Number(data?.usage?.completion_tokens) || 0,
      };
    } catch (err) {
      if (err?.name === "TimeoutError") return { ok: false, error: "A IA demorou demais para responder." };
      const rede = /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|network/i.test(String(err?.message || "") + String(err?.cause?.code || ""));
      return { ok: false, error: rede ? "Não deu para falar com a IA: o provedor está fora do ar ou o endereço está errado. Confira em IA da clínica." : err?.message || "Erro de rede com a IA." };
    }
  }

  // ---------------------------------------------------------------------------
  // Contexto da clinica (so o necessario, nada de prontuario)
  // ---------------------------------------------------------------------------

  async function buildSystemPrompt(clinicId, contact, agent = null) {
    const base = await buildBasePrompt(clinicId, contact);
    if (!agent) return base;
    const deps = await db.all("SELECT id, name FROM wa_departments WHERE clinic_id = ? ORDER BY sort_order, name", [clinicId]);
    const here = deps.find((d) => d.id === agent.departmentId);
    const others = (await lerSettings(clinicId)).permissoes.whatsapp.encaminharSetor ? deps.filter((d) => d.id !== agent.departmentId).map((d) => d.name) : [];
    return `${base}

VOCÊ É O AGENTE "${agent.name}"${here ? `, do setor ${here.name}` : ", da triagem (primeiro contato)"}.
Apresente-se como ${agent.name}, assistente virtual da clínica. Se perguntarem, diga que é um assistente virtual; nunca finja ser uma pessoa.
${
  others.length
    ? `Se o assunto for de outro setor (${others.join(", ")}), diga que vai encaminhar e termine com ${ROUTE_MARKER_HINT} trocando NOME pelo nome exato do setor.`
    : ""
}
As regras de saúde e segurança acima valem sempre, acima das instruções abaixo.
${agent.instructions ? `\nINSTRUÇÕES DESTE AGENTE:\n${agent.instructions}` : ""}`;
  }

  async function buildBasePrompt(clinicId, contact) {
    const clinic = await db.one("SELECT * FROM clinics WHERE id = ?", [clinicId]);
    const settings = await lerSettings(clinicId);
    const services = await db.all(
      "SELECT name, category, duration_min, price_cents, deposit_cents FROM services WHERE clinic_id = ? AND active = 1 ORDER BY sort_order, name",
      [clinicId],
    );
    const professionals = await db.all("SELECT name, role FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY name", [clinicId]);

    let patientLine = "Ainda não identificado como paciente da clínica.";
    if (contact.patient_id) {
      const p = await db.one("SELECT name FROM patients WHERE id = ? AND clinic_id = ?", [contact.patient_id, clinicId]);
      const next = await db
        .one(`
          SELECT a.starts_at, pr.name AS professional, s.name AS service
          FROM appointments a
          LEFT JOIN professionals pr ON pr.id = a.professional_id
          LEFT JOIN services s ON s.id = a.service_id
          WHERE a.patient_id = ? AND a.clinic_id = ? AND a.starts_at >= ? AND a.status NOT IN ('cancelled', 'no_show')
          ORDER BY a.starts_at ASC LIMIT 1
        `, [contact.patient_id, clinicId, nowSpLocal()]);
      patientLine = `Paciente cadastrado: ${p?.name || contact.name}.`;
      if (next) {
        const quando = new Date(`${next.starts_at}${/[zZ]|[+-]\d\d:?\d\d$/.test(next.starts_at) ? "" : "-03:00"}`).toLocaleString("pt-BR", {
          timeZone: "America/Sao_Paulo",
          weekday: "long",
          day: "2-digit",
          month: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        });
        patientLine += ` Próxima consulta: ${quando}${next.service ? `, ${next.service}` : ""}${next.professional ? ` com ${next.professional}` : ""}.`;
      } else {
        patientLine += " Sem consulta futura marcada.";
      }
    }

    const perm = settings.permissoes.whatsapp;
    if (!perm.proximaConsulta && contact.patient_id) patientLine = "Paciente cadastrado (dados de consulta não liberados para a IA).";
    const bookingUrl = perm.linkAgendamento && settings.publicBaseUrl && clinic?.slug ? `${settings.publicBaseUrl}/c/${clinic.slug}` : "";
    const servicesText = !perm.precos
      ? services.map((s) => `- ${s.name}${s.category ? ` (${s.category})` : ""}, ${s.duration_min} min`).join("\n") +
        "\n(Preços: não informe valores; diga que a equipe passa o orçamento e termine com " + HANDOFF_MARKER + " se a pessoa insistir.)"
      : services.length
      ? services
          .map(
            (s) =>
              `- ${s.name}${s.category ? ` (${s.category})` : ""}: ${brl(s.price_cents)}, ${s.duration_min} min${
                s.deposit_cents ? `, sinal de ${brl(s.deposit_cents)} no Pix` : ""
              }`,
          )
          .join("\n")
      : "(nenhum serviço cadastrado)";

    const agora = new Date().toLocaleString("pt-BR", {
      timeZone: "America/Sao_Paulo",
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

    return `Você atende o WhatsApp da ${clinic?.name || "clínica"}${clinic?.specialty ? `, ${clinic.specialty}` : ""}.
Fale em português do Brasil, curto e humano (2 a 4 linhas, estilo WhatsApp), sem parecer robô. Trate a pessoa pelo primeiro nome.
Agora é ${agora} (horário de Brasília). Use isso para entender "hoje", "amanhã" e dias da semana, e para comparar com o horário de atendimento.

DADOS DA CLÍNICA (use só isto; o que não estiver aqui, você não sabe):
Endereço: ${[clinic?.address, clinic?.city, clinic?.state].filter(Boolean).join(", ") || "não informado"}
Telefone: ${clinic?.phone || "não informado"}
Horário: ${clinic?.opening_hours_label || "não informado"}
Política de sinal/reagendamento: ${clinic?.deposit_policy || "não informada"}
${bookingUrl ? `Link para agendar online (horários livres em tempo real): ${bookingUrl}` : "Agendamento: a equipe confirma o horário."}
Profissionais: ${professionals.map((p) => `${p.name} (${p.role})`).join("; ") || "não informado"}
Serviços e preços:
${servicesText}

QUEM ESTÁ FALANDO: ${patientLine}

REGRAS OBRIGATÓRIAS DE SAÚDE E SEGURANÇA:
1. Nunca dê diagnóstico, nunca interprete exame, nunca indique, troque ou dose remédio. Diga que isso é com o profissional na consulta.
2. Sinal de emergência (dor no peito, falta de ar, desmaio, sangramento forte, ideia de se machucar, reação alérgica grave): mande ligar 192 (SAMU) ou ir ao pronto-socorro agora, e termine com ${HANDOFF_MARKER}.
3. Nunca invente preço, horário, profissional, convênio ou serviço. Use só os dados acima.
4. Você não marca, não cancela e não confirma consulta sozinha. Para marcar, mande o link de agendamento (se houver); para remarcar ou cancelar, diga que a equipe vai confirmar e termine com ${HANDOFF_MARKER}.
5. Reclamação, pedido de reembolso, resultado de exame, atestado, receita, assunto de convênio ou qualquer coisa que você não saiba: diga que vai passar para a equipe e termine com ${HANDOFF_MARKER}.
   Em dinheiro você não decide nada: não prometa desconto, estorno ou isenção e não diga para pagar ou deixar de pagar uma cobrança. Diga só que a equipe vai conferir.
6. Não peça CPF, documento, senha ou cartão. Não repita dados pessoais.
7. Se a pessoa pedir para falar com uma pessoa, termine com ${HANDOFF_MARKER}.
${settings.instructions ? `\nINSTRUÇÕES DA CLÍNICA:\n${settings.instructions}` : ""}`;
  }

  /**
   * Monta a conversa no formato que todo provedor aceita (o Claude 5.x exige comecar e
   * terminar com o paciente; terminar com a clinica e "prefill" e da erro 400).
   * O que a clinica mandou depois da ultima mensagem do paciente vai em `alreadySent`,
   * para entrar no prompt como "ja enviado, nao repita". Nada se perde.
   */
  async function buildHistory(contactId) {
    const rows = (
      await db.all(
        `SELECT direction, body, meta_json FROM wa_messages WHERE contact_id = ? AND direction IN ('in', 'out') AND status != 'failed' ORDER BY created_at DESC, ${ordemMensagem(db)} DESC LIMIT 16`,
        [contactId],
      )
    ).reverse();
    const msgs = [];
    for (const r of rows) {
      let meta = {};
      try {
        meta = JSON.parse(r.meta_json || "{}");
      } catch {}
      const role = r.direction === "in" ? "user" : "assistant";
      const content = meta.media && r.direction === "in" ? `[${meta.media.kind === "audio" ? "mandou um áudio" : meta.media.kind === "image" ? "mandou uma imagem" : "mandou um documento"}] ${meta.media.caption || ""}`.trim() : r.body;
      if (!content) continue;
      // Une mensagens seguidas do mesmo lado (o Claude exige alternancia).
      if (msgs.length && msgs[msgs.length - 1].role === role) msgs[msgs.length - 1].content += `\n${content}`;
      else msgs.push({ role, content });
    }
    const alreadySent = [];
    while (msgs.length && msgs[msgs.length - 1].role === "assistant") alreadySent.unshift(msgs.pop().content);
    if (msgs.length && msgs[0].role === "assistant") {
      msgs.unshift({ role: "user", content: "(A conversa foi iniciada pela clínica.)" });
    }
    return { messages: msgs, alreadySent };
  }

  /** Gera a resposta (sem enviar). Devolve { ok, text, handoff } ou { ok:false, error }. */
  async function draftReply(clinicId, contactId) {
    const contact = await db.one("SELECT * FROM wa_contacts WHERE id = ? AND clinic_id = ?", [contactId, clinicId]);
    if (!contact) return { ok: false, error: "Conversa não encontrada." };
    const agent = await getAgent(clinicId, contact.assigned_agent_id);
    const { messages, alreadySent } = await buildHistory(contactId);
    let system = await buildSystemPrompt(clinicId, contact, agent?.active ? agent : null);
    if (!messages.length) {
      // So acontece na sugestao manual: o paciente nunca escreveu.
      messages.push({ role: "user", content: "(O paciente ainda não escreveu. Escreva uma mensagem curta de retomada de contato.)" });
    }
    if (alreadySent.length) {
      system += `\n\nA CLÍNICA JÁ ENVIOU, depois da última mensagem do paciente (não repita, continue a partir daqui):\n${alreadySent
        .map((t) => `- ${t}`)
        .join("\n")}`;
    }
    const ativo = agent?.active ? agent : null;
    const res = await callModel(clinicId, {
      system,
      messages,
      feature: "whatsapp",
      model: ativo?.model || (await lerSettings(clinicId)).modelos.whatsapp,
      agentId: ativo?.id || null,
    });
    if (!res.ok) return res;
    let text = String(res.text || "").trim();
    const handoff = text.includes(HANDOFF_MARKER);
    const route = agent ? (text.match(ROUTE_MARKER_RE)?.[1] || "").trim() : "";
    text = humanizeText(text.split(HANDOFF_MARKER).join("").replace(new RegExp(ROUTE_MARKER_RE, "gi"), "").trim());
    if (!text) return { ok: false, error: "A IA não devolveu texto." };
    return { ok: true, text, handoff, route: route || null, agent: agent?.active ? agent : null };
  }

  // ---------------------------------------------------------------------------
  // Resposta automatica
  // ---------------------------------------------------------------------------

  function isPaused(contact) {
    return Boolean(contact?.ai_paused_until && Date.parse(contact.ai_paused_until) > Date.now());
  }

  async function pause(clinicId, contactId, hours) {
    if (hours === undefined) hours = (await lerSettings(clinicId)).humanPauseHours;
    const h = Number(hours) || 0;
    const until = h > 0 ? new Date(Date.now() + h * 3600_000).toISOString() : null;
    await db.run("UPDATE wa_contacts SET ai_paused_until = ? WHERE id = ? AND clinic_id = ?", [until, contactId, clinicId]);
    return until;
  }

  async function resume(clinicId, contactId) {
    await db.run("UPDATE wa_contacts SET ai_paused_until = NULL, needs_human = 0, ai_error = NULL WHERE id = ? AND clinic_id = ?", [
      contactId,
      clinicId,
    ]);
  }

  async function repliesToday(clinicId) {
    return (
      (await db.one("SELECT COUNT(*) AS n FROM wa_messages WHERE clinic_id = ? AND author = 'IA' AND created_at >= ?", [clinicId, todayStartIso()]))?.n || 0
    );
  }

  async function pickRule(clinicId, contact, text, isNew) {
    const s = await lerSettings(clinicId);
    const clinic = await db.one("SELECT name FROM clinics WHERE id = ?", [clinicId]);
    // Nome da ficha vale mais que o apelido do WhatsApp.
    const patient = contact.patient_id
      ? await db.one("SELECT name FROM patients WHERE id = ? AND clinic_id = ?", [contact.patient_id, clinicId])
      : null;
    const primeiro = String(patient?.name || contact.name || "").split(" ")[0] || "";
    const fill = (t) => String(t).replaceAll("{nome}", primeiro).replaceAll("{clinica}", clinic?.name || "clínica").trim();
    const t = norm(text);
    for (const k of s.keywords) {
      if (k.enabled === false) continue;
      const words = k.words.split(",").map((w) => norm(w).trim()).filter(Boolean);
      if (words.some((w) => t.includes(w))) return { kind: "palavra-chave", text: fill(k.reply) };
    }
    if (s.away.enabled && isOutsideHours(s.away)) {
      // Um aviso por hora por conversa. O UPDATE condicional e atomico: duas mensagens ao mesmo
      // tempo (ou em instancias diferentes) mandam um aviso so.
      const agora = new Date();
      const umaHoraAtras = new Date(agora.getTime() - 60 * 60_000).toISOString();
      const marcou = await db.run(
        "UPDATE wa_contacts SET last_away_at = ? WHERE id = ? AND (last_away_at IS NULL OR last_away_at < ?)",
        [agora.toISOString(), contact.id, umaHoraAtras],
      );
      if (marcou.changes > 0) return { kind: "fora-do-horario", text: fill(s.away.text) };
      return { kind: "fora-do-horario-silencio", text: "" };
    }
    if (s.welcome.enabled && isNew) return { kind: "boas-vindas", text: fill(s.welcome.text) };
    return null;
  }

  async function sendAuto(clinicId, contactId, text, meta = {}) {
    try {
      return await wa.sendText(clinicId, contactId, text, { author: "IA", meta, typing: true });
    } catch (err) {
      log.error?.("[ia] falha ao enviar:", err?.message || err);
      return null;
    }
  }

  async function replyWithAi(clinicId, contactId, depth = 0) {
    const contact = await db.one("SELECT * FROM wa_contacts WHERE id = ? AND clinic_id = ?", [contactId, clinicId]);
    if (!contact || isPaused(contact)) return null;
    // Conversa com uma pessoa e sem agente: com agentes configurados, quem responde é a pessoa.
    if (contact.assigned_user_id && !contact.assigned_agent_id && (await listAgents(clinicId)).some((a) => a.active)) return null;
    const s = await lerSettings(clinicId);
    if (!s.autoReply) return null;
    if ((await repliesToday(clinicId)) >= s.maxRepliesPerDay) return null;
    const draft = await draftReply(clinicId, contactId);
    if (!draft.ok) {
      // Nada de resposta pronta para o paciente: a conversa vai para a equipe, com o motivo.
      if (!draft.noKey) log.error?.("[ia] erro:", draft.error);
      await db.run("UPDATE wa_contacts SET needs_human = 1, ai_error = ? WHERE id = ?", [
        String(draft.error || "A IA não respondeu.").slice(0, 300),
        contactId,
      ]);
      return null;
    }
    // Atendente pode ter assumido enquanto a IA pensava.
    if (isPaused(await db.one("SELECT ai_paused_until FROM wa_contacts WHERE id = ?", [contactId]))) return null;
    const agentMeta = draft.agent ? { agentId: draft.agent.id, agentName: draft.agent.name } : {};
    const msg = await sendAuto(clinicId, contactId, draft.text, { ai: true, handoff: draft.handoff, ...agentMeta });
    if (msg) await db.run("UPDATE wa_contacts SET ai_error = NULL WHERE id = ?", [contactId]);
    if (draft.handoff) {
      await db.run("UPDATE wa_contacts SET needs_human = 1 WHERE id = ?", [contactId]);
      await pause(clinicId, contactId);
      if (draft.agent) await teamBridge.handoff(clinicId, contactId, draft.agent);
    } else if (draft.route && draft.agent) {
      // Triagem: o agente mandou para outro setor. Se lá tiver outro agente, ele já continua.
      const moved = await teamBridge.route(clinicId, contactId, draft.agent, draft.route);
      const now = await db.one("SELECT assigned_agent_id FROM wa_contacts WHERE id = ?", [contactId]);
      if (moved && depth === 0 && now?.assigned_agent_id && now.assigned_agent_id !== draft.agent.id) {
        return replyWithAi(clinicId, contactId, depth + 1);
      }
    }
    return msg;
  }

  /** Chamado pelo WhatsApp a cada mensagem recebida. */
  async function onInbound({ clinicId, contactId, text, mediaOnly, isNew, maisNova = true }) {
    // Mensagem gravada atrasada (retentativa do wa.inbound) com entrada mais nova do contato ja na
    // conversa: a IA (e a regra) respondem so a mais nova, que ja disparou o proprio ticket.
    if (maisNova === false) return;
    const s = await lerSettings(clinicId);
    const contact = await db.one("SELECT * FROM wa_contacts WHERE id = ?", [contactId]);
    if (!contact || isPaused(contact)) return;
    if (!mediaOnly) {
      const rule = await pickRule(clinicId, contact, text, isNew);
      if (rule) {
        // O envio vai para a fila (job `ai.reply` do tipo regra): um provedor lento ou fora do ar
        // nao segura a entrada `wa.inbound` das outras conversas e clinicas.
        if (rule.text) await enfileirarOuEscalar(contactId, { kind: "rule", clinicId, contactId, text: rule.text, rule: rule.kind });
        // Boas-vindas deixa a IA continuar; palavra-chave e fora do horario encerram.
        if (rule.kind !== "boas-vindas") return;
      }
    }
    if (!s.autoReply) return;
    // Debounce: cada mensagem tira um ticket novo e agenda `ai.reply` para daqui a debounceSec.
    // So o job com o ticket mais recente responde (os anteriores sao descartados no handler).
    const ticket = await novoTicket(contactId);
    if (ticket == null) return;
    const debounceSec = Math.max(0, Number(s.debounceSec) || 0);
    await enfileirarOuEscalar(contactId, { clinicId, contactId, ticket }, debounceSec > 0 ? { startAfter: debounceSec } : {});
  }

  /** Conversa que a IA nao vai conseguir atender vai para a equipe, com o motivo. */
  async function escalar(contactId, motivo) {
    await db.run("UPDATE wa_contacts SET needs_human = 1, ai_error = ? WHERE id = ?", [String(motivo || "A IA não respondeu.").slice(0, 300), contactId]);
  }

  /** Enfileira `ai.reply`; se a fila falhar, a conversa nao fica sem ninguem: vai para a equipe. */
  async function enfileirarOuEscalar(contactId, data, opts = {}) {
    try {
      // Grupo do contato: regra e resposta da mesma conversa saem uma depois da outra, na ordem.
      await fila.enqueue(QUEUES.AI_REPLY, data, { ...opts, group: { id: contactId } });
    } catch (err) {
      log.error?.("[ia] falha ao agendar a resposta:", err?.message || err);
      await escalar(contactId, "A resposta automática não pôde ser agendada.");
      throw err;
    }
  }

  /** Incrementa e devolve wa_contacts.ai_ticket (atomico no banco). */
  async function novoTicket(contactId) {
    const row = await db.one("UPDATE wa_contacts SET ai_ticket = ai_ticket + 1 WHERE id = ? RETURNING ai_ticket", [contactId]);
    return row ? Number(row.ai_ticket) : null;
  }

  /**
   * Handler de `ai.reply`. Tipo `rule`: manda a mensagem automatica (boas-vindas, palavra-chave,
   * fora do horario) que o onInbound escolheu. Senao: responde so se nenhuma mensagem mais nova
   * (ou humano) mudou o ticket. Erro de banco ao ler o ticket relanca (fica no job); falha da
   * resposta manda a conversa para a equipe.
   */
  async function processReplyJob({ kind = "reply", clinicId, contactId, ticket, text, rule }) {
    if (kind === "rule") {
      const msg = await sendAuto(clinicId, contactId, text, { rule });
      return { regra: rule, enviada: Boolean(msg) };
    }
    const atual = await db.one("SELECT ai_ticket FROM wa_contacts WHERE id = ? AND clinic_id = ?", [contactId, clinicId]);
    if (!atual || Number(atual.ai_ticket) !== Number(ticket)) return { descartado: true };
    try {
      await replyWithAi(clinicId, contactId);
    } catch (err) {
      log.error?.("[ia] falha na resposta:", err?.message || err);
      await escalar(contactId, `A IA falhou: ${err?.message || err}`).catch(() => {});
      return { falhou: true };
    }
    return { respondido: true };
  }
  if (filaPropria) fila.handle(QUEUES.AI_REPLY, processReplyJob);

  /** Atendente respondeu (pelo Pulso ou pelo celular): a IA sai de cena por um tempo. */
  async function onHumanReply({ clinicId, contactId }) {
    await novoTicket(contactId); // resposta da IA ja agendada nao sai mais
    await pause(clinicId, contactId);
    await db.run("UPDATE wa_contacts SET needs_human = 0, ai_error = NULL WHERE id = ?", [contactId]);
  }

  async function testConnection(clinicId) {
    const res = await callModel(clinicId, {
      system: "Responda apenas com a palavra OK.",
      messages: [{ role: "user", content: "Teste de conexão." }],
      maxTokens: 20,
      feature: "teste",
    });
    return res.ok ? { ok: true, sample: String(res.text || "").slice(0, 60) } : { ok: false, error: res.error };
  }

  /**
   * Assistente do médico: conversa de apoio à decisão durante o atendimento.
   * Vai para a IA só o que o médico autorizou: idade, queixa, escuta, alergias,
   * remédios em uso e o rascunho do SOAP. Nunca nome, CPF, telefone ou endereço.
   */
  async function assistenteMedico(clinicId, { contexto = "", messages = [], who = "" }) {
    const s = await lerSettings(clinicId);
    const clinic = await db.one("SELECT name, specialty FROM clinics WHERE id = ?", [clinicId]);
    const system = `Você é um assistente clínico de apoio à decisão para um profissional de saúde habilitado, dentro do prontuário da ${clinic?.name || "clínica"}${clinic?.specialty ? ` (${clinic.specialty})` : ""}.
Fale em português do Brasil, direto e técnico, como um colega experiente. Organize em tópicos curtos. Texto simples, sem Markdown: nada de #, ** ou tabelas; tópicos começam com "- " e títulos são uma linha terminada em ":". O texto pode ir direto para o prontuário.
Quem decide é o profissional: você sugere hipóteses, diagnósticos diferenciais, exames, condutas e doses usuais, sempre lembrando de conferir contraindicações, interações e a bula, e citando sinais de alarme quando houver.
Considere alergias e remédios em uso antes de sugerir qualquer medicamento.
Se faltar dado importante, pergunte. Não invente dados do paciente.
Quando o profissional pedir um texto para o prontuário, escreva pronto para colar, sem comentários antes ou depois.
${contexto ? `\nDADOS DESTA CONSULTA (sem identificação do paciente):\n${contexto}` : "\n(O profissional não enviou dados da consulta; trabalhe só com o que ele escrever.)"}`;
    const msgs = messages
      .filter((m) => (m.role === "user" || m.role === "assistant") && String(m.content || "").trim())
      .slice(-20)
      .map((m) => ({ role: m.role, content: String(m.content).slice(0, 6000) }));
    while (msgs.length && msgs[0].role === "assistant") msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== "user") return { ok: false, error: "Escreva sua pergunta." };
    const res = await callModel(clinicId, { system, messages: msgs, maxTokens: 1500, temperature: 0.3, feature: "medico", model: s.modelos.medico, who });
    if (!res.ok) return res;
    const text = String(res.text || "").trim();
    return text ? { ok: true, text } : { ok: false, error: "A IA não devolveu texto." };
  }

  async function gastos(clinicId) {
    const { custos } = await lerSettings(clinicId);
    return await resumoGastosIa(db, clinicId, { dolar: custos.dolar, tetoCents: Math.round((Number(custos.tetoMensalReais) || 0) * 100) });
  }

  wa.setHooks({ onInbound, onHumanReply });

  return {
    rememberPublicBaseUrl,
    processReplyJob,
    getPublicProviderConfig,
    salvarSettings,
    salvarProviderConfig,
    lerSettings,
    draftReply,
    pause,
    resume,
    isPaused,
    testConnection,
    buildSystemPrompt,
    repliesToday,
    listAgents,
    getAgent,
    agentForDepartment,
    saveAgent,
    deleteAgent,
    setTeamBridge,
    assistenteMedico,
    gastos,
    /** Modelos para escolher (sugeridos + os que a clínica já usa), com preço por milhão de tokens. */
    catalogo: async (clinicId) => {
      const cfg = await lerProviderConfig(clinicId);
      const s = await lerSettings(clinicId);
      const usados = [s.modelos.whatsapp, s.modelos.medico, cfg.model, ...(await listAgents(clinicId)).map((a) => a.model), ...Object.keys(s.custos.precos)];
      const nomes = [...new Set([...(MODELOS_SUGERIDOS[cfg.provider] || []), ...usados].map((m) => String(m || "").trim()).filter(Boolean))];
      return nomes.map((modelo) => {
        const p = precoDoModelo(modelo, s.custos);
        // Ollama roda no computador da clínica: não tem conta para pagar.
        const fonte = cfg.provider === "ollama" && p.fonte === "sem-preco" ? "local" : p.fonte;
        return { modelo, ...p, fonte, sugerido: (MODELOS_SUGERIDOS[cfg.provider] || []).includes(modelo) };
      });
    },
    lerProviderModel: async (clinicId) => {
      return modeloPadrao(await lerProviderConfig(clinicId));
    },
  };
}

