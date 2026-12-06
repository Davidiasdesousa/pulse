/*
 * Cliente da Evolution API v2 (M5-T1, DUVIDAS Q5). Versao conferida: v2.3.8 (a do
 * docker-compose.dev.yml, profile `whatsapp`), contra a instancia real: rotas, corpos e erros
 * abaixo sao os que ela devolve.
 *
 * A Evolution e da plataforma (PULSO_EVOLUTION_URL/PULSO_EVOLUTION_API_KEY), nao da clinica: a
 * chave global vai no header `apikey` e nunca sai para o navegador. Uma instancia por clinica
 * (`pulso_<clinicId>`).
 *
 * Erros tipados (`EvolutionError.code`):
 *   EVOLUTION_TIMEOUT       sem resposta no prazo (a Evolution segura o sendText de instancia
 *                           desconectada por mais de 60 s; por isso o prazo do envio)
 *   EVOLUTION_NETWORK       conexao recusada, DNS...
 *   EVOLUTION_UNAUTHORIZED  401 (apikey errada)
 *   EVOLUTION_NOT_FOUND     404 (instancia nao existe)
 *   EVOLUTION_CONFLICT      403 "This name ... is already in use" (createInstance repetido)
 *   EVOLUTION_HTTP          qualquer outro nao-2xx (400 "not connected", 500...)
 * Nenhuma chamada daqui pode rodar dentro de db.tx (I/O externo).
 */

export class EvolutionError extends Error {
  /**
   * @param {string} message
   * @param {{ code: string, status?: number, detalhe?: any }} info
   */
  constructor(message, { code, status = 0, detalhe = null }) {
    super(message);
    this.name = "EvolutionError";
    this.code = code;
    this.status = status;
    this.detalhe = detalhe;
  }
}

export const isEvolutionError = (err, code) => err instanceof EvolutionError && (!code || err.code === code);

/** Eventos que o Pulso assina no webhook de cada instancia (M5-T3). */
export const EVOLUTION_EVENTS = Object.freeze(["MESSAGES_UPSERT", "CONNECTION_UPDATE", "QRCODE_UPDATED"]);

/** Nome da instancia da clinica na Evolution. */
export const nomeDaInstancia = (clinicId) => `pulso_${String(clinicId || "").replace(/[^\w-]/g, "")}`;

const ESTADOS = new Set(["open", "close", "connecting"]);

/** Mensagem legivel da resposta de erro da Evolution (`response.message` e texto ou lista). */
function mensagemDe(json, status) {
  const m = json?.response?.message ?? json?.message ?? json?.error;
  const txt = Array.isArray(m) ? m.join("; ") : typeof m === "string" ? m : "";
  return txt || `HTTP ${status}`;
}

/**
 * @param {{ baseUrl: string, apiKey: string, fetchImpl?: typeof fetch, timeoutMs?: number, sendTimeoutMs?: number }} opts
 */
