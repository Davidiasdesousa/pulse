// Cliente do Asaas (M7-T4, D13, DUVIDAS Q24): mesmo padrao do Bio Leitura. O cartao e informado
// pelo cliente na fatura do Asaas (invoiceUrl); dado de cartao nunca passa por aqui
// (billingType UNDEFINED: o cliente escolhe Pix, boleto ou cartao na fatura).
//
// Config: ASAAS_API_KEY, ASAAS_ENV=sandbox|production (padrao sandbox). So `fetch` (sem SDK).
// Nada de chamada ao Asaas dentro de db.tx (spec §4.1): quem chama grava os ids depois.
// Erros viram AsaasError (status HTTP, code e descricao do Asaas); a chave e o corpo do pedido
// (com dado pessoal) nunca vao para a mensagem nem para o log.

export const ASAAS_URLS = {
  sandbox: "https://api-sandbox.asaas.com/v3",
  production: "https://api.asaas.com/v3",
};
const AMBIENTES = Object.keys(ASAAS_URLS);
const USER_AGENT = "BioLeitura-Pulso/1.0";
const CICLOS = ["WEEKLY", "BIWEEKLY", "MONTHLY", "QUARTERLY", "SEMIANNUALLY", "YEARLY"];
const TIPOS_COBRANCA = ["UNDEFINED", "BOLETO", "CREDIT_CARD", "PIX"];

export class AsaasError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, code?: string, errors?: Array<{code?: string, description?: string}>}} [info]
   */
  constructor(message, { status = 0, code = "ASAAS_ERROR", errors = [] } = {}) {
    super(message);
    this.name = "AsaasError";
    this.status = status;
    this.code = code;
    this.errors = errors;
  }
}

/** Centavos -> valor em reais (o Asaas trabalha com reais, numero com 2 casas). */
export function centavosParaReais(cents) {
  if (!Number.isInteger(cents) || cents < 0) throw new AsaasError("Valor invalido (centavos).", { code: "INVALID_VALUE" });
  return Math.round(cents) / 100;
}

/** Ciclo do Asaas a partir do billing_interval do plano. */
export function cicloDoPlano(intervalo) {
  return intervalo === "year" ? "YEARLY" : "MONTHLY";
}

const DATA = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_-]{1,80}$/;

function exigirId(id, nome) {
  if (!ID.test(String(id || ""))) throw new AsaasError(`${nome} invalido.`, { code: "INVALID_ID" });
  return encodeURIComponent(String(id));
}

/** Resposta de criacao/edicao sem `id` nao pode ser gravada como sucesso. */
function exigirIdNaResposta(json) {
  if (!json || !ID.test(String(json.id || ""))) {
    throw new AsaasError("Resposta do Asaas sem id.", { code: "ASAAS_INVALID_RESPONSE" });
  }
  return json;
}

/**
 * Ambiente do Asaas: vazio ou so espacos = sandbox (igual no cliente e em asaasConfigurado).
 * Sem diferenca de maiusculas ("PRODUCTION" vale); outro nome ("prod") continua invalido.
 */
export function ambienteDe(valor) {
  return String(valor ?? "").trim().toLowerCase() || "sandbox";
}

/** ASAAS_ENV, ou ASAAS_ENVIRONMENT (nome que o InstaCloud da Bio Leitura ja tem). */
export function ambienteDoEnv(env = process.env) {
  return ambienteDe(env.ASAAS_ENV ?? env.ASAAS_ENVIRONMENT);
}

/**
 * Aviso (nao erro) quando o prefixo da chave nao combina com o ambiente: chaves de producao do
 * Asaas comecam com `$aact_prod_` e as do sandbox com `$aact_hmlg_`. Chave antiga sem o marcador
 * nao gera aviso.
 */
export function avisoChaveAmbiente(chave, ambiente) {
  const k = String(chave || "");
  if (ambiente === "production" && k.includes("_hmlg_")) return "ASAAS_ENV=production com chave de sandbox ($aact_hmlg_): as chamadas vao falhar com 401.";
  if (ambiente === "sandbox" && k.includes("_prod_")) return "ASAAS_ENV=sandbox com chave de producao ($aact_prod_): confira ASAAS_ENV.";
  return null;
}

