import express from "express";
import { createActiveClinicMiddleware, createRequireAuth } from "./auth.mjs";
import { conversationScope } from "./atendimento.mjs";
import { recordRecoveryAction, vinculoForaDaClinica } from "./routes-growth.mjs";
import { generatePixPayload, makePixTxid } from "./pix.mjs";
import { audit, origemDoPainel } from "./security.mjs";
import { publicOriginFor } from "./origens.mjs";
import { bloqueioEmailNaoVerificado } from "./contas.mjs";
import { MEDIA_FILE_RE, parseWebhookMessages } from "./whatsapp.mjs";
import { pipeToResponse } from "./storage/index.mjs";
import { QUEUES } from "./jobs/boss.mjs";
import { MANAGED, parseEvolutionEvent, tokenConfere } from "./wa/evolution-managed.mjs";
import { nomeDaInstancia } from "./wa/evolution-client.mjs";

/** Campos fixos da acao do Radar registrada pelo envio na conversa. */
const ACAO_RECUPERACAO = { status: "contacted", channel: "whatsapp", notes: "Enviado pela conversa do Bio Leitura" };

function sendError(res, err, fallback = "Erro no WhatsApp.") {
  const status = Number(err?.status) || 500;
  return res.status(status).json({ error: status >= 500 ? fallback : err.message, code: err?.code || "WHATSAPP_ERROR" });
}

function formatContact(c) {
  return {
    id: c.id,
    phone: c.phone,
    name: c.name,
    patientId: c.patient_id || null,
    patientName: c.patient_name || null,
    unreadCount: Number(c.unread_count || 0),
    aiPausedUntil: c.ai_paused_until && Date.parse(c.ai_paused_until) > Date.now() ? c.ai_paused_until : null,
    needsHuman: Boolean(c.needs_human),
    aiError: c.ai_error || null,
    status: c.conv_status === "resolved" ? "resolved" : "open",
    resolvedAt: c.resolved_at || null,
    assignedUserId: c.assigned_user_id || null,
    assignedName: c.assigned_name || null,
    departmentId: c.department_id || null,
    departmentName: c.department_name || null,
    departmentColor: c.department_color || null,
    assignedAgentId: c.assigned_agent_id || null,
    assignedAgentName: c.agent_name || null,
    // De quem e a vez: 'clinic' = paciente esperando resposta; 'patient' = clinica ja respondeu.
    turn: c.last_direction === "in" ? "clinic" : c.last_direction === "out" ? "patient" : null,
    waitingSince: c.last_direction === "in" ? c.waiting_since || null : null,
    lastMessageAt: c.last_message_at,
    lastPreview: c.last_preview || "",
    createdAt: c.created_at,
  };
}

function formatMessage(m) {
  let meta = {};
  try {
    meta = JSON.parse(m.meta_json || "{}");
  } catch {}
  const media = meta.media
    ? {
        kind: meta.media.kind,
        url: `/api/admin/whatsapp/media/${encodeURIComponent(meta.media.file)}`,
        mimetype: meta.media.mimetype || "",
        caption: meta.media.caption || "",
        fileName: meta.media.fileName || "",
      }
    : null;
  return {
    id: m.id,
    direction: m.direction,
    author: m.author || "",
    body: m.body,
    status: m.status,
    error: m.error || null,
    createdAt: m.created_at,
    media,
    pix: meta.pix || null,
    fromPhone: Boolean(meta.fromPhone),
    ai: Boolean(meta.ai),
    rule: meta.rule || null,
    eventKind: meta.kind || null,
    agentName: meta.agentName || null,
  };
}

// Webhooks do WhatsApp chegam na API (o app); os links do paciente usam publicOriginFor (M8-T4).
const baseOrigin = (req) => origemDoPainel(req);
/**
 * Origem que a Evolution usa para chamar o webhook (M5): PULSO_EVOLUTION_WEBHOOK_BASE, depois
 * PULSO_PUBLIC_URL. Revisao do M5a (menor 4): em producao uma delas e obrigatoria (503 sem elas);
 * o Host do pedido nunca vira o endereco do webhook la (um Host forjado mandaria os eventos da
 * clinica para outro lugar). Fora de producao (dev), cai na origem do painel.
 * @param {any} req
 * @param {Record<string, string|undefined>} [env]
 */
export function webhookBase(req, env = process.env) {
  const explicita = String(env.PULSO_EVOLUTION_WEBHOOK_BASE || "").trim() || String(env.PULSO_PUBLIC_URL || "").trim();
  if (explicita) return explicita;
  if (env.NODE_ENV === "production") {
    throw Object.assign(new Error("Endereço do webhook não configurado (PULSO_EVOLUTION_WEBHOOK_BASE ou PULSO_PUBLIC_URL)."), { status: 503, code: "WA_WEBHOOK_BASE_MISSING" });
  }
  return baseOrigin(req);
}

/** /api/admin/whatsapp — Conversas e Conexoes da clinica ativa. */
const CONTACT_SELECT = `
  SELECT c.*, p.name AS patient_name, u.name AS assigned_name, d.name AS department_name, d.color AS department_color, ag.name AS agent_name,
    (SELECT m.direction FROM wa_messages m WHERE m.contact_id = c.id AND m.direction IN ('in', 'out')
      ORDER BY m.created_at DESC, m.seq DESC LIMIT 1) AS last_direction,
    (SELECT MIN(m.created_at) FROM wa_messages m WHERE m.contact_id = c.id AND m.direction = 'in'
      AND m.created_at > COALESCE((SELECT MAX(o.created_at) FROM wa_messages o WHERE o.contact_id = c.id AND o.direction = 'out'), '')
    ) AS waiting_since
  FROM wa_contacts c
  LEFT JOIN patients p ON p.id = c.patient_id AND p.clinic_id = c.clinic_id
  LEFT JOIN users u ON u.id = c.assigned_user_id
  LEFT JOIN wa_departments d ON d.id = c.department_id AND d.clinic_id = c.clinic_id
  LEFT JOIN wa_ai_agents ag ON ag.id = c.assigned_agent_id AND ag.clinic_id = c.clinic_id`;

