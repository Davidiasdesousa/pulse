/*
 * WhatsApp gerenciado (M5-T2/T3): provedor `evolution_managed`. A Evolution e da plataforma
 * (PULSO_EVOLUTION_URL/PULSO_EVOLUTION_API_KEY); a clinica nao preenche nada, so le o QR. Uma
 * instancia `pulso_<clinicId>` por clinica, com webhook proprio:
 *   <base>/api/public/whatsapp/<clinicId>/webhook?token=<token da clinica>
 * O token e segredo: o banco guarda so o sha256 (managed_token_hash) e a conferencia e em tempo
 * constante. Um token novo a cada "Conectar".
 *
 * Aqui: provedores permitidos, token, normalizacao dos eventos do webhook (sem banco) e o estado
 * da conexao no banco (wa_connections.managed_*). A conversa com a Evolution (rede) acontece
 * sempre fora de tx.
 */
import crypto from "node:crypto";

export const MANAGED = "evolution_managed";

/**
 * Provedores que a clinica ve e pode ativar. `PULSO_WA_PROVIDERS` (lista) manda; sem ela, com
 * `PULSO_SAAS=1`: `evolution_managed,meta`; instalacao propria: todos, e o gerenciado so se a
 * Evolution da plataforma estiver configurada (`temEvolution`). Com `PULSO_SAAS=1` o `baileys`
 * nunca entra, nem se a lista pedir (M5-T5).
 *
 * @param {string[]} todos
 * @param {{ env?: Record<string, string|undefined>, temEvolution?: boolean }} [opts]
 * @returns {Set<string>}
 */
