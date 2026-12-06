/**
 * WhatsApp do Pulso: Conversas + Conexoes, uma conexao por clinica.
 *
 * Provedores:
 *  - baileys   QR Code (WhatsApp Web, NAO oficial: volume baixo, risco de bloqueio do numero)
 *  - meta      API oficial da Meta (Cloud API)
 *  - evolution / zapi / uazapi / waha   gateways que recebem pelo webhook do Pulso
 *
 * Portado do ZapFlow (mesmo autor), sem IA nem respostas automaticas: aqui so atendimento humano.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeId, normalizePhoneDigits } from "./db.mjs";
import { safeFetch } from "./net-guard.mjs";
import { decryptJson, encryptJson } from "./secrets.mjs";
import { isProduction } from "./security.mjs";
import { createStorage, isNotFound, storageKey } from "./storage/index.mjs";
import { forNoKeyUpdate, lockResource, lockResources } from "./data/locks.mjs";
import { apagarOuAgendar, guardarUpload } from "./storage/limpeza.mjs";
import { QUEUES, jobsDoDb } from "./jobs/boss.mjs";
import { evolutionDoAmbiente, isEvolutionError, nomeDaInstancia } from "./wa/evolution-client.mjs";
// M5-T6 + M7-T3 (integracao das trilhas): limite real de numeros de WhatsApp do plano.
import { assertLimit } from "./billing/limites.mjs";
import { MANAGED, QR_VALIDADE_MS, hashDoToken, motivoDaQueda, novoToken, provedoresPermitidos, tokenConfere } from "./wa/evolution-managed.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.resolve(__dirname, "..", "data", "whatsapp");

export const WA_PROVIDERS = {
  // M5-T2: Evolution da plataforma; a clinica so le o QR (nenhum campo).
  evolution_managed: { label: "WhatsApp por QR Code", official: false, banRisk: true, fields: [], managed: true },
  baileys: { label: "QR Code (WhatsApp Web)", official: false, banRisk: true, fields: [] },
  meta: {
    label: "API oficial da Meta",
    official: true,
    banRisk: false,
    fields: [
      { key: "phoneNumberId", label: "Phone Number ID", secret: false, required: true },
      { key: "token", label: "Token de acesso", secret: true, required: true },
      { key: "verifyToken", label: "Verify token do webhook", secret: false, required: false },
      { key: "appSecret", label: "App Secret (assinatura do webhook)", secret: true, required: false },
    ],
  },
  evolution: {
    label: "Evolution API",
    official: false,
    banRisk: true,
    fields: [
      { key: "url", label: "URL da Evolution", secret: false, required: true },
      { key: "instancia", label: "Instância", secret: false, required: true },
      { key: "apiKey", label: "API Key", secret: true, required: true },
    ],
  },
  zapi: {
    label: "Z-API",
    official: false,
    banRisk: true,
    fields: [
      { key: "instancia", label: "ID da instância", secret: false, required: true },
      { key: "token", label: "Token da instância", secret: true, required: true },
      { key: "clientToken", label: "Client-Token (opcional)", secret: true, required: false },
    ],
  },
  uazapi: {
    label: "UAZAPI",
    official: false,
    banRisk: true,
    fields: [
      { key: "url", label: "URL da UAZAPI", secret: false, required: true },
      { key: "token", label: "Token", secret: true, required: true },
    ],
  },
  waha: {
    label: "WAHA",
    official: false,
    banRisk: true,
    fields: [
      { key: "url", label: "URL do WAHA", secret: false, required: true },
      { key: "session", label: "Sessão (padrão: default)", secret: false, required: false },
      { key: "apiKey", label: "X-Api-Key (opcional)", secret: true, required: false },
    ],
  },
};

const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MEDIA_EXT = {
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};
export const MEDIA_FILE_RE = /^wa_[\w-]{1,80}\.(ogg|mp3|m4a|jpg|png|webp|pdf|bin)$/;
/** Tipo entregue pela rota de midia: pela extensao do nome (que o servidor gerou), nunca adivinhado. */
export const MEDIA_TYPE_BY_EXT = Object.fromEntries([...Object.entries(MEDIA_EXT).map(([mime, ext]) => [ext, mime]), ["bin", "application/octet-stream"]]);

// Fila anti-bloqueio do QR: uma mensagem por vez por conversa, com "digitando..." e intervalo.
const MEDIA_DOWNLOAD_TIMEOUT_MS = 45_000;
const SEND_GAP_MS = 1200;
const SEND_GAP_JITTER_MS = 800;
const TYPING_MS_PER_CHAR = 35;
const TYPING_MAX_MS = 4000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createSendQueue(gap = () => SEND_GAP_MS + Math.random() * SEND_GAP_JITTER_MS) {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => {}).then(() => sleep(gap()));
    return run;
  };
}

const digitsOnly = (v) => String(v || "").replace(/\D/g, "");

/**
 * Mesmo telefone? Considera o 9o digito do celular brasileiro, que o WhatsApp as vezes omite
 * (55 11 9XXXX-XXXX x 55 11 XXXX-XXXX).
 */
export function samePhone(a, b) {
  const x = normalizePhoneDigits(a);
  const y = normalizePhoneDigits(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.startsWith("55") && y.startsWith("55") && x.slice(2, 4) === y.slice(2, 4)) {
    return x.slice(-8) === y.slice(-8);
  }
  return false;
}

function allowPrivateGateways() {
  if (process.env.PULSO_ALLOW_PRIVATE_GATEWAYS === "1") return true;
  if (process.env.PULSO_ALLOW_PRIVATE_GATEWAYS === "0") return false;
  return !isProduction();
}

/** Gateway configurado pela clinica: em producao so endereco publico (evita SSRF entre clinicas). */
async function gatewayFetch(url, init) {
  if (allowPrivateGateways()) return fetch(url, { ...init, signal: AbortSignal.timeout(12000) });
  const { res } = await safeFetch(url, { ...init, timeoutMs: 12000, maxBytes: 1024 * 1024 });
  return res;
}

/**
 * `storage`: midia recebida do WhatsApp (M4-T4), na chave `clinics/<clinica>/whatsapp/wa_<id>.<ext>`.
 * `dataDir`: sessoes do Baileys (saem no M5) e leitura da midia gravada em disco antes do M4.
 */
/**
 * `evolution`: cliente da Evolution da plataforma (M5, provedor evolution_managed); padrao pelo
 * ambiente (PULSO_EVOLUTION_URL/PULSO_EVOLUTION_API_KEY), null = sem WhatsApp gerenciado.
 * `env`: de onde saem PULSO_SAAS e PULSO_WA_PROVIDERS (provedores que a clinica ve).
 */
/**
 * `limite`: o `assertLimit(db, accountId, key, opts)` do plano (M5-T6/M7-T3); os testes trocam.
 */