export function createEvolutionClient({ baseUrl, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 15_000, sendTimeoutMs = 30_000 }) {
  if (!baseUrl) throw new TypeError("Evolution sem URL (PULSO_EVOLUTION_URL).");
  if (!apiKey) throw new TypeError("Evolution sem chave (PULSO_EVOLUTION_API_KEY).");
  const u = new URL(String(baseUrl));
  if (!/^https?:$/.test(u.protocol)) throw new TypeError("PULSO_EVOLUTION_URL precisa ser http(s).");
  const base = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  const inst = (name) => {
    const n = String(name || "");
    if (!/^[\w-]{1,100}$/.test(n)) throw new TypeError(`Nome de instancia invalido: ${JSON.stringify(n).slice(0, 60)}`);
    return encodeURIComponent(n);
  };

  /** @returns {Promise<any>} JSON da resposta 2xx (ou {} sem corpo). */
  async function chamar(method, caminho, { body, prazo = timeoutMs } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), prazo);
    let res;
    try {
      res = await fetchImpl(`${base}${caminho}`, {
        method,
        headers: { apikey: apiKey, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
    } catch (err) {
      if (ctrl.signal.aborted) throw new EvolutionError(`Evolution sem resposta em ${prazo} ms (${method} ${caminho})`, { code: "EVOLUTION_TIMEOUT" });
      throw new EvolutionError(`Evolution fora do ar: ${/** @type {any} */ (err)?.cause?.code || /** @type {any} */ (err)?.message || err}`, { code: "EVOLUTION_NETWORK" });
    } finally {
      clearTimeout(timer);
    }
    const txt = await res.text().catch(() => "");
    let json = {};
    try {
      json = txt ? JSON.parse(txt) : {};
    } catch {
      json = { message: txt.slice(0, 200) };
    }
    if (res.ok) return json;
    const msg = mensagemDe(json, res.status);
    const code =
      res.status === 401 ? "EVOLUTION_UNAUTHORIZED" : res.status === 404 ? "EVOLUTION_NOT_FOUND" : res.status === 403 && /already in use/i.test(msg) ? "EVOLUTION_CONFLICT" : "EVOLUTION_HTTP";
    throw new EvolutionError(`Evolution ${method} ${caminho.split("?")[0]}: ${msg}`, { code, status: res.status, detalhe: json });
  }

  const webhookDe = (url) => ({ enabled: true, url, byEvents: false, base64: true, events: [...EVOLUTION_EVENTS] });
  const qrDe = (q) => ({ qrBase64: q?.base64 || null, pairingCode: q?.pairingCode || null, code: q?.code || null });

  return {
    /**
     * Cria a instancia (Baileys) com o webhook do Pulso. A resposta ja traz o primeiro QR.
     * Nome repetido: EVOLUTION_CONFLICT.
     */
    async createInstance(name, webhookUrl) {
      const r = await chamar("POST", "/instance/create", {
        body: { instanceName: String(name), integration: "WHATSAPP-BAILEYS", qrcode: true, groupsIgnore: true, webhook: webhookDe(webhookUrl) },
      });
      return { instanceName: r?.instance?.instanceName || String(name), status: r?.instance?.status || null, ...qrDe(r?.qrcode) };
    },

    /** Troca o webhook de uma instancia que ja existe (token novo a cada conexao). */
    async setWebhook(name, webhookUrl) {
      await chamar("POST", `/webhook/set/${inst(name)}`, { body: { webhook: webhookDe(webhookUrl) } });
    },

    /** QR atual (instancia aberta: sem QR). */
    async connect(name) {
      const r = await chamar("GET", `/instance/connect/${inst(name)}`);
      if (r?.instance?.state === "open") return { qrBase64: null, pairingCode: null, code: null, state: "open" };
      return { ...qrDe(r), state: "connecting" };
    },

    /** @returns {Promise<'open'|'close'|'connecting'>} */
    async state(name) {
      const r = await chamar("GET", `/instance/connectionState/${inst(name)}`);
      const s = String(r?.instance?.state || r?.state || "");
      return /** @type {any} */ (ESTADOS.has(s) ? s : "close");
    },

    async logout(name) {
      await chamar("DELETE", `/instance/logout/${inst(name)}`);
    },

    /**
     * Apaga a instancia (idempotente na Evolution: apagar de novo responde 200). A remocao e
     * assincrona na v2.3.8: logo depois, connectionState ainda pode responder por alguns segundos.
     */
    async remove(name) {
      await chamar("DELETE", `/instance/delete/${inst(name)}`);
    },

    /**
     * @param {{ delay?: number }} [opts]  `delay` (ms): a Evolution mostra "digitando..." antes
     * @returns {Promise<{ waId: string|null, status: string|null }>}
     */
    async sendText(name, number, text, { delay } = {}) {
      const r = await chamar("POST", `/message/sendText/${inst(name)}`, {
        body: { number: String(number).replace(/\D/g, ""), text: String(text), ...(delay ? { delay: Math.round(delay) } : {}) },
        prazo: sendTimeoutMs + (delay || 0),
      });
      return { waId: r?.key?.id ? String(r.key.id) : null, status: r?.status || null };
    },

    /**
     * @param {{ mediatype: 'image'|'video'|'audio'|'document', mimetype: string, base64: string, fileName?: string, caption?: string }} midia
     * @returns {Promise<{ waId: string|null, status: string|null }>}
     */
    async sendMedia(name, number, { mediatype, mimetype, base64, fileName, caption }) {
      const r = await chamar("POST", `/message/sendMedia/${inst(name)}`, {
        body: {
          number: String(number).replace(/\D/g, ""),
          mediatype,
          mimetype,
          media: String(base64 || ""),
          ...(fileName ? { fileName } : {}),
          ...(caption ? { caption } : {}),
        },
        prazo: sendTimeoutMs * 2,
      });
      return { waId: r?.key?.id ? String(r.key.id) : null, status: r?.status || null };
    },
  };
}

/** Cliente pelo ambiente (PULSO_EVOLUTION_URL/PULSO_EVOLUTION_API_KEY), ou null se nao configurado. */
export function evolutionDoAmbiente(env = process.env) {
  if (!env.PULSO_EVOLUTION_URL || !env.PULSO_EVOLUTION_API_KEY) return null;
  return createEvolutionClient({ baseUrl: env.PULSO_EVOLUTION_URL, apiKey: env.PULSO_EVOLUTION_API_KEY });
}