export function provedoresPermitidos(todos, { env = process.env, temEvolution = false } = {}) {
  const lista = String(env.PULSO_WA_PROVIDERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // M5-T5: no SaaS o Baileys (sessao em memoria e em disco, uma por processo) nao existe, nem
  // pela lista.
  if (env.PULSO_SAAS === "1") {
    const saas = lista.length ? lista.filter((p) => todos.includes(p)) : [MANAGED, "meta"];
    return new Set(saas.filter((p) => p !== "baileys"));
  }
  if (lista.length) return new Set(lista.filter((p) => todos.includes(p)));
  return new Set(todos.filter((p) => p !== MANAGED || temEvolution));
}

export const novoToken = () => "pevo_" + crypto.randomBytes(24).toString("base64url");
export const hashDoToken = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

/** O token recebido bate com o hash guardado? Compara os dois sha256 em tempo constante. */
export function tokenConfere(recebido, hash) {
  if (!recebido || !/^[0-9a-f]{64}$/.test(String(hash || ""))) return false;
  const a = Buffer.from(hashDoToken(recebido), "hex");
  const b = Buffer.from(String(hash), "hex");
  return crypto.timingSafeEqual(a, b);
}

/** QR guardado ha mais que isto e velho (a Evolution troca o QR a cada ~20-40 s). */
export const QR_VALIDADE_MS = 45_000;

// ---------------------------------------------------------------------------
// Normalizacao dos eventos do webhook da Evolution v2 (M5-T3)
// ---------------------------------------------------------------------------

const digitos = (v) => String(v || "").replace(/\D/g, "");
const NAO_CONVERSA = /@g\.us$|@broadcast$|@newsletter$/i;

/** `messages.upsert`, `MESSAGES_UPSERT` -> `messages.upsert` */
export const nomeDoEvento = (e) => String(e || "").trim().toLowerCase().replace(/_/g, ".");

/**
 * Um item de `messages.upsert` -> mensagem normalizada, ou null (grupo, status, sem conteudo).
 * Mensagem nossa feita no celular (`fromMe`) volta com `doCelular: true` (so texto).
 *
 * @returns {null | { phone: string, name: string, text: string, waId: string|null, jid: string, ts: any, doCelular?: boolean,
 *   midia?: { kind: 'image'|'audio'|'document', mimetype: string, base64: string|null, fileName?: string, caption?: string, size?: number } }}
 */
export function normalizarMensagemEvolution(d) {
  if (!d || typeof d !== "object") return null;
  const key = d.key || {};
  const jid = String(key.remoteJid || "");
  if (!jid || NAO_CONVERSA.test(jid) || jid === "status@broadcast") return null;
  // Contas novas chegam como @lid: o numero vem em senderPn / remoteJidAlt. Revisao do M5a (menor
  // 2): no `fromMe` quem mandou somos nos (senderPn seria o numero da clinica); o do paciente e o
  // remoteJidAlt. Sem ele, a mensagem segue so com o jid e quem grava acha o contato pelo jid.
  const lid = jid.endsWith("@lid");
  const pnJid = !lid ? jid : key.fromMe ? String(key.remoteJidAlt || "") : String(key.senderPn || key.remoteJidAlt || d.senderPn || "");
  const phone = digitos(pnJid.replace(/[:@].*$/, ""));
  if (!phone && !(lid && key.fromMe)) return null;
  const msg = d.message || {};
  const doc = msg.documentMessage || msg.documentWithCaptionMessage?.message?.documentMessage || null;
  const texto =
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.buttonsResponseMessage?.selectedDisplayText ||
    msg.listResponseMessage?.title ||
    msg.templateButtonReplyMessage?.selectedDisplayText ||
    "";
  const base = { phone, name: String(d.pushName || ""), waId: key.id ? String(key.id) : null, jid, ts: d.messageTimestamp ?? null };
  if (key.fromMe) {
    return texto.trim() ? { ...base, text: String(texto), doCelular: true } : null;
  }
  const parte = msg.imageMessage || msg.audioMessage || doc;
  if (parte) {
    const kind = msg.imageMessage ? "image" : msg.audioMessage ? "audio" : "document";
    const caption = String(parte.caption || "").trim();
    // webhook com base64 ligado: a midia vem em data.message.base64 (v2).
    const b64 = typeof msg.base64 === "string" && msg.base64 ? msg.base64 : typeof d.base64 === "string" && d.base64 ? d.base64 : null;
    return {
      ...base,
      text: caption,
      midia: {
        kind,
        mimetype: String(parte.mimetype || "").split(";")[0].trim(),
        base64: b64,
        ...(doc && kind === "document" ? { fileName: String(doc.fileName || doc.title || "").slice(0, 160) } : {}),
        ...(caption ? { caption } : {}),
        size: Number(parte.fileLength?.low ?? parte.fileLength ?? 0) || 0,
      },
    };
  }
  if (msg.videoMessage || msg.stickerMessage) {
    return { ...base, text: msg.videoMessage?.caption || (msg.videoMessage ? "🎬 Vídeo (veja no celular)" : "🖼️ Figurinha") };
  }
  return texto.trim() ? { ...base, text: String(texto) } : null;
}

/**
 * Evento do webhook da Evolution -> o que o Pulso faz com ele (sem banco, sem rede):
 *   { tipo: 'mensagens', messages: [...] }                     MESSAGES_UPSERT
 *   { tipo: 'conexao', state, statusReason, user }             CONNECTION_UPDATE
 *   { tipo: 'qr', base64, pairingCode }                        QRCODE_UPDATED
 *   null                                                       qualquer outro
 */
export function parseEvolutionEvent(body) {
  if (!body || typeof body !== "object" || typeof body.event !== "string") return null;
  const ev = nomeDoEvento(body.event);
  const data = body.data;
  if (ev === "messages.upsert") {
    const itens = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : [data];
    const messages = itens.map(normalizarMensagemEvolution).filter(Boolean);
    return { tipo: "mensagens", messages };
  }
  if (ev === "connection.update") {
    const state = ["open", "close", "connecting"].includes(String(data?.state)) ? String(data.state) : null;
    if (!state) return null;
    const user = state === "open" && data?.wuid ? { id: String(data.wuid), name: String(data.profileName || "WhatsApp conectado").slice(0, 120) } : null;
    return { tipo: "conexao", state, statusReason: Number(data?.statusReason) || null, user };
  }
  if (ev === "qrcode.updated") {
    const base64 = String(data?.qrcode?.base64 || "");
    if (!base64.startsWith("data:image/")) return null;
    return { tipo: "qr", base64, pairingCode: data?.qrcode?.pairingCode || null };
  }
  return null;
}

/** Motivo de queda (statusReason do Baileys) em texto para a tela. */
export function motivoDaQueda(statusReason) {
  if (statusReason === 401) return "Sessão desconectada no celular. Clique em Conectar e leia o QR de novo.";
  if (statusReason === 403) return "O WhatsApp recusou este número (possível bloqueio). Veja o runbook de banimento.";
  if (statusReason === 440) return "O número foi conectado em outro lugar. Clique em Conectar para voltar.";
  if (statusReason) return `Conexão interrompida (código ${statusReason}).`;
  return null;
}