export function createWhatsAppAdminRouter(db, wa, ai, team) {
  // Revisao do M5a (menor 7): mensagem do Radar que foi pela fila wa.send conta como contato
  // quando o envio confirma.
  wa.setHooks({
    onEnviada: async ({ clinicId, meta }) => {
      if (!meta?.recoveryAction) return;
      const clinic = await db.one("SELECT * FROM clinics WHERE id = ?", [clinicId]);
      if (clinic) await recordRecoveryAction(db, clinic, { ...meta.recoveryAction, ...ACAO_RECUPERACAO });
    },
  });
  const router = express.Router();
  router.use(createRequireAuth(db));
  router.use(createActiveClinicMiddleware(db));

  // Conversa da clinica ativa que esta pessoa pode ver (setor). Fora do alcance = "nao existe".
  const getContact = async (req, id = req.params.id) => {
    const scope = conversationScope(req);
    return await db.one(`SELECT * FROM wa_contacts c WHERE c.id = ? AND c.clinic_id = ? AND ${scope.sql}`, [id, req.clinic.id, ...scope.params]);
  };
  const notFound = (res) => res.status(404).json({ error: "Conversa não encontrada.", code: "NOT_FOUND" });
  const seesAll = (req) => Boolean(req.clinicAccesses?.has("gestao"));
  // Equipe + o que esta pessoa alcanca (a tela usa para montar a barra de setores).
  const teamFor = async (req) => {
    const t = await team.getTeam(req.clinic.id, req.user.id);
    const all = seesAll(req);
    const visibleDepartmentIds = t.departments
      .filter((d) => all || !d.memberIds.length || d.memberIds.includes(req.user.id))
      .map((d) => d.id);
    return {
      ...t,
      canManage: !req.verComo && (all || t.canManage),
      seesAll: all,
      me: { ...t.me, departmentIds: t.departments.filter((d) => d.memberIds.includes(req.user.id)).map((d) => d.id) },
      visibleDepartmentIds,
    };
  };
  const fullContact = (id) => db.one(`${CONTACT_SELECT} WHERE c.id = ?`, [id]);
  // Configuração da clínica: dono, administrador ou quem é da equipe Gestão.
  const requireManager = async (req, res) => {
    if (!req.verComo && (req.clinicAccesses?.has("gestao") || (await team.getTeam(req.clinic.id, req.user.id)).canManage)) return true;
    res.status(403).json({ error: "Só o dono ou um administrador da clínica pode mudar isso.", code: "FORBIDDEN" });
    return false;
  };

  // ---------------- Equipe (multiatendimento) ----------------

  router.get("/team", async (req, res) => res.json(await teamFor(req)));

  router.put("/team/me", async (req, res) => {
    await team.setAvailable(req.clinic.id, req.user.id, Boolean(req.body?.available));
    res.json(await teamFor(req));
  });

  router.put("/team/settings", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    const out = await team.saveSettings(req.clinic.id, req.body || {});
    await audit(db, req, "team.settings_saved", { meta: { autoAssign: out.autoAssign, signature: out.signature } });
    res.json(out);
  });

  router.post("/team/members", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    const bloqueio = await bloqueioEmailNaoVerificado(db, req.clinic);
    if (bloqueio) return res.status(bloqueio[0]).json(bloqueio[1]);
    try {
      const role = req.body?.role === "admin" ? "admin" : "atendente";
      // Mesma regra da tela de equipe: só o dono dá (ou tira) acesso de gestão.
      if (role === "admin" && req.clinicRole !== "owner") {
        return res.status(403).json({ error: "Só o dono da clínica cria alguém da gestão.", code: "OWNER_ONLY" });
      }
      const user = await team.addMember(req.clinic.id, { ...(req.body || {}), role });
      await audit(db, req, "team.member_added", { meta: { userId: user.id, role } });
      res.status(201).json(await teamFor(req));
    } catch (err) {
      sendError(res, err, "Não foi possível adicionar.");
    }
  });

  router.delete("/team/members/:userId", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      const alvo = await db.one("SELECT role FROM clinic_members WHERE clinic_id = ? AND user_id = ?", [req.clinic.id, String(req.params.userId)]);
      if (alvo?.role === "admin" && req.clinicRole !== "owner") {
        return res.status(403).json({ error: "Só o dono da clínica tira alguém da gestão.", code: "OWNER_ONLY" });
      }
      await team.removeMember(req.clinic.id, String(req.params.userId), req.user.id);
      await audit(db, req, "team.member_removed", { meta: { userId: req.params.userId } });
      res.json(await teamFor(req));
    } catch (err) {
      sendError(res, err, "Não foi possível remover.");
    }
  });

  router.post("/departments", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      await team.saveDepartment(req.clinic.id, { ...(req.body || {}), id: undefined });
      res.status(201).json(await teamFor(req));
    } catch (err) {
      sendError(res, err, "Não foi possível salvar o setor.");
    }
  });

  router.put("/departments/:depId", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      await team.saveDepartment(req.clinic.id, { ...(req.body || {}), id: String(req.params.depId) });
      res.json(await teamFor(req));
    } catch (err) {
      sendError(res, err, "Não foi possível salvar o setor.");
    }
  });

  router.delete("/departments/:depId", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      await team.deleteDepartment(req.clinic.id, String(req.params.depId));
      res.json(await teamFor(req));
    } catch (err) {
      sendError(res, err, "Não foi possível excluir o setor.");
    }
  });

  // ---------------- Agentes de IA ----------------

  router.post("/agents", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      const agent = await ai.saveAgent(req.clinic.id, { ...(req.body || {}), id: undefined });
      await audit(db, req, "ai.agent_created", { meta: { agentId: agent.id } });
      res.status(201).json(await teamFor(req));
    } catch (err) {
      sendError(res, err, "Não foi possível salvar o agente.");
    }
  });

  router.put("/agents/:agentId", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      await ai.saveAgent(req.clinic.id, { ...(req.body || {}), id: String(req.params.agentId) });
      await audit(db, req, "ai.agent_saved", { meta: { agentId: req.params.agentId } });
      res.json(await teamFor(req));
    } catch (err) {
      sendError(res, err, "Não foi possível salvar o agente.");
    }
  });

  router.delete("/agents/:agentId", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      await ai.deleteAgent(req.clinic.id, String(req.params.agentId));
      await audit(db, req, "ai.agent_deleted", { meta: { agentId: req.params.agentId } });
      res.json(await teamFor(req));
    } catch (err) {
      sendError(res, err, "Não foi possível excluir o agente.");
    }
  });

  // ---------------- Conexoes ----------------

  router.get("/status", async (req, res) => res.json(await wa.getStatus(req.clinic.id)));

  // ---------------- IA ----------------

  router.get("/ai", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    await ai.rememberPublicBaseUrl(req.clinic.id, await publicOriginFor(db, req.clinic, { req }));
    res.json({
      provider: await ai.getPublicProviderConfig(req.clinic.id),
      settings: await ai.lerSettings(req.clinic.id),
      repliesToday: await ai.repliesToday(req.clinic.id),
      agents: await ai.listAgents(req.clinic.id),
      gastos: await ai.gastos(req.clinic.id),
      modeloPadrao: await ai.lerProviderModel(req.clinic.id),
      catalogo: await ai.catalogo(req.clinic.id),
    });
  });

  /** Gasto com IA (Financeiro). */
  router.get("/ai/gastos", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    res.json(await ai.gastos(req.clinic.id));
  });

  router.put("/ai/provider", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      const out = await ai.salvarProviderConfig(req.clinic.id, req.body || {});
      await audit(db, req, "ai.provider_saved", { meta: { provider: out.provider } });
      res.json(out);
    } catch (err) {
      sendError(res, err);
    }
  });

  router.put("/ai/settings", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    const out = await ai.salvarSettings(req.clinic.id, { ...(req.body || {}), publicBaseUrl: await publicOriginFor(db, req.clinic, { req }) });
    await audit(db, req, "ai.settings_saved", { meta: { autoReply: out.autoReply } });
    res.json(out);
  });

  router.post("/ai/test", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    res.json(await ai.testConnection(req.clinic.id));
  });

  router.get("/config", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    const conn = await wa.getConnection(req.clinic.id);
    res.json({
      ...(await wa.getPublicConfig(req.clinic.id)),
      webhook: {
        url: `${baseOrigin(req)}/api/public/whatsapp/${encodeURIComponent(req.clinic.id)}/webhook?token=${conn.webhook_token}`,
        metaUrl: `${baseOrigin(req)}/api/public/whatsapp/${encodeURIComponent(req.clinic.id)}/webhook`,
      },
    });
  });

  router.put("/config", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      const provider = String(req.body?.provider || "");
      const out = await wa.saveConfig(req.clinic.id, provider, req.body?.fields || {}, { accountId: req.clinic.account_id ?? null }); // M5-T6
      await audit(db, req, "whatsapp.config_saved", { meta: { provider } });
      res.json(out);
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post("/provider", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      const provider = String(req.body?.provider || "");
      if (provider !== "baileys") await wa.disconnect(req.clinic.id);
      await wa.setActiveProvider(req.clinic.id, provider);
      await audit(db, req, "whatsapp.provider_changed", { meta: { provider } });
      res.json(await wa.getStatus(req.clinic.id));
    } catch (err) {
      sendError(res, err);
    }
  });

  /**
   * Conectar. M5-T2: com o WhatsApp gerenciado (Evolution da plataforma) cria a instancia
   * `pulso_<clinica>` com o webhook e o token da clinica e devolve o primeiro QR; a tela acompanha
   * por GET /qr. Vai para o gerenciado quando pedido (`provider`), quando ja e o ativo ou quando o
   * QR do Baileys nao esta disponivel (SaaS). Senao, o Baileys de antes.
   */
  router.post("/connect", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      const pedido = String(req.body?.provider || "");
      const permitidos = wa.provedoresPermitidos();
      const ativo = (await wa.getConnection(req.clinic.id)).provider;
      const gerenciado = pedido ? pedido === MANAGED : ativo === MANAGED || (!permitidos.has("baileys") && permitidos.has(MANAGED));
      if (gerenciado) {
        // Limite de números do plano (M5-T6/M7-T3): dentro do connectManaged, na tx da conexão,
        // antes de criar a instância.
        const out = await wa.connectManaged(req.clinic.id, { webhookBase: webhookBase(req), accountId: req.clinic.account_id ?? null });
        await audit(db, req, "whatsapp.connect", { meta: { provider: MANAGED } });
        return res.json(out);
      }
      if (!permitidos.has("baileys")) return res.status(400).json({ error: "Esta forma de conexão não está disponível.", code: "PROVIDER_UNAVAILABLE" });
      await wa.setActiveProvider(req.clinic.id, "baileys");
      await wa.connect(req.clinic.id);
      await audit(db, req, "whatsapp.connect");
      return res.json(await wa.getStatus(req.clinic.id));
    } catch (err) {
      return sendError(res, err, "Não foi possível conectar.");
    }
  });

  // M5-T2: QR e status do WhatsApp gerenciado (a tela consulta a cada 3 s). Só a gestão: o QR
  // liga o número da clínica a um celular.
  router.get("/qr", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    try {
      return res.json(await wa.qrManaged(req.clinic.id));
    } catch (err) {
      return sendError(res, err);
    }
  });

  router.post("/disconnect", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    const wipe = Boolean(req.body?.wipe);
    try {
      if ((await wa.getConnection(req.clinic.id)).provider === MANAGED) {
        const out = await wa.disconnectManaged(req.clinic.id, { wipe });
        await audit(db, req, "whatsapp.disconnect", { meta: { wipe, provider: MANAGED } });
        return res.json(out);
      }
      await wa.disconnect(req.clinic.id, { wipe });
      await audit(db, req, "whatsapp.disconnect", { meta: { wipe } });
      return res.json(await wa.getStatus(req.clinic.id));
    } catch (err) {
      return sendError(res, err, "Não foi possível desconectar.");
    }
  });

  router.post("/webhook-token/rotate", async (req, res) => {
    if (!(await requireManager(req, res))) return;
    await wa.rotateWebhookToken(req.clinic.id);
    await audit(db, req, "whatsapp.webhook_token_rotated");
    res.json({ ok: true });
  });

  // ---------------- Conversas ----------------

  router.get("/conversations", async (req, res) => {
    const q = String(req.query.q || "").trim().toLowerCase().slice(0, 80);
    const like = `%${q.replace(/[%_]/g, "")}%`;
    const digits = q.replace(/\D/g, "");
    const scope = conversationScope(req);
    const rows = await db.all(
      `
        ${CONTACT_SELECT}
        WHERE c.clinic_id = ? AND ${scope.sql}
          AND (? = '' OR lower(c.name) LIKE ? OR lower(COALESCE(p.name, '')) LIKE ? OR (? != '' AND c.phone LIKE ?))
        ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
        LIMIT 300
      `,
      [req.clinic.id, ...scope.params, q, like, like, digits, `%${digits}%`],
    );
    const unreadTotal =
      (await db.one(`SELECT COALESCE(SUM(c.unread_count), 0) AS n FROM wa_contacts c WHERE c.clinic_id = ? AND ${scope.sql}`, [req.clinic.id, ...scope.params]))?.n || 0;
    res.json({ conversations: rows.map(formatContact), unreadTotal: Number(unreadTotal) });
  });

  router.post("/conversations", async (req, res) => {
    try {
      let phone = String(req.body?.phone || "");
      let name = String(req.body?.name || "");
      const patientId = req.body?.patientId ? String(req.body.patientId) : null;
      if (patientId) {
        const patient = await db.one("SELECT id, name, phone FROM patients WHERE id = ? AND clinic_id = ?", [patientId, req.clinic.id]);
        if (!patient) return res.status(404).json({ error: "Paciente não encontrado.", code: "NOT_FOUND" });
        phone = phone || patient.phone;
        name = name || patient.name;
      }
      const digits = phone.replace(/\D/g, "");
      if (digits.length < 10 || digits.length > 15) {
        return res.status(400).json({ error: "Informe o telefone com DDD.", code: "INVALID_PHONE" });
      }
      const normalized = digits.length <= 11 ? `55${digits}` : digits;
      const contact = await wa.upsertContact(req.clinic.id, { phone: normalized, name });
      if (patientId) await db.run("UPDATE wa_contacts SET patient_id = ? WHERE id = ?", [patientId, contact.id]);
      res.status(201).json({ conversation: formatContact(await fullContact(contact.id)) });
    } catch (err) {
      sendError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // Testar atendimento: a equipe escreve como se fosse o paciente e vê, sem
  // WhatsApp conectado, a IA responder sozinha, mandar para o setor certo e
  // chamar uma pessoa quando precisa. Nada sai para fora: é uma conversa de teste.
  // ---------------------------------------------------------------------------
  const TESTE_FONE = "5500000000000";
  const semAcento = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const INTENCOES = [
    { chave: "humano", re: /\b(atendente|humano|pessoa|alguem|falar com (a|o|uma|um)|reclama)/, setor: null },
    { chave: "pos", re: /\b(dor|doendo|inchad|sangr|febre|remedio|receita|resultado|exame|pos[- ]?consulta|curativo|ponto)/, setor: "pos" },
    { chave: "financeiro", re: /\b(pix|pagar|pagamento|boleto|valor|preco|quanto (custa|fica|e)|parcel|cartao|nota fiscal|recibo|reembolso)/, setor: "finan" },
    { chave: "agendamento", re: /\b(marcar|agendar|agenda|horario|consulta|remarcar|desmarcar|cancelar|vaga|amanha|semana)/, setor: "agend" },
  ];
  const acharSetor = async (clinicId, pedaco) =>
    pedaco ? (await team.listDepartments(clinicId)).find((d) => semAcento(d.name).includes(pedaco)) || null : null;

  async function respostaDeTeste(clinicId, intencao) {
    const clinica = (await db.one("SELECT name FROM clinics WHERE id = ?", [clinicId]))?.name || "clínica";
    const prof = (await db.one("SELECT name FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY name LIMIT 1", [clinicId]))?.name || "nossa equipe";
    if (intencao === "humano") return "Claro! Já chamei uma pessoa da equipe. Ela te responde aqui mesmo em instantes.";
    if (intencao === "pos")
      return "Sinto muito que esteja assim. Já avisei a equipe do pós-consulta e alguém vai te responder agora. Se a dor for muito forte, tiver falta de ar ou sangramento, vá ao pronto-socorro ou ligue 192.";
    if (intencao === "financeiro")
      return "Posso te ajudar com isso! Te passo o valor certinho e, se quiser, já mando o Pix copia e cola por aqui. É para consulta ou para um pacote de sessões?";
    if (intencao === "agendamento")
      return `Claro! Tenho horário amanhã às 9h e às 14h30 com ${prof}. Qual fica melhor para você?`;
    return `Oi! Aqui é da ${clinica}. Posso marcar sua consulta, te passar valores e formas de pagamento ou tirar dúvidas do seu atendimento. Me conta o que você precisa.`;
  }

  router.post("/simulador", async (req, res) => {
    try {
      const clinicId = req.clinic.id;
      const texto = String(req.body?.text || "").trim().slice(0, 1000);
      let contact = await wa.upsertContact(clinicId, { phone: TESTE_FONE, name: "Paciente de teste" });
      if (req.body?.reset) {
        await db.tx(async (tx) => {
          await tx.run("DELETE FROM wa_messages WHERE contact_id = ? AND clinic_id = ?", [contact.id, clinicId]);
          await tx.run(
            "UPDATE wa_contacts SET department_id = NULL, assigned_user_id = NULL, assigned_agent_id = NULL, needs_human = 0, ai_error = NULL, ai_paused_until = NULL, conv_status = 'open', resolved_at = NULL, unread_count = 0, last_preview = '' WHERE id = ?",
            [contact.id],
          );
        });
        if (!texto) return res.json({ conversation: formatContact(await fullContact(contact.id)), passos: [] });
      }
      if (!texto) return res.status(400).json({ error: "Escreva a mensagem do paciente.", code: "EMPTY" });
      const passos = [];
      await wa.insertMessage(clinicId, contact.id, { direction: "in", body: texto, meta: { simulado: true }, status: "received" });
      passos.push({ tipo: "entrou", texto: "Mensagem do paciente chegou" });

      const t = semAcento(texto);
      const achou = INTENCOES.find((i) => i.re.test(t));
      const intencao = achou?.chave || "geral";
      contact = await db.one("SELECT * FROM wa_contacts WHERE id = ?", [contact.id]);

      // 1) A IA lê e decide o setor.
      let setor = achou?.setor ? await acharSetor(clinicId, achou.setor) : null;
      if (!setor && !contact.department_id) setor = await acharSetor(clinicId, "recep");
      if (setor && setor.id !== contact.department_id) {
        await team.assign(clinicId, contact.id, { departmentId: setor.id, by: { id: null, name: "IA" } });
        passos.push({ tipo: "setor", texto: `IA mandou para o setor ${setor.name}` });
      }

      // 2) A IA responde sozinha (com a IA da clínica, se estiver ligada; senão, a resposta de exemplo).
      const cfg = await ai.getPublicProviderConfig(clinicId);
      let resposta = "";
      let fonte = "exemplo";
      if (cfg?.configured) {
        const d = await ai.draftReply(clinicId, contact.id);
        if (d.ok) {
          resposta = d.text;
          fonte = "ia";
        }
      }
      if (!resposta) resposta = await respostaDeTeste(clinicId, intencao);
      await wa.insertMessage(clinicId, contact.id, { direction: "out", author: "IA", body: resposta, meta: { ai: true, simulado: true }, status: "sent" });
      passos.push({ tipo: "ia", texto: fonte === "ia" ? "IA da clínica respondeu sozinha" : "IA respondeu sozinha (resposta de exemplo: a IA da clínica não está ligada)" });

      // 3) Assunto de saúde ou pedido de pessoa: passa para a equipe e a IA sai de cena.
      if (intencao === "humano" || intencao === "pos") {
        await db.run("UPDATE wa_contacts SET needs_human = 1, assigned_agent_id = NULL WHERE id = ?", [contact.id]);
        const dep = (await db.one("SELECT d.name FROM wa_contacts c LEFT JOIN wa_departments d ON d.id = c.department_id WHERE c.id = ?", [contact.id]))?.name;
        await team.event(clinicId, contact.id, `IA passou para a equipe${dep ? ` do setor ${dep}` : ""}`, { kind: "assign" });
        passos.push({ tipo: "equipe", texto: `Passou para uma pessoa${dep ? ` do setor ${dep}` : ""}. A IA para de responder até a equipe devolver.` });
      }
      return res.json({ conversation: formatContact(await fullContact(contact.id)), passos });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get("/conversations/:id/messages", async (req, res) => {
    const contact = await getContact(req);
    if (!contact) return notFound(res);
    const rows = await db.all(
      `
        SELECT * FROM (
          SELECT * FROM wa_messages WHERE contact_id = ? AND clinic_id = ? ORDER BY created_at DESC, seq DESC LIMIT 500
        ) ORDER BY created_at ASC, seq ASC
      `,
      [contact.id, req.clinic.id],
    );
    if (contact.unread_count > 0) await db.run("UPDATE wa_contacts SET unread_count = 0 WHERE id = ?", [contact.id]);
    await team.touchViewer(contact.id, req.user, req.clinic.id);
    res.json({
      messages: rows.map(formatMessage),
      conversation: formatContact(await fullContact(contact.id)),
      viewers: await team.otherViewers(contact.id, req.user.id),
    });
  });

  router.post("/conversations/:id/messages", async (req, res) => {
    if (!(await getContact(req))) return notFound(res);
    try {
      const text = String(req.body?.text || "").trim();
      const msg = await wa.sendText(req.clinic.id, req.params.id, text ? await team.sign(req.clinic.id, req.user, text) : "", {
        author: req.user.name,
        userId: req.user.id,
      });
      res.status(201).json({ message: formatMessage(msg) });
    } catch (err) {
      sendError(res, err, "Não foi possível enviar.");
    }
  });

  router.post("/conversations/:id/assign", async (req, res) => {
    const contact = await getContact(req);
    if (!contact) return notFound(res);
    try {
      const body = req.body || {};
      const opts = { by: req.user };
      if ("userId" in body) opts.userId = body.userId ? String(body.userId) : null;
      if ("departmentId" in body) opts.departmentId = body.departmentId ? String(body.departmentId) : null;
      if (body.agentId) opts.agentId = String(body.agentId);
      await team.assign(req.clinic.id, contact.id, opts);
      // Uma pessoa assumiu: a IA sai de cena nesta conversa.
      if (opts.userId) await team.pauseAi(req.clinic.id, contact.id);
      if (body.note) await team.addNote(req.clinic.id, contact.id, req.user, String(body.note));
      await audit(db, req, "conversation.assigned", { meta: { contactId: contact.id, userId: opts.userId, departmentId: opts.departmentId, agentId: opts.agentId } });
      // Mandou para um setor que nao e o seu: a conversa sai da sua lista.
      res.json({ conversation: formatContact(await fullContact(contact.id)), visible: Boolean(await getContact(req, contact.id)) });
    } catch (err) {
      sendError(res, err, "Não foi possível transferir.");
    }
  });

  router.post("/conversations/:id/resolve", async (req, res) => {
    const contact = await getContact(req);
    if (!contact) return notFound(res);
    try {
      await team.resolve(req.clinic.id, contact.id, { by: req.user, sendClosing: Boolean(req.body?.sendClosing) });
      res.json({ conversation: formatContact(await fullContact(contact.id)) });
    } catch (err) {
      sendError(res, err, "Não foi possível finalizar.");
    }
  });

  router.post("/conversations/:id/reopen", async (req, res) => {
    const contact = await getContact(req);
    if (!contact) return notFound(res);
    await team.reopen(req.clinic.id, contact.id, { by: req.user });
    res.json({ conversation: formatContact(await fullContact(contact.id)) });
  });

  router.post("/conversations/:id/notes", async (req, res) => {
    const contact = await getContact(req);
    if (!contact) return notFound(res);
    try {
      const note = await team.addNote(req.clinic.id, contact.id, req.user, req.body?.text);
      res.status(201).json({ message: formatMessage(note) });
    } catch (err) {
      sendError(res, err, "Não foi possível salvar a nota.");
    }
  });

  router.post("/conversations/:id/ai-draft", async (req, res) => {
    const contact = await getContact(req);
    if (!contact) return notFound(res);
    await ai.rememberPublicBaseUrl(req.clinic.id, await publicOriginFor(db, req.clinic, { req }));
    const out = await ai.draftReply(req.clinic.id, contact.id);
    if (!out.ok) {
      return res.status(out.noKey ? 400 : 502).json({
        error: out.noKey ? "Configure a IA em Conexões → Inteligência artificial." : out.error,
        code: out.noKey ? "AI_NOT_CONFIGURED" : "AI_ERROR",
      });
    }
    res.json({ text: out.text, handoff: out.handoff });
  });

  router.post("/conversations/:id/ai", async (req, res) => {
    const contact = await getContact(req);
    if (!contact) return notFound(res);
    if (req.body?.paused) {
      await ai.pause(req.clinic.id, contact.id, 24 * 365);
    } else {
      await ai.resume(req.clinic.id, contact.id);
    }
    await audit(db, req, req.body?.paused ? "ai.paused" : "ai.resumed");
    res.json({ conversation: formatContact(await fullContact(contact.id)) });
  });

  router.post("/conversations/:id/link-patient", async (req, res) => {
    const contact = await getContact(req);
    if (!contact) return notFound(res);
    const patientId = req.body?.patientId ? String(req.body.patientId) : null;
    if (patientId && !(await db.one("SELECT 1 FROM patients WHERE id = ? AND clinic_id = ?", [patientId, req.clinic.id]))) {
      return res.status(404).json({ error: "Paciente não encontrado.", code: "NOT_FOUND" });
    }
    await db.run("UPDATE wa_contacts SET patient_id = ? WHERE id = ?", [patientId, contact.id]);
    res.json({ ok: true, patientId });
  });

  // Radar de Recuperação: manda a mensagem pela conversa do Pulso (fica registrada) e anota o contato.
  router.post("/recovery-send", async (req, res) => {
    if (!seesAll(req) || req.verComo) {
      return res.status(403).json({ error: "Só a gestão usa o Radar de Recuperação.", code: "FORBIDDEN" });
    }
    const body = req.body || {};
    const text = String(body.text || "").trim();
    if (!text) return res.status(400).json({ error: "Escreva a mensagem.", code: "EMPTY" });
    if (!["anti_noshow", "stalled_proposal", "overdue_return"].includes(String(body.queueType || ""))) {
      return res.status(400).json({ error: "Fila do Radar inválida.", code: "INVALID_QUEUE_TYPE" });
    }
    const patient = await db.one("SELECT id, name, phone FROM patients WHERE id = ? AND clinic_id = ?", [String(body.patientId || ""), req.clinic.id]);
    if (!patient) return res.status(404).json({ error: "Paciente não encontrado.", code: "NOT_FOUND" });
    // Consulta/proposta de outra clínica: recusa antes de mandar a mensagem.
    const erroVinculo = await vinculoForaDaClinica(db, req.clinic.id, {
      appointmentId: body.appointmentId ? String(body.appointmentId).trim() : null,
      proposalId: body.proposalId ? String(body.proposalId).trim() : null,
    });
    if (erroVinculo) return res.status(404).json(erroVinculo);
    const digits = String(patient.phone || "").replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) {
      return res.status(400).json({ error: "Esse paciente está sem telefone válido na ficha.", code: "INVALID_PHONE" });
    }
    try {
      const contact = await wa.upsertContact(req.clinic.id, { phone: digits.length <= 11 ? `55${digits}` : digits, name: patient.name });
      if (!contact.patient_id) await db.run("UPDATE wa_contacts SET patient_id = ? WHERE id = ?", [patient.id, contact.id]);
      const acao = {
        patientId: patient.id,
        queueType: body.queueType,
        appointmentId: body.appointmentId,
        proposalId: body.proposalId,
        potentialCents: body.potentialCents,
        scriptUsed: body.scriptTitle,
      };
      const msg = await wa.sendText(req.clinic.id, contact.id, await team.sign(req.clinic.id, req.user, text), {
        author: req.user.name,
        userId: req.user.id,
        // recoveryAction: a fila wa.send (gerenciado) registra o contato quando o envio confirmar.
        meta: { recovery: String(body.queueType || ""), recoveryAction: acao },
      });
      // So conta como "contatado" se a mensagem saiu (revisao do M5a, menor 7: `queued` ainda nao
      // saiu; conta quando a fila confirmar, pelo onEnviada). Falhou: fica na conversa para tentar de novo.
      const sent = ["sent", "delivered", "read"].includes(msg.status);
      const queued = msg.status === "queued";
      const action = sent ? await recordRecoveryAction(db, req.clinic, { ...acao, ...ACAO_RECUPERACAO }) : null;
      await audit(db, req, "recovery.sent", { meta: { patientId: patient.id, queueType: body.queueType, sent, queued } });
      res.status(sent ? 201 : queued ? 202 : 502).json({
        conversationId: contact.id,
        message: formatMessage(msg),
        action,
        ...(queued ? { queued: true } : {}),
        ...(sent || queued ? {} : { error: msg.error || "Não foi possível enviar agora.", code: "NOT_SENT", details: { conversationId: contact.id } }),
      });
    } catch (err) {
      sendError(res, err, "Não foi possível enviar.");
    }
  });

  router.post("/conversations/:id/pix", async (req, res) => {
    if (!(await getContact(req))) return notFound(res);
    try {
      const clinic = req.clinic;
      if (!clinic.pix_key) {
        return res.status(400).json({ error: "Cadastre a chave Pix da clínica no Financeiro.", code: "NO_PIX_KEY" });
      }
      const amountCents = Math.round(Number(req.body?.amountCents) || 0);
      if (amountCents < 100 || amountCents > 10_000_000) {
        return res.status(400).json({ error: "Valor inválido.", code: "INVALID_AMOUNT" });
      }
      const description = String(req.body?.description || "Pagamento").trim().slice(0, 60);
      const pix = generatePixPayload({
        key: clinic.pix_key,
        keyType: clinic.pix_key_type,
        merchantName: clinic.pix_merchant_name || clinic.name,
        merchantCity: clinic.pix_merchant_city || clinic.city,
        amountCents,
        txid: makePixTxid("WA"),
        description,
      });
      const valor = (amountCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
      const text = `${description}: ${valor}\n\nPix copia e cola:\n${pix.payload}`;
      const msg = await wa.sendText(clinic.id, req.params.id, text, {
        author: req.user.name,
        meta: { pix: { amountCents, txid: pix.txid, payload: pix.payload, description } },
      });
      await audit(db, req, "whatsapp.pix_sent", { meta: { amountCents } });
      res.status(201).json({ message: formatMessage(msg) });
    } catch (err) {
      sendError(res, err, "Não foi possível gerar o Pix.");
    }
  });

  // Midia da conversa (M4-T4): nome conferido, acesso a conversa conferido, depois stream do storage.
  router.get("/media/:file", async (req, res) => {
    if (!MEDIA_FILE_RE.test(String(req.params.file || ""))) return res.status(404).json({ error: "Arquivo não encontrado.", code: "NOT_FOUND" });
    if (!seesAll(req)) {
      // Arquivo de conversa de outro setor: nao existe para quem nao ve a conversa.
      const scope = conversationScope(req);
      // json_extract não existe no Postgres: LIKE largo no texto do meta_json e confirmação no JS.
      const file = String(req.params.file);
      const likeFile = `%"file":${JSON.stringify(file).replace(/[\\%_]/g, "\\$&")}%`;
      const candidatos = await db.all(
        `
          SELECT m.meta_json FROM wa_messages m JOIN wa_contacts c ON c.id = m.contact_id
          WHERE m.clinic_id = ? AND m.meta_json LIKE ? ESCAPE '\\' AND ${scope.sql}
        `,
        [req.clinic.id, likeFile, ...scope.params],
      );
      const ok = candidatos.some((r) => {
        try {
          return JSON.parse(r.meta_json)?.media?.file === file;
        } catch {
          return false;
        }
      });
      if (!ok) return res.status(404).json({ error: "Arquivo não encontrado.", code: "NOT_FOUND" });
    }
    let obj;
    try {
      obj = await wa.openMedia(req.clinic.id, req.params.file);
    } catch {
      return res.status(503).json({ error: "O arquivo não está disponível agora. Tente de novo em instantes.", code: "STORAGE_UNAVAILABLE" });
    }
    if (!obj) return res.status(404).json({ error: "Arquivo não encontrado.", code: "NOT_FOUND" });
    const inline = /\.(ogg|mp3|m4a|jpg|png|webp)$/.test(String(req.params.file));
    res.setHeader("Content-Type", obj.contentType);
    res.setHeader("Content-Disposition", inline ? "inline" : "attachment");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Arquivo mandado pelo paciente: nada dele roda no navegador, nem aberto direto (revisão do M4, M5).
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    return pipeToResponse(res, obj, { head: req.method === "HEAD" });
  });

  return router;
}

/** /api/public/whatsapp/:clinicId/webhook — entrada da API oficial e dos gateways. */
/**
 * Webhook do WhatsApp (Meta e gateways). M3-T4: valida o token/assinatura, normaliza o payload
 * (sem banco) e enfileira um `wa.inbound` com as mensagens; responde 200 na hora e o worker grava,
 * distribui e chama a IA. Sem fila (`jobs` nulo), grava inline como antes.
 *
 * @param {import("./data/types.mjs").Db} db
 * @param {any} wa
 * @param {{ jobs?: import("./jobs/boss.mjs").Jobs|null }} [opts]
 */
export function createWhatsAppWebhookRouter(db, wa, { jobs = null } = {}) {
  const router = express.Router();

  router.get("/:clinicId/webhook", async (req, res) => {
    const challenge = await wa.verifyMetaChallenge(req.params.clinicId, req.query || {});
    if (challenge == null) return res.status(403).json({ error: "Verify token inválido." });
    return res.status(200).type("text/plain").send(challenge);
  });

  // Um job por contato, no grupo do contato: a ordem vale por conversa e uma conversa lenta
  // nao segura as outras. O grupo usa os 8 ultimos digitos, como a busca do contato.
  async function enfileirarPorContato(clinicId, messages) {
    const porContato = new Map();
    for (const m of messages) {
      // fromMe @lid sem numero (revisao do M5a, menor 2): o grupo e o jid.
      const fone = String(m.phone || "").replace(/\D/g, "").slice(-8) || String(m.jid || "");
      if (!porContato.has(fone)) porContato.set(fone, []);
      porContato.get(fone).push(m);
    }
    for (const [fone, lista] of porContato) {
      await jobs.enqueue(QUEUES.WA_INBOUND, { clinicId, messages: lista }, { group: { id: `${clinicId}:${fone}` } });
    }
  }

  /**
   * Evento da instancia gerenciada (M5-T3): MESSAGES_UPSERT vira mensagens (midia em base64 vai
   * para o storage aqui, fora de tx, e o job leva so a chave); CONNECTION_UPDATE e QRCODE_UPDATED
   * vao para wa_connections pelo mesmo job `wa.inbound`, no grupo da conexao (na ordem).
   */
  async function webhookGerenciado(clinicId, body, res) {
    const ev = parseEvolutionEvent(body);
    // Evento de outra instancia (ou sem `instance`) com o token desta clinica: ignora (nao mistura
    // clinicas; revisao do M5a, menor 3).
    if (!ev || body.instance !== nomeDaInstancia(clinicId)) return res.json({ ok: true, queued: 0 });
    if (ev.tipo === "mensagens") {
      const messages = [];
      for (const m of ev.messages) messages.push(await wa.prepararMidiaEvolution(clinicId, m));
      if (!jobs) return res.json({ ok: true, received: await wa.processInbound(clinicId, messages, { esperarGanchos: false }) });
      await enfileirarPorContato(clinicId, messages);
      return res.json({ ok: true, queued: messages.length });
    }
    if (!jobs) {
      await wa.aplicarEventoEvolution(clinicId, ev);
      return res.json({ ok: true, received: 1 });
    }
    await jobs.enqueue(QUEUES.WA_INBOUND, { clinicId, evento: ev }, { group: { id: `${clinicId}:conexao` } });
    return res.json({ ok: true, queued: 1 });
  }

  router.post("/:clinicId/webhook", async (req, res) => {
    const clinicId = String(req.params.clinicId || "");
    const auth = await wa.checkWebhookAuth(clinicId, req);
    if (!auth.ok) {
      return res.status(401).json({ error: "Webhook sem token válido. Use a URL mostrada em Conexões." });
    }
    try {
      if (auth.managed && typeof req.body?.event === "string") return await webhookGerenciado(clinicId, req.body, res);
      if (!jobs) {
        const received = await wa.ingestWebhook(clinicId, req.body || {});
        return res.json({ ok: true, received });
      }
      // Evento sem mensagem de paciente (status, presenca, grupo): nem entra na fila.
      const messages = parseWebhookMessages(req.body || {});
      await enfileirarPorContato(clinicId, messages);
      return res.json({ ok: true, queued: messages.length });
    } catch (err) {
      return res.status(500).json({ error: "Erro ao processar webhook." });
    }
  });

  return router;
}

/**
 * Corpo grande so para a instancia gerenciada (M5-T3): a Evolution manda a midia em base64 no
 * webhook (ate 25 MB de arquivo). Antes do parser global (2 MB), e so depois de conferir o token
 * da clinica (hash, tempo constante): sem token valido, o limite continua o de sempre.
 *
 * @param {import("./data/types.mjs").Db} db
 */
export function createWhatsAppWebhookBodyParser(db) {
  const grande = express.json({
    limit: "40mb",
    verify: (req, _res, buf) => {
      /** @type {any} */ (req).rawBody = buf;
    },
  });
  return async (req, res, next) => {
    const m = /^\/([^/]+)\/webhook$/.exec(req.path);
    const token = String(req.query?.token || "");
    if (req.method !== "POST" || !m || !token) return next();
    try {
      const conn = await db.one("SELECT managed_token_hash FROM wa_connections WHERE clinic_id = ?", [decodeURIComponent(m[1])]);
      if (conn?.managed_token_hash && tokenConfere(token, conn.managed_token_hash)) return grande(req, res, next);
    } catch {}
    return next();
  };
}
