// Evolution API v2 falsa (M5): servidor HTTP local com as rotas e as respostas que a v2.3.8 real
// devolveu (conferidas contra o container do profile `whatsapp`): apikey no header, 401/403/404
// com `response.message`, createInstance com o primeiro QR, connect/connectionState/logout/delete,
// sendText/sendMedia (instancia desconectada: 500, como a real depois de segurar a requisicao).
// `emitir()` manda um evento ao webhook da instancia, no formato real (event, instance, data...).
import http from "node:http";

export const API_KEY_FALSA = "chave-evolution-de-teste";
export const QR_FALSO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * @param {{ apiKey?: string }} [opts]
 */
export async function criarEvolutionFalsa({ apiKey = API_KEY_FALSA } = {}) {
  /** @type {Map<string, { state: string, webhook: string|null, qr: number }>} */
  const instancias = new Map();
  /** @type {Array<{ method: string, path: string, body: any, t: number }>} */
  const chamadas = [];
  /** @type {Array<{ instancia: string, number: string, text?: string, media?: any, t: number }>} */
  const enviados = [];
  // atrasoConnectMs: create/webhook/connect demoram (connects simultâneos, revisão do M5a I-4).
  // falharSetWebhook: o /webhook/set responde 500 (revisão da M5b, I-1).
  const ctl = { falhasDeEnvio: 0, atrasoEnvioMs: 0, atrasoConnectMs: 0, falharSetWebhook: false, seq: 0 };

  const responder = (res, status, json) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(json));
  };
  const naoExiste = (res, nome) => responder(res, 404, { status: 404, error: "Not Found", response: { message: [`The "${nome}" instance does not exist`] } });
  const qr = (i, nome) => ({ pairingCode: null, code: `2@falso-${nome}-${++i.qr}`, base64: QR_FALSO, count: i.qr });

  const server = http.createServer((req, res) => {
    let txt = "";
    req.on("data", (c) => (txt += c));
    req.on("end", async () => {
      const url = new URL(req.url || "/", "http://x");
      let body = null;
      try {
        body = txt ? JSON.parse(txt) : null;
      } catch {}
      chamadas.push({ method: req.method || "", path: url.pathname, body, t: Date.now() });
      if (req.headers.apikey !== apiKey) return responder(res, 401, { status: 401, error: "Unauthorized", response: { message: "Unauthorized" } });
      if (ctl.atrasoConnectMs && /^\/(instance\/create|instance\/connect|webhook\/set)/.test(url.pathname)) await new Promise((r) => setTimeout(r, ctl.atrasoConnectMs));
      const [, a, b, nome] = url.pathname.split("/").map(decodeURIComponent);
      const rota = `${req.method} /${a}/${b}`;
      const i = nome ? instancias.get(nome) : null;

      if (rota === "POST /instance/create") {
        const n = String(body?.instanceName || "");
        if (instancias.has(n)) return responder(res, 403, { status: 403, error: "Forbidden", response: { message: [`This name "${n}" is already in use.`] } });
        const nova = { state: "connecting", webhook: body?.webhook?.url || null, qr: 0 };
        instancias.set(n, nova);
        return responder(res, 201, {
          instance: { instanceName: n, instanceId: `id-${n}`, integration: "WHATSAPP-BAILEYS", status: "connecting" },
          hash: "HASH-FALSO",
          webhook: { webhookUrl: nova.webhook, webhookByEvents: false, webhookBase64: true },
          qrcode: qr(nova, n),
        });
      }
      if (rota === "DELETE /instance/delete") {
        instancias.delete(nome);
        return responder(res, 200, { status: "SUCCESS", error: false, response: { message: "Instance deleted" } });
      }
      if (!i) return naoExiste(res, nome);
      if (rota === "POST /webhook/set") {
        if (ctl.falharSetWebhook) return responder(res, 500, { status: 500, error: "Internal Server Error", response: { message: "falha simulada" } });
        i.webhook = body?.webhook?.url || null;
        return responder(res, 201, { url: i.webhook, enabled: true, events: body?.webhook?.events || [], webhookByEvents: false, webhookBase64: true });
      }
      if (rota === "GET /instance/connect") {
        if (i.state === "open") return responder(res, 200, { instance: { instanceName: nome, state: "open" } });
        return responder(res, 200, qr(i, nome));
      }
      if (rota === "GET /instance/connectionState") return responder(res, 200, { instance: { instanceName: nome, state: i.state } });
      if (rota === "DELETE /instance/logout") {
        i.state = "close";
        return responder(res, 200, { status: "SUCCESS", error: false, response: { message: "Instance logged out" } });
      }
      if (rota === "POST /message/sendText" || rota === "POST /message/sendMedia") {
        if (ctl.atrasoEnvioMs) await new Promise((r) => setTimeout(r, ctl.atrasoEnvioMs));
        if (i.state !== "open") return responder(res, 500, { status: 500, error: "Internal Server Error", response: { message: "Cannot read properties of undefined (reading 'find')" } });
        if (ctl.falhasDeEnvio > 0) {
          ctl.falhasDeEnvio -= 1;
          return responder(res, 500, { status: 500, error: "Internal Server Error", response: { message: "falha simulada" } });
        }
        const id = `3EB0FALSO${String(++ctl.seq).padStart(6, "0")}`;
        enviados.push({ instancia: nome, number: body?.number, ...(b === "sendText" ? { text: body?.text } : { media: body }), t: Date.now() });
        return responder(res, 201, {
          key: { remoteJid: `${body?.number}@s.whatsapp.net`, fromMe: true, id },
          message: b === "sendText" ? { conversation: body?.text } : {},
          messageTimestamp: Math.floor(Date.now() / 1000),
          status: "PENDING",
        });
      }
      return responder(res, 404, { status: 404, error: "Not Found", response: { message: ["Cannot " + req.method + " " + url.pathname] } });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  const porta = /** @type {any} */ (server.address()).port;

  return {
    url: `http://127.0.0.1:${porta}`,
    apiKey,
    instancias,
    chamadas,
    enviados,
    ctl,
    /** A pessoa leu o QR: a instancia abre. */
    abrir(nome) {
      const i = instancias.get(nome);
      if (i) i.state = "open";
    },
    /** Manda um evento ao webhook da instancia (formato real da v2). */
    async emitir(nome, event, data) {
      const i = instancias.get(nome);
      if (!i?.webhook) throw new Error(`instancia ${nome} sem webhook`);
      return fetch(i.webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event, instance: nome, data, destination: i.webhook, date_time: new Date().toISOString(), server_url: `http://127.0.0.1:${porta}`, apikey: null }),
      });
    },
    fechar: () => new Promise((r) => server.close(() => r(undefined))),
  };
}