/** So os campos conhecidos, sem undefined/null. */
function limpo(obj, campos) {
  const out = {};
  for (const k of campos) if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
  return out;
}

/**
 * @param {{
 *   apiKey?: string,
 *   ambiente?: string,
 *   baseUrl?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   env?: Record<string, string|undefined>,
 * }} [opts] `baseUrl` so para teste (servidor falso); em producao vem do ambiente.
 */
export function createAsaasClient({ env = process.env, apiKey, ambiente, baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 15_000, log = console } = {}) {
  const chave = apiKey ?? env.ASAAS_API_KEY ?? "";
  const amb = ambiente !== undefined ? ambienteDe(ambiente) : ambienteDoEnv(env);
  if (!AMBIENTES.includes(amb)) throw new AsaasError(`ASAAS_ENV invalido: use ${AMBIENTES.join(" ou ")}.`, { code: "ASAAS_ENV_INVALID" });
  const base = String(baseUrl || ASAAS_URLS[amb]).replace(/\/+$/, "");
  const aviso = avisoChaveAmbiente(chave, amb);
  if (aviso && !baseUrl) log?.warn?.(`[asaas] ${aviso}`);

  /**
   * @param {string} metodo
   * @param {string} caminho
   * @param {{body?: object, query?: Record<string, any>}} [p]
   */
  async function chamar(metodo, caminho, { body, query } = {}) {
    if (!chave) throw new AsaasError("Asaas nao configurado (ASAAS_API_KEY).", { code: "ASAAS_NOT_CONFIGURED" });
    const qs = query ? new URLSearchParams(Object.entries(limpo(query, Object.keys(query))).map(([k, v]) => [k, String(v)])).toString() : "";
    let res;
    try {
      res = await fetchImpl(`${base}${caminho}${qs ? `?${qs}` : ""}`, {
        method: metodo,
        headers: {
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
          access_token: chave,
          "User-Agent": USER_AGENT,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const tempo = /** @type {any} */ (e)?.name === "TimeoutError";
      throw new AsaasError(tempo ? "Asaas nao respondeu a tempo." : "Falha de rede ao falar com o Asaas.", {
        code: tempo ? "ASAAS_TIMEOUT" : "ASAAS_NETWORK",
      });
    }
    // O corpo tambem pode travar ou cair depois do cabecalho: o tempo esgotado aqui tambem e AsaasError.
    let texto;
    try {
      texto = await res.text();
    } catch (e) {
      const tempo = /** @type {any} */ (e)?.name === "TimeoutError" || /** @type {any} */ (e)?.name === "AbortError";
      throw new AsaasError(tempo ? "Asaas nao respondeu a tempo." : "Falha de rede ao ler a resposta do Asaas.", {
        status: res.status,
        code: tempo ? "ASAAS_TIMEOUT" : "ASAAS_NETWORK",
      });
    }
    let json = {};
    let jsonOk = true;
    try {
      json = texto ? JSON.parse(texto) : {};
    } catch {
      json = {};
      jsonOk = false;
    }
    if (res.ok && (!jsonOk || !json || typeof json !== "object")) {
      // 200 com HTML (proxy, pagina de erro) nao e sucesso.
      throw new AsaasError("Resposta do Asaas fora do formato esperado.", { status: res.status, code: "ASAAS_INVALID_RESPONSE" });
    }
    if (!res.ok) {
      const errors = Array.isArray(json.errors) ? json.errors.map((x) => ({ code: String(x?.code || ""), description: String(x?.description || "") })) : [];
      const desc = errors.map((x) => [x.code, x.description].filter(Boolean).join(": ")).join("; ");
      throw new AsaasError(`Asaas respondeu ${res.status}${desc ? `: ${desc.slice(0, 500)}` : ""}`, {
        status: res.status,
        code: res.status === 401 ? "ASAAS_UNAUTHORIZED" : res.status === 404 ? "ASAAS_NOT_FOUND" : errors[0]?.code || `ASAAS_HTTP_${res.status}`,
        errors,
      });
    }
    return json;
  }

  /** GET de lista do Asaas com paginacao normalizada (limite de 100). */
  async function listar(caminho, f, filtros) {
    const limit = Math.min(100, Math.max(1, Number.isInteger(f.limit) ? f.limit : 100));
    const offset = Math.max(0, Number.isInteger(f.offset) ? f.offset : 0);
    const r = await chamar("GET", caminho, { query: { ...limpo(f, filtros), offset, limit } });
    return {
      ...r,
      data: Array.isArray(r.data) ? r.data : [],
      hasMore: Boolean(r.hasMore),
      totalCount: Number(r.totalCount || 0),
      limit: Number(r.limit ?? limit),
      offset: Number(r.offset ?? offset),
    };
  }

  return {
    ambiente: amb,
    baseUrl: base,

    /**
     * Cliente (pagador) da conta. `externalReference` = id da conta.
     * @param {{name: string, email?: string, cpfCnpj?: string, mobilePhone?: string, externalReference?: string}} c
     */
    async createCustomer(c) {
      if (!c || !String(c.name || "").trim()) throw new AsaasError("Nome do cliente obrigatorio.", { code: "INVALID_CUSTOMER" });
      const corpo = limpo({ ...c, name: String(c.name).trim(), notificationDisabled: c.notificationDisabled }, [
        "name",
        "email",
        "cpfCnpj",
        "mobilePhone",
        "phone",
        "externalReference",
        "notificationDisabled",
      ]);
      return exigirIdNaResposta(await chamar("POST", "/customers", { body: corpo }));
    },

    /**
     * Assinatura recorrente. Padrao billingType UNDEFINED (o cliente escolhe na fatura).
     * @param {{customer: string, valueCents: number, nextDueDate: string, cycle?: string, description?: string,
     *   externalReference?: string, billingType?: string, callback?: {successUrl: string, autoRedirect?: boolean}}} s
     */
    async createSubscription(s) {
      exigirId(s?.customer, "Cliente");
      if (!DATA.test(String(s.nextDueDate || ""))) throw new AsaasError("nextDueDate no formato AAAA-MM-DD.", { code: "INVALID_DATE" });
      const cycle = s.cycle || "MONTHLY";
      if (!CICLOS.includes(cycle)) throw new AsaasError("Ciclo invalido.", { code: "INVALID_CYCLE" });
      const billingType = s.billingType || "UNDEFINED";
      if (!TIPOS_COBRANCA.includes(billingType)) throw new AsaasError("Forma de cobranca invalida.", { code: "INVALID_BILLING_TYPE" });
      const corpo = limpo(
        {
          customer: s.customer,
          billingType,
          value: centavosParaReais(s.valueCents),
          nextDueDate: s.nextDueDate,
          cycle,
          description: s.description ? String(s.description).slice(0, 500) : undefined,
          externalReference: s.externalReference,
          callback: s.callback,
        },
        ["customer", "billingType", "value", "nextDueDate", "cycle", "description", "externalReference", "callback"],
      );
      return exigirIdNaResposta(await chamar("POST", "/subscriptions", { body: corpo }));
    },

    /**
     * Troca de plano: novo valor/ciclo/descricao. `updatePendingPayments` aplica o valor novo
     * tambem as faturas ja geradas e ainda nao pagas.
     * @param {string} id
     * @param {{valueCents?: number, cycle?: string, description?: string, nextDueDate?: string,
     *   billingType?: string, updatePendingPayments?: boolean, externalReference?: string}} s
     */
    async updateSubscription(id, s = {}) {
      const caminho = `/subscriptions/${exigirId(id, "Assinatura")}`;
      if (s.cycle !== undefined && !CICLOS.includes(s.cycle)) throw new AsaasError("Ciclo invalido.", { code: "INVALID_CYCLE" });
      if (s.nextDueDate !== undefined && !DATA.test(String(s.nextDueDate))) throw new AsaasError("nextDueDate no formato AAAA-MM-DD.", { code: "INVALID_DATE" });
      if (s.billingType !== undefined && !TIPOS_COBRANCA.includes(s.billingType)) {
        throw new AsaasError("Forma de cobranca invalida.", { code: "INVALID_BILLING_TYPE" });
      }
      const corpo = limpo(
        { ...s, value: s.valueCents === undefined ? undefined : centavosParaReais(s.valueCents) },
        ["value", "cycle", "description", "nextDueDate", "billingType", "updatePendingPayments", "externalReference"],
      );
      if (!Object.keys(corpo).length) throw new AsaasError("Nada para atualizar.", { code: "EMPTY_UPDATE" });
      return exigirIdNaResposta(await chamar("PUT", caminho, { body: corpo }));
    },

    /**
     * Uma assinatura (reconciliacao, revisao M8 I-4): `status` ACTIVE/INACTIVE/EXPIRED e `deleted`.
     * @param {string} id
     */
    async getSubscription(id) {
      return chamar("GET", `/subscriptions/${exigirId(id, "Assinatura")}`);
    },

    /** Cancela (remove) a assinatura. O Asaas devolve {deleted: true, id}. */
    async cancelSubscription(id) {
      return chamar("DELETE", `/subscriptions/${exigirId(id, "Assinatura")}`);
    },

    /**
     * Clientes, para achar o da conta antes de criar outro (revisao M7b, I3). Filtros do Asaas:
     * externalReference, cpfCnpj, email, offset, limit.
     * @param {{externalReference?: string, cpfCnpj?: string, email?: string, offset?: number, limit?: number}} [f]
     */
    async listCustomers(f = {}) {
      return listar("/customers", f, ["externalReference", "cpfCnpj", "email"]);
    },

    /**
     * Assinaturas, para adotar a que um checkout interrompido ja criou (revisao M7b, I3).
     * Filtros do Asaas: customer, externalReference, status, offset, limit.
     * @param {{customer?: string, externalReference?: string, status?: string, offset?: number, limit?: number}} [f]
     */
    async listSubscriptions(f = {}) {
      if (f.customer !== undefined) exigirId(f.customer, "Cliente");
      return listar("/subscriptions", f, ["customer", "externalReference", "status"]);
    },

    /**
     * Cobrancas (faturas), para a reconciliacao (M7-T7). Filtros do Asaas: subscription,
     * customer, status, externalReference, offset, limit (ate 100).
     * @param {{subscription?: string, customer?: string, status?: string, externalReference?: string, offset?: number, limit?: number}} [f]
     * @returns {Promise<{object?: string, hasMore: boolean, totalCount: number, limit: number, offset: number, data: any[]}>}
     */
    async listPayments(f = {}) {
      if (f.subscription !== undefined) exigirId(f.subscription, "Assinatura");
      if (f.customer !== undefined) exigirId(f.customer, "Cliente");
      const limit = Math.min(100, Math.max(1, Number.isInteger(f.limit) ? f.limit : 100));
      const offset = Math.max(0, Number.isInteger(f.offset) ? f.offset : 0);
      const r = await chamar("GET", "/payments", { query: { ...limpo(f, ["subscription", "customer", "status", "externalReference"]), offset, limit } });
      return {
        ...r,
        data: Array.isArray(r.data) ? r.data : [],
        hasMore: Boolean(r.hasMore),
        totalCount: Number(r.totalCount || 0),
        limit: Number(r.limit ?? limit),
        offset: Number(r.offset ?? offset),
      };
    },
  };
}

/** O Asaas esta configurado neste ambiente? (a tela de assinatura so oferece pagar se estiver) */
export function asaasConfigurado(env = process.env) {
  return Boolean(env.ASAAS_API_KEY) && AMBIENTES.includes(ambienteDoEnv(env));
}