export function createWhatsAppService(db, { dataDir = process.env.PULSO_WHATSAPP_DIR || DEFAULT_DATA_DIR, log = console, storage = createStorage(), evolution = evolutionDoAmbiente(), env = process.env, intervaloEnvioMs = intervaloDeEnvio(env), limite = assertLimit } = {}) {
  // M5-T5: com PULSO_SAAS=1 o Baileys nao existe (a sessao vive na memoria de um processo e no
  // disco, o que nao escala nem sobrevive ao redeploy): sem Map de sessoes, sem retomar no boot,
  // sem importar a biblioteca. Todo caminho do Baileys passa por `baileysLigado`.
  const baileysLigado = env.PULSO_SAAS !== "1";
  /** @type {Map<string, any> | null} clinicId -> estado do Baileys (null no SaaS) */
  const sessions = baileysLigado ? new Map() : null;
  const baileysIndisponivel = () => Object.assign(new Error("Esta forma de conexão não está disponível."), { status: 400, code: "PROVIDER_UNAVAILABLE" });
  /** Provedores que a clinica ve e pode ativar (M5-T2). */
  const permitidos = () => provedoresPermitidos(Object.keys(WA_PROVIDERS), { env, temEvolution: Boolean(evolution) });
  const conferirPermitido = (provider) => {
    if (!permitidos().has(provider)) throw Object.assign(new Error("Esta forma de conexão não está disponível."), { status: 400, code: "PROVIDER_UNAVAILABLE" });
  };
  let baileysLib = null;
  // onEnviada (revisao do M5a, menor 7): a fila wa.send confirmou o envio de uma mensagem.
  const hooks = { onInbound: [], onHumanReply: [], onEnviada: [] };

  /**
   * Varios modulos ouvem (IA, multiatendimento): cada chamada acrescenta, nao substitui.
   * `prioridade`: o ouvinte roda e termina ANTES dos demais (a distribuicao da equipe escolhe
   * quem atende antes de a IA responder; antes isso valia pela ordem sincrona).
   */
  function setHooks(next = {}, { prioridade = false } = {}) {
    for (const [name, fn] of Object.entries(next)) {
      if (typeof fn === "function" && hooks[name]) hooks[name].push({ fn, prioridade });
    }
  }

  /**
   * Dispara os ouvintes sem nunca rejeitar (erro vira log). Os prioritarios rodam
   * primeiro, um por vez e na ordem de registro, cada um aguardado ate concluir; so
   * depois os demais comecam, todos juntos. onInbound: nao aguardar (a IA pode demorar);
   * onHumanReply: aguardar, e rapido e o envio depende dele estar gravado.
   */
  async function fireHook(name, payload) {
    const roda = async (fn) => {
      try {
        await fn(payload);
      } catch (err) {
        log.error?.(`[whatsapp] hook ${name}:`, err?.message || err);
      }
    };
    const todos = hooks[name] || [];
    for (const h of todos) if (h.prioridade) await roda(h.fn);
    await Promise.all(todos.filter((h) => !h.prioridade).map((h) => roda(h.fn)));
  }

  async function loadBaileys() {
    if (!baileysLib) {
      const mod = await import("@whiskeysockets/baileys");
      const pino = (await import("pino")).default;
      const QRCode = (await import("qrcode")).default;
      baileysLib = { mod, makeWASocket: mod.default, pino, QRCode };
    }
    return baileysLib;
  }

  const authDir = (clinicId) => path.join(dataDir, "sessions", clinicId.replace(/[^\w-]/g, ""));
  const mediaDir = (clinicId) => path.join(dataDir, "media", clinicId.replace(/[^\w-]/g, ""));

  // -------------------------------------------------------------------------
  // Configuracao da conexao
  // -------------------------------------------------------------------------

  async function getConnection(clinicId) {
    let row = await db.one("SELECT * FROM wa_connections WHERE clinic_id = ?", [clinicId]);
    if (!row) {
      // Provedor inicial: o QR do Baileys onde ele existe; no SaaS (M5), o WhatsApp gerenciado.
      const ok = permitidos();
      const inicial = ok.has("baileys") ? "baileys" : ok.has(MANAGED) ? MANAGED : [...ok][0] || "baileys";
      await db.run(
        "INSERT INTO wa_connections (clinic_id, provider, config_enc, webhook_token, updated_at) VALUES (?, ?, '', ?, ?) ON CONFLICT DO NOTHING",
        [clinicId, inicial, "pwh_" + crypto.randomBytes(20).toString("hex"), new Date().toISOString()],
      );
      row = await db.one("SELECT * FROM wa_connections WHERE clinic_id = ?", [clinicId]);
    }
    return row;
  }

  async function getProviderConfig(clinicId, provider) {
    const all = decryptJson((await getConnection(clinicId)).config_enc, {}, { clinicId });
    return all[provider] || {};
  }

  /** Configuracao para a tela: segredos nunca saem, so "configurado: sim/nao". */
  async function getPublicConfig(clinicId) {
    const conn = await getConnection(clinicId);
    const all = decryptJson(conn.config_enc, {}, { clinicId });
    const providers = {};
    const ok = permitidos();
    for (const [id, def] of Object.entries(WA_PROVIDERS)) {
      if (!ok.has(id)) continue;
      const cfg = all[id] || {};
      providers[id] = {
        id,
        label: def.label,
        official: def.official,
        banRisk: def.banRisk,
        fields: def.fields.map((f) => ({
          key: f.key,
          label: f.label,
          secret: f.secret,
          required: f.required,
          value: f.secret ? "" : String(cfg[f.key] || ""),
          configured: Boolean(cfg[f.key]),
        })),
      };
    }
    return { activeProvider: conn.provider, providers, managedAvailable: ok.has(MANAGED) };
  }

  /**
   * `accountId`: conta da clinica (SaaS). Salvar credenciais faz a conexao contar como numero do
   * plano (`whatsapp_numbers`, M5-T6): o limite e conferido na mesma tx da gravacao.
   */
  async function saveConfig(clinicId, provider, input = {}, { accountId = null } = {}) {
    const def = WA_PROVIDERS[provider];
    if (!def) throw Object.assign(new Error("Provedor de WhatsApp desconhecido."), { status: 400 });
    // Revisao da M5b (M-5): o gerenciado nao tem campos e so entra pelo Conectar (concessao, token
    // e instancia na Evolution); gravar por aqui ativaria o provedor sem nada disso.
    if (def.managed) throw Object.assign(new Error("Para o WhatsApp por QR Code, use Conectar."), { status: 400, code: "USE_CONNECT" });
    conferirPermitido(provider);
    const antes = (await getConnection(clinicId)).provider;
    // Le-mescla-grava: dentro de tx para duas gravacoes simultaneas nao perderem campos.
    await db.tx(async (tx) => {
    // Trava consultiva do limite (dentro do assertLimit) antes da trava da linha.
    await limite(tx, accountId, "whatsapp_numbers", { clinicId });
    const conn = await tx.one(`SELECT * FROM wa_connections WHERE clinic_id = ?${forNoKeyUpdate(tx)}`, [clinicId]);
    const all = decryptJson(conn.config_enc, {}, { clinicId });
    const current = all[provider] || {};
    const next = { ...current };
    for (const f of def.fields) {
      const raw = input[f.key];
      if (raw === undefined) continue;
      const value = String(raw).trim().slice(0, 600);
      // Segredo em branco = manter o que ja estava salvo.
      if (f.secret && !value) continue;
      next[f.key] = value;
    }
    for (const f of def.fields) {
      if (f.key === "url" && next.url) {
        let u;
        try {
          u = new URL(next.url);
        } catch {
          throw Object.assign(new Error("URL inválida."), { status: 400 });
        }
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          throw Object.assign(new Error("A URL precisa começar com http:// ou https://."), { status: 400 });
        }
      }
    }
    const missing = def.fields.filter((f) => f.required && !next[f.key]).map((f) => f.label);
    if (missing.length) {
      throw Object.assign(new Error(`Preencha: ${missing.join(", ")}.`), { status: 400 });
    }
    all[provider] = next;
    await tx.run("UPDATE wa_connections SET provider = ?, config_enc = ?, updated_at = ? WHERE clinic_id = ?", [
      provider,
      encryptJson(all, { clinicId }),
      new Date().toISOString(),
      clinicId,
    ]);
    });
    if (antes === MANAGED && provider !== MANAGED) await sairDoGerenciado(clinicId);
    return await getPublicConfig(clinicId);
  }

  async function setActiveProvider(clinicId, provider) {
    if (!WA_PROVIDERS[provider]) throw Object.assign(new Error("Provedor desconhecido."), { status: 400 });
    conferirPermitido(provider);
    const antes = (await getConnection(clinicId)).provider;
    await db.run("UPDATE wa_connections SET provider = ?, updated_at = ? WHERE clinic_id = ?", [
      provider,
      new Date().toISOString(),
      clinicId,
    ]);
    if (antes === MANAGED && provider !== MANAGED) await sairDoGerenciado(clinicId);
  }

  async function rotateWebhookToken(clinicId) {
    await getConnection(clinicId);
    const token = "pwh_" + crypto.randomBytes(20).toString("hex");
    await db.run("UPDATE wa_connections SET webhook_token = ?, updated_at = ? WHERE clinic_id = ?", [
      token,
      new Date().toISOString(),
      clinicId,
    ]);
    return token;
  }

  // -------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------

  function baileysState(clinicId) {
    if (!sessions) {
      // SaaS (M5-T5): conexao antiga marcada como baileys so mostra o caminho novo.
      return { status: "disconnected", qrDataUrl: null, connectedUser: null, lastError: "Esta forma de conexão não está disponível. Use o WhatsApp por QR Code.", hasSavedSession: false };
    }
    const s = sessions.get(clinicId);
    return {
      status: s?.status || "disconnected",
      qrDataUrl: s?.qrDataUrl || null,
      connectedUser: s?.connectedUser || null,
      lastError: s?.lastError || null,
      hasSavedSession: fs.existsSync(path.join(authDir(clinicId), "creds.json")),
    };
  }

  async function getStatus(clinicId) {
    const conn = await getConnection(clinicId);
    const provider = conn.provider;
    const def = WA_PROVIDERS[provider] || WA_PROVIDERS.baileys;
    if (provider === "baileys") {
      return { provider, label: def.label, official: false, banRisk: true, ...baileysState(clinicId) };
    }
    if (provider === MANAGED) return statusGerenciado(conn);
    const cfg = await getProviderConfig(clinicId, provider);
    const configured = def.fields.filter((f) => f.required).every((f) => Boolean(cfg[f.key]));
    return {
      provider,
      label: def.label,
      official: def.official,
      banRisk: def.banRisk,
      status: configured ? "connected" : "disconnected",
      qrDataUrl: null,
      connectedUser: configured ? { id: cfg.phoneNumberId || cfg.instancia || cfg.session || "", name: def.label } : null,
      lastError: configured ? null : "Preencha as credenciais e salve.",
      hasSavedSession: false,
    };
  }

  // -------------------------------------------------------------------------
  // WhatsApp gerenciado: Evolution da plataforma (M5-T2/T3)
  // -------------------------------------------------------------------------

  const agoraIso = () => new Date().toISOString();
  // Relogio do banco em ms: o mesmo para a API (que reserva a vez) e para o worker (que envia).
  const AGORA_MS = "(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint";
  const lerJson = (v) => {
    try {
      return v ? JSON.parse(v) : null;
    } catch {
      return null;
    }
  };

  /** Status para a tela a partir de wa_connections.managed_* (o webhook e o /qr mantem). */
  function statusGerenciado(conn) {
    const def = WA_PROVIDERS[MANAGED];
    const st = conn.managed_state || null;
    const qrFresco = conn.managed_qr && conn.managed_qr_at && Date.now() - Date.parse(conn.managed_qr_at) < QR_VALIDADE_MS ? conn.managed_qr : null;
    const status = st === "open" ? "connected" : qrFresco ? "qr" : st === "connecting" ? "connecting" : "disconnected";
    return {
      provider: MANAGED,
      label: def.label,
      official: false,
      banRisk: true,
      status,
      qrDataUrl: status === "qr" ? qrFresco : null,
      connectedUser: st === "open" ? lerJson(conn.managed_user) || { id: "", name: "WhatsApp conectado" } : null,
      lastError: st === "open" ? null : conn.managed_error || (evolution ? null : "WhatsApp gerenciado não configurado na plataforma."),
      hasSavedSession: st === "open",
      updatedAt: conn.managed_state_at || null,
    };
  }

  const semEvolution = () => Object.assign(new Error("O WhatsApp por QR Code não está disponível agora. Fale com o suporte."), { status: 503, code: "WA_MANAGED_UNAVAILABLE" });
  const falhaEvolution = (err) => {
    log.error?.(`[whatsapp] evolution: ${err?.message || err}`);
    return Object.assign(new Error("Não foi possível falar com o WhatsApp agora. Tente de novo em instantes."), { status: 502, code: "WA_MANAGED_ERROR" });
  };

  async function gravarQr(clinicId, qrBase64) {
    if (!qrBase64) return;
    await db.run(
      "UPDATE wa_connections SET managed_qr = ?, managed_qr_at = ?, managed_state = 'connecting', managed_state_at = ? WHERE clinic_id = ? AND COALESCE(managed_state, '') <> 'open'",
      [qrBase64, agoraIso(), agoraIso(), clinicId],
    );
  }

  async function gravarEstado(clinicId, state, { user = null, erro = null } = {}) {
    const t = agoraIso();
    if (state === "open") {
      await db.run(
        "UPDATE wa_connections SET managed_state = 'open', managed_state_at = ?, managed_qr = NULL, managed_qr_at = NULL, managed_error = NULL, managed_user = COALESCE(?, managed_user) WHERE clinic_id = ?",
        [t, user ? JSON.stringify(user) : null, clinicId],
      );
    } else if (state === "close") {
      await db.run("UPDATE wa_connections SET managed_state = 'close', managed_state_at = ?, managed_qr = NULL, managed_qr_at = NULL, managed_user = NULL, managed_error = ? WHERE clinic_id = ?", [t, erro, clinicId]);
    } else {
      await db.run("UPDATE wa_connections SET managed_state = 'connecting', managed_state_at = ?, managed_error = NULL WHERE clinic_id = ?", [t, clinicId]);
    }
  }

  /**
   * Conectar (M5-T2): token novo (o banco guarda so o hash), instancia `pulso_<clinica>` com o
   * webhook do Pulso (ou so o webhook novo, se a instancia ja existe) e o primeiro QR.
   * `webhookBase`: origem que a Evolution alcanca (PULSO_EVOLUTION_WEBHOOK_BASE, PULSO_PUBLIC_URL...).
   */
  /** Concessao do connect (I-4): cobre create + webhook + connect na Evolution (15 s cada). */
  const CONNECT_CONCESSAO_MS = 90_000;
  /** Quanto tempo o token anterior ainda vale depois de um connect novo (I-4). */
  const TOKEN_ANTERIOR_MS = 5 * 60_000;

  async function connectManaged(clinicId, { webhookBase, accountId = null }) {
    if (!evolution) throw semEvolution();
    conferirPermitido(MANAGED);
    await getConnection(clinicId);
    const token = novoToken();
    const nome = nomeDaInstancia(clinicId);
    // M5-T6: limite de numeros do plano e a gravacao que faz a conexao contar, na mesma tx (D20:
    // duas clinicas da conta conectando juntas no ultimo lugar nao passam as duas). A conexao
    // conta quando `config_enc` tem algo (regra da M7-T3): o gerenciado grava `{ instancia }`.
    // Hash antes de falar com a Evolution: o primeiro evento da instancia ja confere.
    // Revisao do M5a (I-4): um connect por clinica por vez (concessao em managed_connect_until; o
    // segundo recebe 409), senao o hash gravado e o webhook da Evolution podiam ficar de connects
    // diferentes. O hash anterior vale mais 5 min (eventos ja na fila da Evolution).
    // Revisao do M5a (menor 5): o provider so vira o gerenciado depois que a Evolution respondeu;
    // se ela falha, a clinica fica no que tinha e a marca que este connect pos em config_enc sai
    // (marca de clinica que ainda nao esta no gerenciado nao ocupa numero sem conexao).
    // Revisao da M5b (I-1): o token anterior fica valido SEM prazo (prev_until NULL) ate a
    // Evolution aceitar o novo; so entao ganha os 5 min. Se o setWebhook falha ou o processo cai
    // entre a tx e a chamada, os eventos que a Evolution manda com o token de antes continuam
    // entrando. Se um connect anterior nao confirmou, o anterior continua sendo o dele (e o que a
    // Evolution tem): nao e trocado pelo hash que nunca chegou la.
    let jaNoGerenciado = false;
    await db.tx(async (tx) => {
      await limite(tx, accountId, "whatsapp_numbers", { clinicId });
      const conn = await tx.one(
        `UPDATE wa_connections SET managed_connect_until = ${AGORA_MS} + ? WHERE clinic_id = ? AND (managed_connect_until IS NULL OR managed_connect_until < ${AGORA_MS})
         RETURNING provider, config_enc, managed_token_hash, managed_token_hash_prev, managed_token_prev_until`,
        [CONNECT_CONCESSAO_MS, clinicId],
      );
      if (!conn) throw Object.assign(new Error("Já tem uma conexão em andamento. Aguarde o QR aparecer."), { status: 409, code: "WA_CONNECT_IN_PROGRESS" });
      jaNoGerenciado = conn.provider === MANAGED;
      const all = decryptJson(conn.config_enc, {}, { clinicId });
      all[MANAGED] = { instancia: nome };
      const anteriorPendente = Boolean(conn.managed_token_hash_prev) && conn.managed_token_prev_until == null;
      const anterior = anteriorPendente ? conn.managed_token_hash_prev : conn.managed_token_hash || null;
      await tx.run(
        `UPDATE wa_connections SET config_enc = ?, managed_token_hash = ?, managed_token_hash_prev = ?, managed_token_prev_until = NULL,
           managed_state = 'connecting', managed_state_at = ?, managed_qr = NULL, managed_qr_at = NULL, managed_error = NULL, updated_at = ? WHERE clinic_id = ?`,
        [encryptJson(all, { clinicId }), hashDoToken(token), anterior, agoraIso(), agoraIso(), clinicId],
      );
    });
    try {
      const out = await falarComEvolutionNoConnect(clinicId, nome, token, webhookBase);
      // A Evolution aceitou o token novo: o anterior vale so mais 5 min (eventos ja na fila dela).
      await db.run(
        `UPDATE wa_connections SET provider = ?, managed_token_prev_until = CASE WHEN managed_token_hash_prev IS NULL THEN NULL ELSE ${AGORA_MS} + ? END, updated_at = ? WHERE clinic_id = ?`,
        [MANAGED, TOKEN_ANTERIOR_MS, agoraIso(), clinicId],
      );
      return out;
    } catch (err) {
      if (!jaNoGerenciado) await tirarMarcaDoGerenciado(clinicId).catch((e) => log.error?.(`[whatsapp] marca do gerenciado: ${e?.message || e}`));
      throw err;
    } finally {
      await db.run("UPDATE wa_connections SET managed_connect_until = NULL WHERE clinic_id = ?", [clinicId]).catch((e) => log.error?.(`[whatsapp] concessao do connect: ${e?.message || e}`));
    }
  }

  /**
   * Regrava o webhook de uma instancia gerenciada (M11a, `scripts/evolution-webhooks.mjs`): depois
   * de trocar a origem publica (PULSO_PUBLIC_URL ou PULSO_EVOLUTION_WEBHOOK_BASE), a Evolution
   * continua chamando a URL velha. Mesma rotacao de token do connect: concessao da clinica (um
   * connect ou regravacao por vez), hash novo gravado antes, o anterior valido sem prazo ate a
   * Evolution aceitar o novo e entao mais 5 min. Nao mexe na sessao (estado, QR, provider).
   * Devolve `{ ok: true }`, `{ pulado: 'fora_do_gerenciado'|'ocupado' }` ou lanca (Evolution fora).
   * @param {string} clinicId
   * @param {{ webhookBase: string }} opts
   */
  async function regravarWebhookManaged(clinicId, { webhookBase }) {
    if (!evolution) throw semEvolution();
    if (!String(webhookBase || "").trim()) throw new Error("webhookBase obrigatorio");
    const token = novoToken();
    const r = await db.tx(async (tx) => {
      const conn = await tx.one(
        `UPDATE wa_connections SET managed_connect_until = ${AGORA_MS} + ? WHERE clinic_id = ? AND (managed_connect_until IS NULL OR managed_connect_until < ${AGORA_MS})
         RETURNING provider, managed_token_hash, managed_token_hash_prev, managed_token_prev_until`,
        [CONNECT_CONCESSAO_MS, clinicId],
      );
      if (!conn) return { pulado: "ocupado" };
      if (conn.provider !== MANAGED || !conn.managed_token_hash) return { pulado: "fora_do_gerenciado" };
      const anteriorPendente = Boolean(conn.managed_token_hash_prev) && conn.managed_token_prev_until == null;
      const anterior = anteriorPendente ? conn.managed_token_hash_prev : conn.managed_token_hash;
      await tx.run(
        "UPDATE wa_connections SET managed_token_hash = ?, managed_token_hash_prev = ?, managed_token_prev_until = NULL, updated_at = ? WHERE clinic_id = ?",
        [hashDoToken(token), anterior, agoraIso(), clinicId],
      );
      return { ok: true };
    });
    try {
      if (!r.ok) return r;
      const url = `${String(webhookBase).replace(/\/+$/, "")}/api/public/whatsapp/${encodeURIComponent(clinicId)}/webhook?token=${token}`;
      try {
        await evolution.setWebhook(nomeDaInstancia(clinicId), url);
      } catch (err) {
        // O anterior segue valendo sem prazo (e o que a Evolution tem); a proxima regravacao o mantem.
        throw falhaEvolution(err);
      }
      await db.run(
        `UPDATE wa_connections SET managed_token_prev_until = CASE WHEN managed_token_hash_prev IS NULL THEN NULL ELSE ${AGORA_MS} + ? END, updated_at = ? WHERE clinic_id = ?`,
        [TOKEN_ANTERIOR_MS, agoraIso(), clinicId],
      );
      return r;
    } finally {
      if (r.pulado !== "ocupado") {
        await db.run("UPDATE wa_connections SET managed_connect_until = NULL WHERE clinic_id = ?", [clinicId]).catch((e) => log.error?.(`[whatsapp] concessao da regravacao: ${e?.message || e}`));
      }
    }
  }

  /**
   * Connect interrompido (revisao da M5b, I-1): o processo caiu entre a tx e a Evolution, entao a
   * concessao venceu sem ser limpa. Clinica que nao estava no gerenciado perde a marca em
   * config_enc (nao ocupa numero do plano sem conexao) e fica "desconectada"; o token anterior
   * continua valido (sem prazo). Roda na limpeza de hora em hora. Devolve quantas limpou.
   */
  async function limparConnectsInterrompidos() {
    const presas = await db.all(`SELECT clinic_id FROM wa_connections WHERE managed_connect_until < ${AGORA_MS}`, []);
    let n = 0;
    for (const { clinic_id: clinicId } of presas) {
      const limpou = await db.tx(async (tx) => {
        const conn = await tx.one(`SELECT provider, config_enc FROM wa_connections WHERE clinic_id = ? AND managed_connect_until < ${AGORA_MS}${forNoKeyUpdate(tx)}`, [clinicId]);
        if (!conn) return false;
        const sets = ["managed_connect_until = NULL"];
        const params = [];
        if (conn.provider !== MANAGED) {
          const all = decryptJson(conn.config_enc, {}, { clinicId });
          delete all[MANAGED];
          sets.push("config_enc = ?", "managed_state = 'close'", "managed_error = ?");
          params.push(Object.keys(all).length ? encryptJson(all, { clinicId }) : "", "A conexão anterior não terminou. Clique em Conectar.");
        }
        await tx.run(`UPDATE wa_connections SET ${sets.join(", ")} WHERE clinic_id = ?`, [...params, clinicId]);
        return true;
      });
      if (limpou) n += 1;
    }
    return n;
  }

  /** Parte de rede do connect (fora de tx): cria a instancia ou troca o webhook, e o primeiro QR. */
  async function falarComEvolutionNoConnect(clinicId, nome, token, webhookBase) {
    const url = `${String(webhookBase || "").replace(/\/+$/, "")}/api/public/whatsapp/${encodeURIComponent(clinicId)}/webhook?token=${token}`;
    try {
      let qr = null;
      try {
        qr = (await evolution.createInstance(nome, url)).qrBase64;
      } catch (err) {
        if (!isEvolutionError(err, "EVOLUTION_CONFLICT")) throw err;
        // Instancia ja existe (reconectar): troca o webhook (token novo) e pede o QR.
        await evolution.setWebhook(nome, url);
        const r = await evolution.connect(nome);
        if (r.state === "open") await gravarEstado(clinicId, "open");
        qr = r.qrBase64;
      }
      await gravarQr(clinicId, qr);
    } catch (err) {
      await db.run("UPDATE wa_connections SET managed_state = 'close', managed_error = ? WHERE clinic_id = ?", ["Não foi possível falar com o WhatsApp agora.", clinicId]);
      throw falhaEvolution(err);
    }
    return statusGerenciado(await getConnection(clinicId));
  }

  /**
   * QR e status para o polling da tela (GET /qr, a cada 3 s). Le do banco (o webhook mantem);
   * se nao ha QR fresco e nao esta aberta, pergunta a Evolution (fora de tx) e grava.
   */
  async function qrManaged(clinicId) {
    let conn = await getConnection(clinicId);
    if (conn.provider !== MANAGED) return await getStatus(clinicId);
    const fresco = conn.managed_qr_at && Date.now() - Date.parse(conn.managed_qr_at) < QR_VALIDADE_MS / 2;
    if (evolution && conn.managed_token_hash && conn.managed_state !== "open" && conn.managed_state !== "close" && !fresco) {
      const nome = nomeDaInstancia(clinicId);
      try {
        const st = await evolution.state(nome);
        if (st === "open") await gravarEstado(clinicId, "open");
        else {
          const r = await evolution.connect(nome);
          if (r.state === "open") await gravarEstado(clinicId, "open");
          else await gravarQr(clinicId, r.qrBase64);
        }
      } catch (err) {
        if (isEvolutionError(err, "EVOLUTION_NOT_FOUND")) await gravarEstado(clinicId, "close", { erro: "A conexão não existe mais. Clique em Conectar." });
        else log.error?.(`[whatsapp] evolution qr: ${err?.message || err}`);
      }
      conn = await getConnection(clinicId);
    }
    return statusGerenciado(conn);
  }

  /**
   * Tira a marca do gerenciado de config_enc (o numero deixa de contar no plano, M5-T6); sem outro
   * provedor configurado, config_enc volta a ''. `token`: apaga tambem os hashes do webhook.
   */
  async function tirarMarcaDoGerenciado(clinicId, { token = false } = {}) {
    await db.tx(async (tx) => {
      const conn = await tx.one(`SELECT config_enc FROM wa_connections WHERE clinic_id = ?${forNoKeyUpdate(tx)}`, [clinicId]);
      const all = decryptJson(conn?.config_enc, {}, { clinicId });
      delete all[MANAGED];
      await tx.run(
        `UPDATE wa_connections SET config_enc = ?, updated_at = ?${token ? ", managed_token_hash = NULL, managed_token_hash_prev = NULL, managed_token_prev_until = NULL" : ""} WHERE clinic_id = ?`,
        [Object.keys(all).length ? encryptJson(all, { clinicId }) : "", agoraIso(), clinicId],
      );
    });
  }

  /**
   * Saiu do gerenciado para outro provedor (revisao do M5a, menor 5): logout e remove a instancia
   * na Evolution, fora de tx e por melhor esforco (falha vira log; a clinica ja esta no outro).
   */
  async function sairDoGerenciado(clinicId) {
    try {
      await disconnectManaged(clinicId, { wipe: true });
    } catch (err) {
      log.error?.(`[whatsapp] sair do gerenciado (${clinicId}): ${err?.message || err}`);
    }
  }

  /** Desconectar: logout na Evolution (`wipe`: apaga a instancia e o token). */
  async function disconnectManaged(clinicId, { wipe = false } = {}) {
    if (evolution) {
      const nome = nomeDaInstancia(clinicId);
      try {
        await evolution.logout(nome);
      } catch (err) {
        // Instancia que nao existe ou ja desconectada: nada a desfazer.
        if (!isEvolutionError(err, "EVOLUTION_NOT_FOUND") && !isEvolutionError(err, "EVOLUTION_HTTP")) throw falhaEvolution(err);
      }
      if (wipe) await evolution.remove(nome).catch((err) => log.error?.(`[whatsapp] evolution remove: ${err?.message || err}`));
    }
    await gravarEstado(clinicId, "close");
    if (wipe) {
      // Apagar a instancia libera o numero do plano (M5-T6): sai a marca do gerenciado em
      // config_enc; sem outro provedor configurado, config_enc volta a ''.
      await tirarMarcaDoGerenciado(clinicId, { token: true });
    }
    return statusGerenciado(await getConnection(clinicId));
  }

  /** CONNECTION_UPDATE / QRCODE_UPDATED (pelo job wa.inbound, na ordem de chegada). */
  async function aplicarEventoEvolution(clinicId, ev) {
    if (ev?.tipo === "qr") return await gravarQr(clinicId, ev.base64);
    if (ev?.tipo === "conexao") return await gravarEstado(clinicId, ev.state, { user: ev.user, erro: ev.state === "close" ? motivoDaQueda(ev.statusReason) : null });
    return undefined;
  }

  /**
   * Midia em base64 do MESSAGES_UPSERT (webhook com base64) -> storage, antes de enfileirar (o
   * payload do job fica pequeno). Devolve a mensagem sem o base64, com meta.media, como a do
   * Baileys. Storage fora: a mensagem entra sem midia, com o aviso (nao se perde).
   */
  async function prepararMidiaEvolution(clinicId, m) {
    const { midia, ts, ...resto } = m;
    const sentAt = instanteDoProvedor(ts);
    const msg = { ...resto, ...(sentAt ? { sentAt } : {}) };
    if (!midia) return msg;
    const legenda = midia.caption || "";
    const rotulo = midia.kind === "audio" ? "🎤 Áudio" : midia.kind === "image" ? legenda || "📷 Imagem" : legenda || `📄 ${midia.fileName || "Documento"}`;
    if (!midia.base64) return { ...msg, text: `📎 ${midia.kind === "audio" ? "Áudio" : midia.kind === "image" ? "Imagem" : "Documento"} recebido (veja no celular)` };
    // Reentrega do mesmo evento (revisao do M5a, menor 8): a mensagem ja esta gravada, nao sobe de
    // novo (o handleInbound descarta pela mesma checagem).
    if (await isDuplicate(clinicId, m.waId)) return { ...msg, text: rotulo };
    const buf = Buffer.from(midia.base64, "base64");
    if (!buf.length || buf.length > MAX_MEDIA_BYTES) return { ...msg, text: `📎 ${midia.fileName || "Arquivo"}: grande demais, veja no celular` };
    const ext = MEDIA_EXT[midia.mimetype] || "bin";
    const idArquivo = String(m.waId || crypto.randomBytes(8).toString("hex")).replace(/[^\w-]/g, "").slice(0, 80) || crypto.randomBytes(8).toString("hex");
    const file = `wa_${idArquivo}.${ext}`;
    const key = storageKey(clinicId, "whatsapp", file);
    try {
      await storage.put(key, buf, { contentType: MEDIA_EXT[midia.mimetype] ? midia.mimetype : "application/octet-stream" });
    } catch (err) {
      log.error?.(`[whatsapp] storage falhou ao gravar ${key}: ${err?.message || err}`);
      return { ...msg, text: "📎 Mídia recebida (não foi possível guardar)" };
    }
    await guardarUpload(db, key, log);
    const media = { kind: midia.kind, file, mimetype: midia.mimetype, ...(midia.kind === "image" ? { caption: legenda } : {}), ...(midia.kind === "document" ? { fileName: midia.fileName || "" } : {}) };
    return { ...msg, text: rotulo, meta: { media } };
  }

  // -------------------------------------------------------------------------
  // Contatos e mensagens
  // -------------------------------------------------------------------------

  // `q` e o Db ou o handle da tx em que o chamador esta (padrao: o db do servico).
  async function findPatientIdByPhone(clinicId, phone, q = db) {
    const rows = await q.all("SELECT id, phone FROM patients WHERE clinic_id = ? ORDER BY updated_at DESC", [clinicId]);
    const hit = rows.find((p) => samePhone(p.phone, phone));
    return hit?.id || null;
  }

  async function findContactByPhone(clinicId, phone, q = db) {
    const clean = digitsOnly(phone);
    const exact = await q.one("SELECT * FROM wa_contacts WHERE clinic_id = ? AND phone = ?", [clinicId, clean]);
    if (exact) return exact;
    // Termina com os mesmos 8 digitos (`clean` so tem digitos, nada a escapar no LIKE). substr com
    // inicio negativo conta do fim so no SQLite; no Postgres pega do comeco.
    const candidates = await q.all("SELECT * FROM wa_contacts WHERE clinic_id = ? AND phone LIKE ?", [clinicId, `%${clean.slice(-8)}`]);
    return candidates.find((c) => samePhone(c.phone, clean)) || null;
  }

  /** Chave da trava do contato (D20): os 8 ultimos digitos, a mesma folga do samePhone (9o digito). */
  const chaveContato = (clinicId, phone) => `${clinicId}:${digitsOnly(phone).slice(-8)}`;

  async function upsertContact(clinicId, { phone, name, jid }, q = db) {
    const clean = digitsOnly(phone);
    if (!clean) throw Object.assign(new Error("Telefone inválido."), { status: 400 });
    // Procura-e-cria dependentes: atomico para duas mensagens simultaneas nao criarem o contato duas vezes.
    return await q.tx(async (tx) => {
      // Postgres (D20): trava o telefone antes de procurar (o mesmo numero com e sem o 9o digito cai na mesma chave).
      await lockResource(tx, "wa-contato-tel", chaveContato(clinicId, clean));
      let contact = await findContactByPhone(clinicId, clean, tx);
      const now = new Date().toISOString();
      if (!contact) {
        const id = makeId("wac");
        await tx.run(
          `
        INSERT INTO wa_contacts (id, clinic_id, phone, name, jid, patient_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
          [
            id,
            clinicId,
            clean,
            String(name || "").trim().slice(0, 120) || `Contato ${clean.slice(-4)}`,
            jid || null,
            await findPatientIdByPhone(clinicId, clean, tx),
            now,
          ],
        );
        contact = await tx.one("SELECT * FROM wa_contacts WHERE id = ?", [id]);
      } else if (jid && contact.jid !== jid) {
        await tx.run("UPDATE wa_contacts SET jid = ? WHERE id = ?", [jid, contact.id]);
        contact.jid = jid;
      }
      return contact;
    });
  }

  /**
   * `createdAt`: hora da mensagem no provedor (entrada pela fila, revisao do M3b I1); sem ela, agora.
   * A conversa ordena por created_at, entao uma mensagem gravada atrasada (retentativa do job)
   * entra no lugar certo, e o resumo do contato so anda para frente.
   */
  async function insertMessage(clinicId, contactId, { direction, author = "", body, meta = {}, waId = null, status, error = null, createdAt = null }, q = db) {
    const id = makeId("wam");
    const now = createdAt || new Date().toISOString();
    return await q.tx(async (tx) => {
      await tx.run(
        `
      INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, wa_id, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
        [id, clinicId, contactId, direction, author, body, JSON.stringify(meta || {}), waId, status, error, now],
      );
      const preview = String(body || "").replace(/\s+/g, " ").slice(0, 140);
      const maisNova = "CASE WHEN last_message_at IS NULL OR last_message_at <= ? THEN";
      await tx.run(
        `UPDATE wa_contacts SET last_preview = ${maisNova} ? ELSE last_preview END, last_message_at = ${maisNova} ? ELSE last_message_at END${direction === "in" ? ", unread_count = unread_count + 1" : ""} WHERE id = ?`,
        [now, preview, now, now, contactId],
      );
      return await tx.one("SELECT * FROM wa_messages WHERE id = ?", [id]);
    });
  }

  /** Ganchos de uma mensagem recebida; no fim marca hooks_at (a retentativa nao repete). */
  async function rodarGanchos(messageId, payload) {
    await fireHook("onInbound", payload);
    await db.run("UPDATE wa_messages SET hooks_at = ? WHERE id = ?", [new Date().toISOString(), messageId]).catch((err) => log.error?.(`[whatsapp] hooks_at: ${err?.message || err}`));
  }

  /** Ja existe mensagem de entrada do contato com hora maior que a desta? */
  async function temEntradaMaisNova(contactId, message, q = db) {
    return Boolean(
      await q.one("SELECT 1 FROM wa_messages WHERE contact_id = ? AND direction = 'in' AND id != ? AND created_at > ? LIMIT 1", [contactId, message.id, message.created_at]),
    );
  }

  async function isDuplicate(clinicId, waId, q = db) {
    return Boolean(waId && (await q.one("SELECT 1 FROM wa_messages WHERE clinic_id = ? AND wa_id = ? LIMIT 1", [clinicId, waId])));
  }

  /**
   * Mensagem recebida de um paciente/lead (qualquer provedor). `esperarGanchos`: o worker da fila
   * `wa.inbound` espera a distribuicao e a IA (que so enfileira `ai.reply`) terminarem; quem
   * responde HTTP na hora (Baileys no processo) nao espera.
   */
  async function handleInbound(clinicId, { phone, name, text, waId = null, meta = {}, jid = null, sentAt = null }, { esperarGanchos = false, refazerGanchos = false } = {}) {
    const body = String(text || "").trim().slice(0, 8000);
    if (!digitsOnly(phone) || !body) return null;
    const horaProvedor = instanteDoProvedor(sentAt);
    // Duplicata + contato + mensagem na mesma tx: o mesmo waId chegando duas vezes ao mesmo tempo grava uma so.
    const gravado = await db.tx(async (tx) => {
      // Travas antes das releituras (D20, Postgres): o telefone do contato e o waId, em ordem canonica.
      await lockResources(tx, [
        ["wa-contato-tel", chaveContato(clinicId, phone)],
        ...(waId ? [["wa-msg", `${clinicId}:${waId}`]] : []),
      ]);
      if (await isDuplicate(clinicId, waId, tx)) return null;
      const isNew = !(await findContactByPhone(clinicId, phone, tx));
      const contact = await upsertContact(clinicId, { phone, name, jid }, tx);
      // Revisao do M4 (I1): entrada que chega atrasada depois de uma resposta da clinica fica
      // depois dela (a conversa volta a "aguardando" e sobe para o topo).
      const ultimaSaida = await tx.one("SELECT MAX(created_at) AS t FROM wa_messages WHERE contact_id = ? AND direction = 'out'", [contact.id]);
      const createdAt = horaDaEntrada(horaProvedor, ultimaSaida?.t);
      const message = await insertMessage(clinicId, contact.id, { direction: "in", body, meta, waId, status: "received", createdAt }, tx);
      const maisNova = !(await temEntradaMaisNova(contact.id, message, tx));
      return { contact, message, isNew, maisNova };
    });
    if (!gravado) {
      // Retentativa do job `wa.inbound` (o worker caiu ou falhou depois de gravar): a mensagem ja
      // esta no banco, mas a distribuicao e a IA podem nao ter rodado. Dispara de novo so se os
      // ganchos dela nao terminaram (hooks_at vazio): regra automatica nao sai duas vezes.
      // Reentrega do provedor continua ignorada.
      if (refazerGanchos && waId) {
        const ja = await db.one("SELECT id, contact_id, created_at FROM wa_messages WHERE clinic_id = ? AND wa_id = ? AND hooks_at IS NULL LIMIT 1", [clinicId, waId]);
        if (ja) {
          const maisNova = !(await temEntradaMaisNova(ja.contact_id, ja));
          const ganchos = rodarGanchos(ja.id, { clinicId, contactId: ja.contact_id, text: body, mediaOnly: Boolean(meta?.media && !meta.media.caption), isNew: false, maisNova });
          if (esperarGanchos) await ganchos;
        }
      }
      return { duplicate: true };
    }
    const { contact, message, isNew, maisNova } = gravado;
    // Fora da tx. Sem esperarGanchos, sem aguardar: regras automaticas mandam mensagem pelo WhatsApp.
    // `maisNova`: falso quando ja ha entrada mais nova (pela hora do provedor) do contato; a IA
    // so responde a mais nova (a resposta dela ja leva esta no historico).
    const ganchos = rodarGanchos(message.id, { clinicId, contactId: contact.id, text: body, mediaOnly: Boolean(meta?.media && !meta.media.caption), isNew, maisNova });
    if (esperarGanchos) await ganchos;
    return { contactId: contact.id, messageId: message.id };
  }

  /** Janela em que o eco `fromMe` de um envio do Pulso ainda casa com a mensagem sem wa_id. */
  const ECO_JANELA_MS = 10 * 60_000;

  /**
   * Resposta que o atendente mandou direto do celular: entra na conversa (so de contato que ja
   * existe). Revisao do M5a (I-2): o eco `fromMe` de uma mensagem que o PROPRIO Pulso enviou pode
   * chegar antes de o envio gravar o wa_id. Casa com a saida do mesmo contato e mesmo texto, sem
   * wa_id, dos ultimos minutos (enviando, nao enviada, incerta ou enviada): grava o wa_id nela, sem
   * duplicar e sem o gancho `onHumanReply` (que tiraria a IA da conversa). A janela conta da
   * tentativa de envio (`send_attempt_at`, revisao da M5b M-3), nao da criacao.
   */
  async function recordOutgoingFromPhone(clinicId, { phone, text, waId }) {
    const body = String(text || "").trim();
    if (!body || (await isDuplicate(clinicId, waId))) return null;
    const contact = await findContactByPhone(clinicId, phone);
    if (!contact) return null;
    if (waId) {
      const eco = await db.tx(async (tx) => {
        await lockResources(tx, [
          ["wa-contato-tel", chaveContato(clinicId, contact.phone)],
          ["wa-msg", `${clinicId}:${waId}`],
        ]);
        if (await isDuplicate(clinicId, waId, tx)) return { duplicada: true };
        const desde = new Date(Date.now() - ECO_JANELA_MS).toISOString();
        const alvo = await tx.one(
          // Revisao da M5b (M-1): a mais provavel primeiro (incerta, enviando, enviada; a mais
          // recente), e nunca a que falhou sem chegar a Evolution (instancia desconectada).
          `SELECT id, status, meta_json FROM wa_messages WHERE contact_id = ? AND direction = 'out' AND wa_id IS NULL AND body = ?
             AND status IN ('queued', 'failed', 'uncertain', 'sent') AND author <> 'Celular' AND COALESCE(send_attempt_at, created_at) >= ?
             AND NOT (status = 'failed' AND COALESCE(error, '') LIKE '%desconectado%')
           ORDER BY CASE status WHEN 'uncertain' THEN 0 WHEN 'queued' THEN 1 WHEN 'sent' THEN 2 ELSE 3 END, created_at DESC, seq DESC LIMIT 1${forNoKeyUpdate(tx)}`,
          [contact.id, body, desde],
        );
        if (!alvo) return null;
        await tx.run("UPDATE wa_messages SET wa_id = ?, status = 'sent', error = NULL WHERE id = ?", [waId, alvo.id]);
        return { eco: alvo.id, antes: alvo.status, meta_json: alvo.meta_json };
      });
      // Revisao da M5b (M-2): o eco confirmou o envio antes da resposta do sendText (ou de uma
      // incerta/nao enviada): dispara o onEnviada aqui. Sem duplicar: a linha ja esta `sent`, e o
      // worker so marca (e dispara) se ainda estiver `queued`; `sent` sem wa_id ja disparou.
      if (eco?.eco && eco.antes !== "sent") {
        let meta = {};
        try {
          meta = JSON.parse(eco.meta_json || "{}") || {};
        } catch {}
        await fireHook("onEnviada", { clinicId, messageId: eco.eco, contactId: contact.id, meta });
      }
      if (eco) return null;
    }
    await fireHook("onHumanReply", { clinicId, contactId: contact.id });
    return await insertMessage(clinicId, contact.id, {
      direction: "out",
      author: "Celular",
      body,
      meta: { fromPhone: true },
      waId: waId || null,
      status: "sent",
    });
  }

  // -------------------------------------------------------------------------
  // Envio
  // -------------------------------------------------------------------------

  async function sendViaProvider(clinicId, contact, text, { typing = false } = {}) {
    const provider = (await getConnection(clinicId)).provider;
    const digits = digitsOnly(contact.phone);
    const cfg = await getProviderConfig(clinicId, provider);

    try {
      if (provider === MANAGED) {
        if (!evolution) return { sent: false, reason: "WhatsApp gerenciado não configurado na plataforma." };
        const r = await evolution.sendText(nomeDaInstancia(clinicId), digits, text, typing ? { delay: Math.min(TYPING_MAX_MS, 500 + text.length * TYPING_MS_PER_CHAR) } : {});
        return { sent: true, waId: r.waId };
      }
      if (provider === "baileys") {
        if (!sessions) return { sent: false, reason: "WhatsApp não conectado. Conecte em Conexões." };
        const s = sessions.get(clinicId);
        if (!s?.sock || s.status !== "connected") {
          return { sent: false, reason: "WhatsApp não conectado. Leia o QR em Conexões." };
        }
        const jid = contact.jid || `${digits}@s.whatsapp.net`;
        const result = await humanSend(s, jid, { text }, typing ? text.length : -1);
        if (result?.key?.id) rememberSent(s, result.key.id);
        return { sent: true, waId: result?.key?.id || null };
      }

      if (provider === "meta") {
        if (!cfg.phoneNumberId || !cfg.token) return { sent: false, reason: "API oficial não configurada." };
        const resp = await fetch(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(cfg.phoneNumberId)}/messages`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              messaging_product: "whatsapp",
              recipient_type: "individual",
              to: digits,
              type: "text",
              text: { preview_url: false, body: text },
            }),
            signal: AbortSignal.timeout(12000),
          },
        );
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok) return { sent: false, reason: json?.error?.message || `Meta HTTP ${resp.status}` };
        return { sent: true, waId: json?.messages?.[0]?.id || null };
      }

      if (provider === "evolution") {
        const base = String(cfg.url || "").replace(/\/+$/, "");
        const resp = await gatewayFetch(`${base}/message/sendText/${encodeURIComponent(cfg.instancia)}`, {
          method: "POST",
          headers: { apikey: cfg.apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ number: digits, text }),
        });
        return resp.ok ? { sent: true } : { sent: false, reason: `Evolution HTTP ${resp.status}` };
      }

      if (provider === "zapi") {
        const headers = { "Content-Type": "application/json" };
        if (cfg.clientToken) headers["Client-Token"] = cfg.clientToken;
        const resp = await fetch(
          `https://api.z-api.io/instances/${encodeURIComponent(cfg.instancia)}/token/${encodeURIComponent(cfg.token)}/send-text`,
          { method: "POST", headers, body: JSON.stringify({ phone: digits, message: text }), signal: AbortSignal.timeout(12000) },
        );
        return resp.ok ? { sent: true } : { sent: false, reason: `Z-API HTTP ${resp.status}` };
      }

      if (provider === "uazapi") {
        const base = String(cfg.url || "").replace(/\/+$/, "");
        const resp = await gatewayFetch(`${base}/send/text`, {
          method: "POST",
          headers: { token: cfg.token, "Content-Type": "application/json" },
          body: JSON.stringify({ number: digits, text }),
        });
        return resp.ok ? { sent: true } : { sent: false, reason: `UAZAPI HTTP ${resp.status}` };
      }

      if (provider === "waha") {
        const base = String(cfg.url || "").replace(/\/+$/, "");
        const headers = { "Content-Type": "application/json" };
        if (cfg.apiKey) headers["X-Api-Key"] = cfg.apiKey;
        const resp = await gatewayFetch(`${base}/api/sendText`, {
          method: "POST",
          headers,
          body: JSON.stringify({ session: cfg.session || "default", chatId: `${digits}@c.us`, text }),
        });
        return resp.ok ? { sent: true } : { sent: false, reason: `WAHA HTTP ${resp.status}` };
      }
    } catch (err) {
      return { sent: false, reason: err?.message || "Erro de rede ao enviar." };
    }
    return { sent: false, reason: "Provedor não configurado." };
  }

  /**
   * Envia texto para um contato. A mensagem fica na conversa mesmo se o envio falhar
   * (marcada "não enviada", com o motivo), para o atendente ver e tentar de novo.
   */
  async function sendText(clinicId, contactId, text, { author = "", meta = {}, typing = false, userId = null, silentHuman = false } = {}) {
    const body = String(text || "").trim().slice(0, 4000);
    if (!body) throw Object.assign(new Error("Mensagem vazia."), { status: 400 });
    const contact = await db.one("SELECT * FROM wa_contacts WHERE id = ? AND clinic_id = ?", [contactId, clinicId]);
    if (!contact) throw Object.assign(new Error("Conversa não encontrada."), { status: 404 });
    // Atendente (pessoa) respondeu: a IA sai de cena nesta conversa.
    if (author !== "IA" && !silentHuman) await fireHook("onHumanReply", { clinicId, contactId: contact.id, userId });
    // M5-T4: WhatsApp gerenciado envia pela fila wa.send (1 mensagem/s por instância, 3 tentativas).
    const jobs = jobsDoDb(db);
    if (jobs && evolution && (await getConnection(clinicId)).provider === MANAGED) {
      return await enfileirarEnvio(jobs, clinicId, contact, { author, body, meta, typing });
    }
    const result = await sendViaProvider(clinicId, contact, body, { typing });
    return await insertMessage(clinicId, contact.id, {
      direction: "out",
      author,
      body,
      meta,
      waId: result.waId || null,
      status: result.sent ? "sent" : "failed",
      error: result.sent ? null : result.reason || "Não enviada.",
    });
  }

  // -------------------------------------------------------------------------
  // Envio pela fila wa.send (M5-T4, WhatsApp gerenciado)
  // -------------------------------------------------------------------------


  /**
   * A mensagem entra na conversa como "enviando" (`queued`) e o job sai com startAfter na vez
   * reservada da instancia: vez = max(agora, vez anterior + intervalo), atomico no UPDATE.
   */
  async function enfileirarEnvio(jobs, clinicId, contact, { author, body, meta, typing }) {
    const msg = await insertMessage(clinicId, contact.id, { direction: "out", author, body, meta, status: "queued" });
    try {
      const vez = await db.one(
        `UPDATE wa_connections SET managed_next_send_at = GREATEST(${AGORA_MS}, COALESCE(managed_next_send_at, 0) + ?) WHERE clinic_id = ? RETURNING managed_next_send_at AS t`,
        [intervaloEnvioMs, clinicId],
      );
      await jobs.enqueue(
        QUEUES.WA_SEND,
        { clinicId, messageId: msg.id, typing: Boolean(typing) },
        { group: { id: `wa-send:${clinicId}` }, startAfter: new Date(Number(vez?.t) || Date.now()), singletonKey: `wa-send:${msg.id}` },
      );
    } catch (err) {
      log.error?.(`[whatsapp] wa.send nao enfileirado (${msg.id}): ${err?.message || err}`);
      await db.run("UPDATE wa_messages SET status = 'failed', error = ? WHERE id = ?", ["Não foi possível enviar agora. Tente de novo.", msg.id]);
      return await db.one("SELECT * FROM wa_messages WHERE id = ?", [msg.id]);
    }
    return msg;
  }

  /** Aviso da mensagem cujo envio estourou o prazo (revisao do M5a, I-3). */
  const AVISO_INCERTA = "Pode ter sido enviada. Confira no celular antes de mandar de novo.";

  /**
   * Job `wa.send`: espera o intervalo desde o ultimo envio da instancia (o grupo garante um envio
   * por instancia por vez, entre workers), envia pela Evolution (fora de tx) e marca a mensagem.
   * Revisao do M5a (I-3):
   *  - instancia fechada: "nao enviada" na hora (a Evolution seguraria a requisicao por mais de
   *    60 s e o grupo da instancia ficaria parado); reconectando: volta para a fila (M-4 da M5b);
   *  - prazo estourado (EVOLUTION_TIMEOUT): a Evolution pode ter aceitado. Nao retenta (duplicaria):
   *    a mensagem fica `uncertain` com o aviso, e o eco `fromMe` (I-2) grava o wa_id e a marca
   *    como enviada se ela saiu;
   *  - outra falha: lanca para a fila tentar de novo; na ultima tentativa marca "nao enviada".
   * O intervalo conta do FIM do envio anterior (managed_last_send_at gravado depois da resposta):
   * a latencia da Evolution nao encurta o espaco entre duas mensagens.
   */
  async function processarEnvio(clinicId, messageId, { ultima = true, typing = false } = {}) {
    const msg = await db.one("SELECT * FROM wa_messages WHERE id = ? AND clinic_id = ?", [messageId, clinicId]);
    if (!msg || msg.status !== "queued") return { ignorada: true };
    const marcar = async (status, motivo) => {
      await db.run("UPDATE wa_messages SET status = ?, error = ? WHERE id = ? AND status = 'queued'", [status, String(motivo).slice(0, 300), messageId]);
      return status === "failed" ? { falhou: true, motivo } : { incerta: true, motivo };
    };
    const falhar = (motivo) => marcar("failed", motivo);
    const contact = await db.one("SELECT * FROM wa_contacts WHERE id = ? AND clinic_id = ?", [msg.contact_id, clinicId]);
    const conn = await getConnection(clinicId);
    if (!contact) return await falhar("Conversa não encontrada.");
    if (!evolution || conn.provider !== MANAGED) return await falhar("WhatsApp gerenciado desligado nesta clínica.");
    // Revisao da M5b (M-4): fechada (ou nunca aberta) falha na hora; reconectando (`connecting`,
    // queda curta) volta para a fila e tenta de novo, e so a ultima tentativa marca "nao enviada".
    if (conn.managed_state === "connecting") {
      if (ultima) return await falhar("Não enviada: WhatsApp desconectado. Leia o QR em Conexões.");
      throw Object.assign(new Error("instancia reconectando; a fila tenta de novo"), { code: "WA_MANAGED_CONNECTING" });
    }
    if (conn.managed_state !== "open") return await falhar("Não enviada: WhatsApp desconectado. Leia o QR em Conexões.");
    const espera = await db.one(`SELECT managed_last_send_at AS ultimo, ${AGORA_MS} AS agora FROM wa_connections WHERE clinic_id = ?`, [clinicId]);
    const falta = Number(espera?.ultimo || 0) + intervaloEnvioMs - Number(espera?.agora || 0);
    if (falta > 0) await sleep(Math.min(falta, intervaloEnvioMs));
    // Instante da tentativa (M-3): a janela do eco conta daqui. Antes da chamada: o eco nao chega antes.
    await db.run("UPDATE wa_messages SET send_attempt_at = ? WHERE id = ?", [agoraIso(), messageId]);
    try {
      const body = String(msg.body || "");
      const r = await evolution.sendText(nomeDaInstancia(clinicId), digitsOnly(contact.phone), body, typing ? { delay: Math.min(TYPING_MAX_MS, 500 + body.length * TYPING_MS_PER_CHAR) } : {});
      const marcou = await db.run("UPDATE wa_messages SET status = 'sent', wa_id = COALESCE(?, wa_id), error = NULL WHERE id = ? AND status = 'queued'", [r.waId, messageId]);
      if (Number(marcou?.changes || 0) > 0) {
        let meta = {};
        try {
          meta = JSON.parse(msg.meta_json || "{}") || {};
        } catch {}
        await fireHook("onEnviada", { clinicId, messageId, contactId: msg.contact_id, meta });
      }
      return { enviada: true, waId: r.waId };
    } catch (err) {
      if (isEvolutionError(err, "EVOLUTION_TIMEOUT")) return await marcar("uncertain", AVISO_INCERTA);
      if (ultima) return await falhar("Não foi possível enviar.");
      throw err;
    } finally {
      await db.run(`UPDATE wa_connections SET managed_last_send_at = ${AGORA_MS} WHERE clinic_id = ?`, [clinicId]).catch((e) => log.error?.(`[whatsapp] managed_last_send_at: ${e?.message || e}`));
    }
  }

  // -------------------------------------------------------------------------
  // Baileys (QR) por clinica
  // -------------------------------------------------------------------------

  function rememberSent(s, id) {
    s.sentIds.add(id);
    if (s.sentIds.size > 1000) s.sentIds.delete(s.sentIds.values().next().value);
  }

  function humanSend(s, jid, content, textLength) {
    if (!s.queues.has(jid)) {
      if (s.queues.size > 500) s.queues.delete(s.queues.keys().next().value);
      s.queues.set(jid, createSendQueue());
    }
    return s.queues.get(jid)(async () => {
      if (!s.sock || s.status !== "connected") throw new Error("WhatsApp não conectado.");
      if (textLength >= 0) {
        try {
          await s.sock.sendPresenceUpdate("composing", jid);
        } catch {}
        await sleep(Math.min(TYPING_MAX_MS, 500 + textLength * TYPING_MS_PER_CHAR));
        try {
          await s.sock.sendPresenceUpdate("paused", jid);
        } catch {}
      }
      return s.sock.sendMessage(jid, content);
    });
  }

  async function readIncomingMedia(clinicId, m, downloadMediaMessage, controle = { cancelado: false }) {
    const msg = m.message;
    const doc = msg.documentMessage || msg.documentWithCaptionMessage?.message?.documentMessage;
    const kind = msg.audioMessage ? "audio" : msg.imageMessage ? "image" : doc ? "document" : null;
    if (!kind) return null;
    const part = msg.audioMessage || msg.imageMessage || doc;
    const mimetype = String(part.mimetype || "").split(";")[0];
    const size = Number(part.fileLength?.toString?.() ?? part.fileLength ?? 0);
    if (size > MAX_MEDIA_BYTES) {
      return { text: `📎 ${part.fileName || "Arquivo"} (${Math.round(size / 1048576)} MB): grande demais, veja no celular`, meta: {} };
    }
    const buffer = await downloadMediaMessage(m, "buffer", {});
    // Estourou o timeout enquanto baixava: o chamador ja seguiu sem midia, nao deixa arquivo orfao.
    if (controle.cancelado) return null;
    const file = `wa_${String(m.key.id).replace(/[^\w-]/g, "").slice(0, 80)}.${MEDIA_EXT[mimetype] || "bin"}`;
    const key = storageKey(clinicId, "whatsapp", file);
    await storage.put(key, buffer, { contentType: MEDIA_EXT[mimetype] ? mimetype : "application/octet-stream" });
    if (controle.cancelado) {
      // O timeout venceu durante o envio ao storage: a mensagem ja entrou sem midia.
      await apagarOuAgendar(storage, db, key, log);
      return null;
    }
    // A mensagem que aponta para o arquivo e gravada depois: se isso nao acontecer, a guarda apaga.
    await guardarUpload(db, key, log);
    const caption = String(part.caption || "").trim();
    if (kind === "audio") return { text: "🎤 Áudio", meta: { media: { kind, file, mimetype } } };
    if (kind === "image") return { text: caption || "📷 Imagem", meta: { media: { kind, file, mimetype, caption } } };
    return {
      text: caption || `📄 ${part.fileName || "Documento"}`,
      meta: { media: { kind, file, mimetype, fileName: String(part.fileName || "").slice(0, 160) } },
    };
  }

  async function connect(clinicId) {
    if (!sessions) throw baileysIndisponivel();
    await getConnection(clinicId);
    let s = sessions.get(clinicId);
    if (s && (s.status === "connecting" || s.status === "connected" || s.status === "qr")) return baileysState(clinicId);
    if (!s) {
      s = { sock: null, status: "disconnected", qrDataUrl: null, connectedUser: null, lastError: null, tries: 0, manualStop: false, sentIds: new Set(), queues: new Map(), upsertTail: Promise.resolve() };
      sessions.set(clinicId, s);
    }
    s.manualStop = false;
    s.status = "connecting";
    s.qrDataUrl = null;
    s.lastError = null;

    try {
      const { mod, makeWASocket, pino, QRCode } = await loadBaileys();
      const { DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, downloadMediaMessage } = mod;
      const dir = authDir(clinicId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const { state, saveCreds } = await useMultiFileAuthState(dir);
      let version;
      try {
        version = (await fetchLatestBaileysVersion()).version;
      } catch {
        version = undefined;
      }
      const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: "silent" }),
        browser: ["Bio Leitura", "Chrome", "1.0.0"],
        syncFullHistory: false,
      });
      s.sock = sock;
      // Nota da M1-T6.G6: os handlers do Baileys nao podem rejeitar (rejeicao nao tratada derruba
      // o processo). Gravar as credenciais (disco cheio, permissao) e a troca de estado viram log.
      sock.ev.on("creds.update", () => {
        Promise.resolve()
          .then(() => saveCreds())
          .catch((err) => {
            s.lastError = "Não foi possível guardar a sessão do WhatsApp neste servidor.";
            log.error?.("[whatsapp] baileys creds.update:", err?.message || err);
          });
      });

      const aoMudarConexao = async ({ connection, lastDisconnect, qr }) => {
        if (s.sock !== sock) return;
        if (qr) {
          s.status = "qr";
          try {
            s.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 1 });
          } catch (err) {
            s.lastError = err.message;
          }
        }
        if (connection === "open") {
          s.status = "connected";
          s.tries = 0;
          s.qrDataUrl = null;
          s.lastError = null;
          s.connectedUser = { id: sock?.user?.id || "", name: sock?.user?.name || "WhatsApp conectado" };
        }
        if (connection === "close") {
          const code = lastDisconnect?.error?.output?.statusCode;
          s.status = "disconnected";
          s.qrDataUrl = null;
          s.connectedUser = null;
          s.sock = null;
          if (code === DisconnectReason.loggedOut) {
            s.lastError = "Sessão desconectada no celular. Clique em Conectar para gerar novo QR.";
            fs.rmSync(dir, { recursive: true, force: true });
          } else if (!s.manualStop) {
            s.lastError = code === DisconnectReason.restartRequired ? null : `Conexão interrompida (código ${code || "?"}). Reconectando…`;
            s.tries += 1;
            const wait = code === DisconnectReason.restartRequired ? 500 : Math.min(30_000, 1000 * 2 ** Math.min(s.tries, 5));
            setTimeout(() => connect(clinicId).catch((err) => log.error?.("[whatsapp] baileys reconectar:", err?.message || err)), wait);
          }
        }
      };
      sock.ev.on("connection.update", (evento) => {
        aoMudarConexao(evento).catch((err) => {
          // Ex.: apagar a pasta da sessao falhou (arquivo em uso no Windows, permissao).
          s.lastError = s.lastError || "Falha ao atualizar a conexão do WhatsApp.";
          log.error?.("[whatsapp] baileys connection.update:", err?.message || err);
        });
      });

      const processarUpsert = async ({ messages, type }) => {
        if (type !== "notify" && type !== "append") return;
        for (const m of messages) {
          try {
            if (!m.message) continue;
            const remoteJid = m.key.remoteJid || "";
            if (!remoteJid || remoteJid.endsWith("@g.us") || remoteJid.endsWith("@broadcast") || remoteJid.endsWith("@newsletter")) continue;

            if (m.key.fromMe) {
              const outText = m.message.conversation || m.message.extendedTextMessage?.text || "";
              if (!outText.trim() || s.sentIds.has(m.key.id)) continue;
              const phone = remoteJid.endsWith("@lid")
                ? (await db.one("SELECT phone FROM wa_contacts WHERE clinic_id = ? AND jid = ?", [clinicId, remoteJid]))?.phone
                : remoteJid.replace(/[:@].+$/, "");
              if (phone) await recordOutgoingFromPhone(clinicId, { phone, text: outText, waId: m.key.id });
              continue;
            }
            if (type !== "notify") continue;

            let body = m.message.conversation || m.message.extendedTextMessage?.text || "";
            let meta = {};
            if (!body.trim()) {
              let media = null;
              // O download do Baileys nao tem timeout; sem este limite uma midia travada pararia a fila da sessao.
              let timer;
              const controle = { cancelado: false };
              try {
                media = await Promise.race([
                  readIncomingMedia(clinicId, m, downloadMediaMessage, controle),
                  new Promise((_, rejeita) => {
                    timer = setTimeout(() => {
                      controle.cancelado = true;
                      rejeita(new Error("timeout no download da midia"));
                    }, MEDIA_DOWNLOAD_TIMEOUT_MS);
                  }),
                ]);
              } catch (err) {
                controle.cancelado = true;
                media = { text: "📎 Mídia recebida (não foi possível baixar)", meta: {} };
              }
              finally {
                clearTimeout(timer);
              }
              if (!media) continue;
              body = media.text;
              meta = media.meta;
            }
            // Contas novas chegam como @lid: o numero real vem em senderPn.
            const pnJid = remoteJid.endsWith("@lid") ? m.key.senderPn || remoteJid : remoteJid;
            const phone = pnJid.replace(/[:@].+$/, "");
            await handleInbound(clinicId, {
              phone,
              name: m.pushName,
              text: body,
              waId: m.key.id,
              meta,
              jid: remoteJid,
            });
          } catch (err) {
            log.error?.("[whatsapp] erro ao processar mensagem:", err?.message || err);
          }
        }
      };

      // Eventos em fila por sessao: a ordem de chegada das mensagens se mantem mesmo com o banco assincrono.
      sock.ev.on("messages.upsert", (evento) => {
        s.upsertTail = s.upsertTail
          .then(() => processarUpsert(evento))
          .catch((err) => log.error?.("[whatsapp] erro ao processar lote:", err?.message || err));
      });
    } catch (err) {
      s.status = "disconnected";
      s.lastError = err?.message || "Falha ao iniciar o WhatsApp.";
    }
    return baileysState(clinicId);
  }

  async function disconnect(clinicId, { wipe = false } = {}) {
    if (!sessions) return baileysState(clinicId); // SaaS: nao ha sessao do Baileys a fechar
    const s = sessions.get(clinicId);
    if (s) {
      s.manualStop = true;
      try {
        if (s.sock) {
          if (wipe) await s.sock.logout().catch(() => {});
          s.sock.end(undefined);
        }
      } catch {}
      s.sock = null;
      s.status = "disconnected";
      s.qrDataUrl = null;
      s.connectedUser = null;
    }
    if (wipe) fs.rmSync(authDir(clinicId), { recursive: true, force: true });
    return baileysState(clinicId);
  }

  /** Ao subir o servidor: reconecta as clinicas que ja tinham lido o QR. No SaaS, nada (M5-T5). */
  async function resumeSavedSessions() {
    if (!sessions) return;
    const rows = await db.all("SELECT clinic_id FROM wa_connections WHERE provider = 'baileys'");
    for (const r of rows) {
      if (fs.existsSync(path.join(authDir(r.clinic_id), "creds.json"))) {
        connect(r.clinic_id).catch(() => {});
      }
    }
  }

  async function shutdown() {
    if (!sessions) return;
    for (const clinicId of sessions.keys()) {
      const s = sessions.get(clinicId);
      s.manualStop = true;
      try {
        s.sock?.end(undefined);
      } catch {}
    }
    sessions.clear();
  }

  /**
   * Midia recebida (M4-T4): do storage, ou do disco se foi gravada antes do M4. null = nao existe
   * (ou nome invalido). Quem chama confere o acesso a conversa antes.
   * @returns {Promise<{ stream: import("node:stream").Readable, contentType: string, size: number } | null>}
   */
  async function openMedia(clinicId, file) {
    const nome = String(file || "");
    if (!MEDIA_FILE_RE.test(nome)) return null;
    const contentType = MEDIA_TYPE_BY_EXT[nome.split(".").pop()];
    try {
      return { ...(await storage.getStream(storageKey(clinicId, "whatsapp", nome))), contentType };
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    const full = path.join(mediaDir(clinicId), nome);
    try {
      const st = await fs.promises.stat(full);
      return st.isFile() ? { stream: fs.createReadStream(full), contentType, size: st.size } : null;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Webhook (API oficial + gateways)
  // -------------------------------------------------------------------------

  async function checkWebhookAuth(clinicId, req) {
    // prev_vale: token do connect anterior (sem prazo enquanto o novo nao confirmou; depois, 5 min),
    // pelo relogio do banco (revisao da M5b, I-1).
    const conn = await db.one(
      `SELECT *, (managed_token_hash_prev IS NOT NULL AND (managed_token_prev_until IS NULL OR managed_token_prev_until > ${AGORA_MS})) AS prev_vale FROM wa_connections WHERE clinic_id = ?`,
      [clinicId],
    );
    if (!conn) return { ok: false };
    // Instancia gerenciada (M5): token da clinica conferido pelo hash, em tempo constante.
    const tokenRecebido = String(req.query?.token || req.headers["x-pulso-token"] || "");
    if (conn.managed_token_hash && tokenRecebido && tokenConfere(tokenRecebido, conn.managed_token_hash)) return { ok: true, conn, managed: true };
    // Token do connect anterior, ainda na janela de 5 min (revisao do M5a, I-4).
    if (conn.prev_vale && tokenRecebido && tokenConfere(tokenRecebido, conn.managed_token_hash_prev)) {
      return { ok: true, conn, managed: true };
    }
    const meta = await getProviderConfig(clinicId, "meta");
    const sig = String(req.headers["x-hub-signature-256"] || "");
    if (meta.appSecret && sig && req.rawBody) {
      const expected = "sha256=" + crypto.createHmac("sha256", meta.appSecret).update(req.rawBody).digest("hex");
      const ok = sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
      return { ok, conn };
    }
    const provided = Buffer.from(String(req.query?.token || req.headers["x-pulso-token"] || ""));
    const expected = Buffer.from(conn.webhook_token);
    return { ok: provided.length === expected.length && crypto.timingSafeEqual(provided, expected), conn };
  }

  async function verifyMetaChallenge(clinicId, query) {
    const meta = await getProviderConfig(clinicId, "meta");
    if (query["hub.mode"] === "subscribe" && meta.verifyToken && query["hub.verify_token"] === meta.verifyToken) {
      return String(query["hub.challenge"] || "");
    }
    return null;
  }

  /**
   * Grava as mensagens ja normalizadas (ver parseWebhookMessages), na ordem. Usado pelo worker da
   * fila `wa.inbound` (M3-T4). Devolve quantas entraram (repetidas nao contam).
   */
  async function processInbound(clinicId, messages = [], { esperarGanchos = true, refazerGanchos = false } = {}) {
    let count = 0;
    for (const m of messages) {
      // Resposta que a equipe mandou pelo celular (Evolution, fromMe): entra como saida.
      if (m?.doCelular) {
        // fromMe em conversa @lid sem remoteJidAlt: o contato pelo jid (gravado na entrada).
        const phone = m.phone || (m.jid ? (await db.one("SELECT phone FROM wa_contacts WHERE clinic_id = ? AND jid = ?", [clinicId, m.jid]))?.phone : "");
        if (phone) await recordOutgoingFromPhone(clinicId, { phone, text: m.text, waId: m.waId });
        continue;
      }
      const r = await handleInbound(clinicId, m, { esperarGanchos, refazerGanchos });
      if (r && !r.duplicate) count += 1;
    }
    return count;
  }

  /** Le o payload de qualquer provedor e grava as mensagens recebidas, inline. Devolve quantas entraram. */
  async function ingestWebhook(clinicId, body = {}) {
    return await processInbound(clinicId, parseWebhookMessages(body), { esperarGanchos: false });
  }

  return {
    setHooks,
    getConnection,
    getPublicConfig,
    saveConfig,
    setActiveProvider,
    rotateWebhookToken,
    getStatus,
    connect,
    disconnect,
    resumeSavedSessions,
    /** false com PULSO_SAAS=1 (M5-T5): sem Baileys neste processo. */
    baileysLigado,
    shutdown,
    upsertContact,
    insertMessage,
    handleInbound,
    sendText,
    openMedia,
    readIncomingMedia, // exposto para o teste da midia no storage (M4-T4)
    checkWebhookAuth,
    verifyMetaChallenge,
    // M5: WhatsApp gerenciado (Evolution da plataforma)
    /** Cliente da Evolution da plataforma (null sem PULSO_EVOLUTION_URL): o /system do superadmin le o estado. */
    evolution,
    provedoresPermitidos: permitidos,
    connectManaged,
    regravarWebhookManaged,
    limparConnectsInterrompidos,
    qrManaged,
    disconnectManaged,
    aplicarEventoEvolution,
    prepararMidiaEvolution,
    processarEnvio,
    parseWebhookMessages,
    processInbound,
    ingestWebhook,
  };
}

/**
 * Le o payload de qualquer provedor (API oficial da Meta, WAHA, Evolution/Z-API/UAZAPI) e devolve
 * as mensagens de paciente, normalizadas e na ordem: `{ phone, name, text, waId }`. Sem banco:
 * a rota do webhook valida, chama isto e enfileira (M3-T4). Grupo, broadcast, mensagem enviada
 * pelo proprio numero e evento sem texto ficam de fora.
 *
 * `sentAt` (ISO) so aparece quando o provedor manda a hora da mensagem e ela e plausivel
 * (ver instanteDoProvedor): a gravacao usa essa hora, para a conversa ficar na ordem do provedor
 * mesmo quando o job de uma mensagem e retentado depois das seguintes (revisao do M3b I1).
 *
 * @returns {Array<{ phone: string, name: string, text: string, waId: string|null, sentAt?: string }>}
 */
export function parseWebhookMessages(body = {}, agora = Date.now()) {
  /** @type {Array<{ phone: string, name: string, text: string, waId: string|null, sentAt?: string }>} */
  const out = [];
  const comHora = (m, ts) => {
    const sentAt = instanteDoProvedor(ts, agora);
    return sentAt ? { ...m, sentAt } : m;
  };
  if (!body || typeof body !== "object") return out;

  // 1) Meta Cloud API
  if (Array.isArray(body.entry)) {
    for (const entry of body.entry) {
      for (const change of entry?.changes || []) {
        const val = change?.value || {};
        for (const msg of val.messages || []) {
          const from = digitsOnly(msg?.from);
          const text = msg?.text?.body || msg?.button?.text || msg?.interactive?.button_reply?.title || "";
          if (!from || !text) continue;
          const name = (val.contacts || []).find((c) => digitsOnly(c?.wa_id) === from)?.profile?.name || from;
          out.push(comHora({ phone: from, name: String(name), text: String(text), waId: msg.id ? String(msg.id) : null }, msg.timestamp));
        }
      }
    }
    return out;
  }

  // 2) WAHA
  if (typeof body.event === "string" && body.payload && typeof body.payload === "object") {
    const p = body.payload;
    const jid = String(p.from || "");
    const direct = jid.endsWith("@c.us") || jid.endsWith("@s.whatsapp.net");
    if (body.event === "message" && !p.fromMe && direct && p.body) {
      out.push(
        comHora(
          {
            phone: jid.split("@")[0],
            name: String(p._data?.notifyName || p._data?.pushName || ""),
            text: String(p.body),
            waId: p.id ? String(p.id) : null,
          },
          p.timestamp,
        ),
      );
    }
    return out;
  }

  // 3) Evolution / Z-API / UAZAPI
  const phone = digitsOnly(body.phone || body.from || body.data?.key?.remoteJid || "");
  const text =
    body.text?.message ||
    body.message?.conversation ||
    body.data?.message?.conversation ||
    body.data?.message?.extendedTextMessage?.text ||
    (typeof body.body === "string" ? body.body : "") ||
    "";
  const chat = String(body.data?.key?.remoteJid || body.message?.chatid || body.chatId || body.phone || body.from || "");
  const fromMe = Boolean(body.fromMe || body.data?.key?.fromMe || body.message?.fromMe);
  const notChat =
    Boolean(body.isGroup || body.message?.isGroup) || /@g\.us$|@broadcast$|@newsletter$|-group$/i.test(chat);
  if (!fromMe && !notChat && phone && text) {
    const waId = body.data?.key?.id || body.messageId || body.id || null;
    // Evolution: data.messageTimestamp (s); Z-API: momment (ms); UAZAPI: message.messageTimestamp.
    const ts = body.data?.messageTimestamp ?? body.momment ?? body.message?.messageTimestamp ?? body.timestamp;
    out.push(comHora({ phone, name: String(body.pushName || body.senderName || ""), text: String(text), waId: waId ? String(waId) : null }, ts));
  }
  return out;
}

/** Intervalo minimo entre envios da mesma instancia gerenciada (M5-T4): PULSO_WA_SEND_INTERVAL_MS, padrao 1 s. */
export function intervaloDeEnvio(env = process.env) {
  const n = Number(env.PULSO_WA_SEND_INTERVAL_MS);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 1000;
}

/**
 * Hora gravada de uma mensagem recebida (revisao do M4, I1): a do provedor (ISO, de
 * instanteDoProvedor), nunca no futuro (limite: `agora`), e no minimo 1 ms depois da ultima
 * saida da clinica para o contato. Sem hora do provedor, agora (com o mesmo piso).
 *
 * @param {string|null} horaProvedor
 * @param {string|null|undefined} ultimaSaida  created_at da ultima mensagem 'out' do contato
 */
export function horaDaEntrada(horaProvedor, ultimaSaida, agora = Date.now()) {
  let ms = horaProvedor ? Math.min(Date.parse(horaProvedor), agora) : agora;
  const saida = ultimaSaida ? Date.parse(String(ultimaSaida)) : NaN;
  if (Number.isFinite(saida) && ms <= saida) ms = saida + 1;
  return new Date(ms).toISOString();
}

const HORA_PASSADO_MAX_MS = 24 * 60 * 60 * 1000;
const HORA_FUTURO_MAX_MS = 5 * 60 * 1000;

/**
 * Hora que o provedor deu a mensagem, em ISO, ou null. Aceita segundos ou milissegundos Unix
 * (numero ou texto) e texto ISO; so vale se estiver entre 24 h atras e 5 min a frente de `agora`
 * (relogio errado do provedor nao bagunca a conversa).
 */
export function instanteDoProvedor(v, agora = Date.now()) {
  if (v == null || v === "") return null;
  let ms;
  if (typeof v === "number" || /^\d+(\.\d+)?$/.test(String(v).trim())) {
    const n = Number(v);
    ms = n > 1e12 ? n : n * 1000;
  } else if (typeof v === "object" && v !== null && "low" in v) {
    ms = Number(/** @type {any} */ (v).low) * 1000; // Long do protobuf (Baileys/Evolution antigos)
  } else {
    ms = Date.parse(String(v));
  }
  if (!Number.isFinite(ms) || ms < agora - HORA_PASSADO_MAX_MS || ms > agora + HORA_FUTURO_MAX_MS) return null;
  return new Date(Math.round(ms)).toISOString();
}
