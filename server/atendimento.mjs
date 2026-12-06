import { parseAccesses } from "./auth.mjs";
/**
 * Multiatendimento das Conversas: varios atendentes no mesmo WhatsApp da clinica.
 *
 * - Fila (conversa aberta sem dono), "Assumir", transferir para pessoa ou setor, finalizar e reabrir.
 * - Setores (Recepcao, Financeiro...) com seus atendentes.
 * - Distribuicao automatica opcional: entrega para quem esta disponivel e com menos conversas abertas.
 * - Nota interna (a equipe ve, o paciente nao) e eventos na linha do tempo (quem assumiu, transferiu...).
 * - Quem mais esta com a conversa aberta agora, para dois atendentes nao responderem ao mesmo tempo.
 *
 * Notas e eventos ficam em wa_messages com direction 'note' / 'event' e nunca vao para o paciente
 * nem para a IA (o historico da IA so le 'in' e 'out').
 */
import crypto from "node:crypto";
import { hashPasswordAsync } from "./db.mjs";
import { addClinicMember } from "./auth.mjs";
import { assertLimit, chaveLimite } from "./billing/limites.mjs";
import { EMAIL_INDISPONIVEL, isSaasMode, usuarioSoDestaConta } from "./contas.mjs";
import { forNoKeyUpdate, forUpdate, lockResource, lockResources, tryLockResource } from "./data/locks.mjs";

export const TEAM_DEFAULTS = {
  autoAssign: "off", // off | balanced
  signature: false, // "*Ana:*" antes da mensagem do atendente
  reopenKeepsAttendant: true, // paciente voltou a escrever: volta para quem atendia (senao, fila)
  closingMessage: "Atendimento finalizado. Se precisar de algo, é só chamar por aqui. 💙",
};

export const MANAGER_ROLES = new Set(["owner", "admin"]);
export const MEMBER_ROLES = new Set(["owner", "admin", "atendente"]);

/** Cores dos setores (tons pasteis do design system). */
export const DEPARTMENT_COLORS = ["menta", "azul", "coral", "sol", "mineral"];

const newId = (p) => `${p}_${crypto.randomBytes(8).toString("hex")}`;
const nowIso = () => new Date().toISOString();
const normalizeEmail = (e) => String(e || "").trim().toLowerCase().slice(0, 200);
const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "";

/** Presenca na conversa: aparece quem abriu nos ultimos 15 s; a linha vence em 60 s. */
export const VIEWER_FRESH_MS = 15_000;
export const VIEWER_TTL_MS = 60_000;

/**
 * Quem ve qual conversa (setores com acesso, no espirito do multiatendimento):
 * - gestao ve todas;
 * - os outros veem as que estao com eles, as dos seus setores, as sem setor (triagem)
 *   e as de setor sem ninguem fixo (o setor diz "qualquer pessoa disponivel").
 * Devolve um trecho de SQL sobre o alias da tabela wa_contacts.
 */
export function conversationScope(req, alias = "c") {
  if (req.clinicAccesses?.has("gestao")) return { sql: "1 = 1", params: [] };
  const a = alias;
  const activeMember = `
    JOIN clinic_members cm ON cm.user_id = dm.user_id AND cm.clinic_id = ${a}.clinic_id
    JOIN users u ON u.id = dm.user_id AND COALESCE(u.active, 1) = 1`;
  return {
    sql: `(${a}.assigned_user_id = ? OR ${a}.department_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM wa_department_members dm ${activeMember} WHERE dm.department_id = ${a}.department_id)
      OR EXISTS (SELECT 1 FROM wa_department_members dm WHERE dm.department_id = ${a}.department_id AND dm.user_id = ?))`,
    params: [req.user.id, req.user.id],
  };
}

export function createAtendimentoService(db, wa, { ai = null } = {}) {
  // ---------------------------------------------------------------------------
  // Equipe e configuracao
  // ---------------------------------------------------------------------------

  // `q` nos auxiliares e o Db ou o handle da tx em que o chamador esta (padrao: o db do servico).
  async function getSettings(clinicId, q = db) {
    const row = await q.one("SELECT settings_json FROM wa_team_settings WHERE clinic_id = ?", [clinicId]);
    let cur = {};
    try {
      cur = JSON.parse(row?.settings_json || "{}");
    } catch {}
    return { ...TEAM_DEFAULTS, ...cur };
  }

  async function saveSettings(clinicId, input = {}) {
    // Le-mescla-grava na mesma tx: dois salvamentos simultaneos nao perdem campos um do outro.
    return await db.tx(async (tx) => {
      // A linha pode nem existir ainda (upsert): trava pela clinica (D20, Postgres).
      await lockResource(tx, "wa-equipe-config", clinicId);
      const base = await getSettings(clinicId, tx);
      const next = {
        autoAssign: input.autoAssign === "balanced" ? "balanced" : input.autoAssign === "off" ? "off" : base.autoAssign,
        signature: typeof input.signature === "boolean" ? input.signature : base.signature,
        reopenKeepsAttendant:
          typeof input.reopenKeepsAttendant === "boolean" ? input.reopenKeepsAttendant : base.reopenKeepsAttendant,
        closingMessage: String(input.closingMessage ?? base.closingMessage).slice(0, 1000),
      };
      await tx.run(
        `
      INSERT INTO wa_team_settings (clinic_id, settings_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(clinic_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at
    `,
        [clinicId, JSON.stringify(next), nowIso()],
      );
      return next;
    });
  }

  async function memberRole(clinicId, userId, q = db) {
    return (await q.one("SELECT role FROM clinic_members WHERE clinic_id = ? AND user_id = ?", [clinicId, userId]))?.role || null;
  }

  async function isAvailable(clinicId, userId, q = db) {
    const row = await q.one("SELECT available FROM wa_agent_status WHERE clinic_id = ? AND user_id = ?", [clinicId, userId]);
    return row ? Boolean(row.available) : true;
  }

  async function setAvailable(clinicId, userId, available) {
    await db.run(
      `
      INSERT INTO wa_agent_status (clinic_id, user_id, available, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(clinic_id, user_id) DO UPDATE SET available = excluded.available, updated_at = excluded.updated_at
    `,
      [clinicId, userId, available ? 1 : 0, nowIso()],
    );
  }

  async function listDepartments(clinicId, q = db) {
    const deps = await q.all("SELECT * FROM wa_departments WHERE clinic_id = ? ORDER BY sort_order, name", [clinicId]);
    const members = await q.all(
      `
        SELECT dm.department_id, dm.user_id FROM wa_department_members dm
        JOIN wa_departments d ON d.id = dm.department_id WHERE d.clinic_id = ?
      `,
      [clinicId],
    );
    return deps.map((d) => ({
      id: d.id,
      name: d.name,
      color: d.color,
      memberIds: members.filter((m) => m.department_id === d.id).map((m) => m.user_id),
    }));
  }

  async function listMembers(clinicId, q = db) {
    const rows = await q.all(
      `
        SELECT u.id, u.name, u.email, cm.role, cm.accesses, cm.professional_id,
          (SELECT COUNT(*) FROM wa_contacts c WHERE c.clinic_id = cm.clinic_id AND c.assigned_user_id = u.id AND c.conv_status = 'open') AS open_count
        FROM clinic_members cm JOIN users u ON u.id = cm.user_id
        WHERE cm.clinic_id = ? AND COALESCE(u.active, 1) = 1
        ORDER BY u.name
      `,
      [clinicId],
    );
    const out = [];
    for (const r of rows) {
      out.push({
        id: r.id,
        name: r.name,
        email: r.email,
        role: r.role,
        accesses: [...parseAccesses(r.accesses, r.role, r.professional_id)],
        available: await isAvailable(clinicId, r.id, q),
        openCount: Number(r.open_count || 0),
      });
    }
    return out;
  }

  async function getTeam(clinicId, userId) {
    const role = await memberRole(clinicId, userId);
    return {
      me: { id: userId, role, available: await isAvailable(clinicId, userId) },
      canManage: MANAGER_ROLES.has(role),
      members: await listMembers(clinicId),
      departments: await listDepartments(clinicId),
      agents: ai?.listAgents ? await ai.listAgents(clinicId) : [],
      settings: await getSettings(clinicId),
    };
  }

  function fail(status, message, code) {
    return Object.assign(new Error(message), { status, code });
  }

  /** Cria o login de um atendente (ou liga um usuario que ja existe) nesta clinica. */
  async function addMember(clinicId, { name, email, password, role = "atendente" }) {
    const cleanEmail = normalizeEmail(email);
    const cleanName = String(name || "").trim().slice(0, 120);
    if (!MEMBER_ROLES.has(role) || role === "owner") throw fail(400, "Papel inválido.", "INVALID_ROLE");
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw fail(400, "E-mail inválido.", "INVALID_EMAIL");
    // Revisao M11 (dados menor 4): scrypt antes e fora da tx (como em fila.mjs), so com senha
    // valida; nao segura a conexao nem as travas do e-mail e do limite durante o hash.
    const senhaValida = String(password || "").length >= 10;
    const senhaHash = senhaValida ? await hashPasswordAsync(String(password)) : null;
    return await db.tx(async (tx) => {
      // Mesma trava do cadastro de funcionario (fila.mjs): o e-mail e o limite de pessoas do plano
      // (consultivas, em ordem canonica), depois a linha da conta (D20, M2-T5).
      const conta = await tx.one("SELECT account_id FROM clinics WHERE id = ?", [clinicId]);
      await lockResources(tx, [["usuario-email", cleanEmail], ...(conta?.account_id ? [chaveLimite(conta.account_id, "members")] : [])]);
      let user = await tx.one(`SELECT id, name, active FROM users WHERE email = ?${forNoKeyUpdate(tx)}`, [cleanEmail]);
      if (!user) {
        if (!cleanName) throw fail(400, "Informe o nome.", "INVALID_NAME");
        if (!senhaValida || !senhaHash) {
          throw fail(400, "A senha inicial precisa de pelo menos 10 caracteres.", "WEAK_PASSWORD");
        }
        const id = newId("usr");
        const clinic = await tx.one("SELECT id FROM clinics WHERE id = ?", [clinicId]);
        await tx.run(
          `
        INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
          [id, cleanName, cleanEmail, senhaHash, role, clinic?.id || null, nowIso()],
        );
        user = { id, name: cleanName };
      } else if (await memberRole(clinicId, user.id, tx)) {
        throw fail(409, "Essa pessoa já faz parte da equipe.", "ALREADY_MEMBER");
      } else if (isSaasMode() && !(await usuarioSoDestaConta(tx, user.id, conta?.account_id))) {
        // Revisao M11 (C1): no SaaS so entra quem e membro apenas de clinicas desta conta.
        throw fail(409, EMAIL_INDISPONIVEL.error, EMAIL_INDISPONIVEL.code);
      } else if (!Number(user.active)) {
        // Como no cadastro de funcionario (fila.mjs): quem saiu da ultima clinica foi desativado;
        // anexar de novo daria um membro que nao entra.
        throw fail(409, "Esse e-mail é de uma conta desativada. Use outro e-mail.", "INACTIVE");
      }
      // Limite de pessoas do plano (M7-T3): quem ja e de outra clinica da conta nao conta de novo.
      await assertLimit(tx, conta?.account_id, "members", { userId: user.id });
      await addClinicMember(tx, user.id, clinicId, role);
      return user;
    });
  }

  async function removeMember(clinicId, userId, byUserId) {
    const role = await memberRole(clinicId, userId);
    if (!role) throw fail(404, "Pessoa não encontrada na equipe.", "NOT_FOUND");
    if (role === "owner") throw fail(400, "O dono da clínica não pode ser removido.", "OWNER");
    if (userId === byUserId) throw fail(400, "Você não pode remover a si mesmo.", "SELF");
    await db.tx(async (tx) => {
      // Conta travada: a contagem das outras clinicas e a desativacao nao correm com outra saida (D20).
      await tx.one(`SELECT id FROM users WHERE id = ?${forNoKeyUpdate(tx)}`, [userId]);
      await tx.run("DELETE FROM clinic_members WHERE clinic_id = ? AND user_id = ?", [clinicId, userId]);
      await tx.run(
        `
      DELETE FROM wa_department_members WHERE user_id = ?
        AND department_id IN (SELECT id FROM wa_departments WHERE clinic_id = ?)
    `,
        [userId, clinicId],
      );
      // Conversas dela voltam para a fila.
      await tx.run("UPDATE wa_contacts SET assigned_user_id = NULL WHERE clinic_id = ? AND assigned_user_id = ?", [clinicId, userId]);
      // Revisao M11 (C1): como no DELETE /acessos, quem fica sem clinica e desativado (senao fica
      // um usuario ativo sem dono), menos admin da plataforma e dono de outra conta.
      const resta = Number((await tx.one("SELECT COUNT(*) AS n FROM clinic_members WHERE user_id = ?", [userId]))?.n || 0);
      const conta = await tx.one("SELECT account_id FROM clinics WHERE id = ?", [clinicId]);
      if (!resta && (await usuarioSoDestaConta(tx, userId, conta?.account_id, { exigirVinculo: false }))) {
        await tx.run("UPDATE users SET active = 0 WHERE id = ?", [userId]);
        await tx.run("DELETE FROM sessions WHERE user_id = ?", [userId]);
      }
    });
  }

  async function saveDepartment(clinicId, { id, name, color, memberIds }) {
    const cleanName = String(name || "").trim().slice(0, 60);
    const validColor = DEPARTMENT_COLORS.includes(color) ? color : null;
    if (!cleanName) throw fail(400, "Dê um nome ao setor.", "INVALID_NAME");
    let depId = id;
    await db.tx(async (tx) => {
      if (depId) {
        const cur = await tx.one(`SELECT id, color FROM wa_departments WHERE id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [depId, clinicId]);
        if (!cur) throw fail(404, "Setor não encontrado.", "NOT_FOUND");
        await tx.run("UPDATE wa_departments SET name = ?, color = ? WHERE id = ?", [cleanName, validColor || cur.color, depId]);
      } else {
        depId = newId("dep");
        // Cor e ordem do setor novo dependem dos que ja existem: trava pela clinica (D20).
        await lockResource(tx, "wa-setor-ordem", clinicId);
        const count = (await tx.one("SELECT COUNT(*) AS n FROM wa_departments WHERE clinic_id = ?", [clinicId])).n;
        const color = validColor || DEPARTMENT_COLORS[count % DEPARTMENT_COLORS.length];
        const order = (await tx.one("SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM wa_departments WHERE clinic_id = ?", [clinicId])).n;
        await tx.run("INSERT INTO wa_departments (id, clinic_id, name, color, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
          depId,
          clinicId,
          cleanName,
          color,
          order,
          nowIso(),
        ]);
      }
      if (Array.isArray(memberIds)) {
        await tx.run("DELETE FROM wa_department_members WHERE department_id = ?", [depId]);
        for (const uid of memberIds.map(String)) {
          if (await handlesChat(clinicId, uid, tx)) {
            await tx.run("INSERT INTO wa_department_members (department_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING", [depId, uid]);
          }
        }
      }
    });
    return (await listDepartments(clinicId)).find((d) => d.id === depId);
  }

  async function deleteDepartment(clinicId, depId) {
    await db.tx(async (tx) => {
      // FOR UPDATE (nao NO KEY): esta tx apaga a linha.
      const cur = await tx.one(`SELECT id FROM wa_departments WHERE id = ? AND clinic_id = ?${forUpdate(tx)}`, [depId, clinicId]);
      if (!cur) throw fail(404, "Setor não encontrado.", "NOT_FOUND");
      await tx.run("UPDATE wa_contacts SET department_id = NULL WHERE clinic_id = ? AND department_id = ?", [clinicId, depId]);
      await tx.run("DELETE FROM wa_departments WHERE id = ?", [depId]);
    });
  }

  // ---------------------------------------------------------------------------
  // Linha do tempo (nota interna e eventos)
  // ---------------------------------------------------------------------------

  async function addTimeline(clinicId, contactId, direction, body, { author = "", meta = {} } = {}, q = db) {
    const id = newId("wam");
    await q.run(
      `
      INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', ?)
    `,
      [id, clinicId, contactId, direction, author, String(body).slice(0, 4000), JSON.stringify(meta), nowIso()],
    );
    return await q.one("SELECT * FROM wa_messages WHERE id = ?", [id]);
  }

  const event = (clinicId, contactId, text, meta = {}, q = db) => addTimeline(clinicId, contactId, "event", text, { meta }, q);

  async function addNote(clinicId, contactId, user, text) {
    const body = String(text || "").trim();
    if (!body) throw fail(400, "Escreva a nota.", "EMPTY");
    return await addTimeline(clinicId, contactId, "note", body, { author: user.name, meta: { userId: user.id } });
  }

  // ---------------------------------------------------------------------------
  // Atribuicao
  // ---------------------------------------------------------------------------

  /** Quem atende WhatsApp: recepcao ou gestao (medico e enfermagem nao entram nas Conversas). */
  async function handlesChat(clinicId, userId, q = db) {
    const row = await q.one("SELECT role, accesses, professional_id FROM clinic_members WHERE clinic_id = ? AND user_id = ?", [clinicId, userId]);
    if (!row) return false;
    const a = parseAccesses(row.accesses, row.role, row.professional_id);
    return a.has("recepcao") || a.has("gestao");
  }

  async function userName(userId, q = db) {
    return (await q.one("SELECT name FROM users WHERE id = ?", [userId]))?.name || "alguém";
  }

  async function depName(depId, q = db) {
    return (await q.one("SELECT name FROM wa_departments WHERE id = ?", [depId]))?.name || "";
  }

  /** Disponivel e com menos conversas abertas (dentro do setor, se houver). */
  async function pickAgent(clinicId, departmentId, q = db) {
    // So quem atende conversa (recepcao ou gestao); medico e enfermagem nao recebem WhatsApp.
    let candidates = (await listMembers(clinicId, q)).filter((m) => m.available && (m.accesses.includes("recepcao") || m.accesses.includes("gestao")));
    if (departmentId) {
      const dep = (await listDepartments(clinicId, q)).find((d) => d.id === departmentId);
      if (dep?.memberIds.length) candidates = candidates.filter((m) => dep.memberIds.includes(m.id));
    }
    candidates.sort((a, b) => a.openCount - b.openCount || a.name.localeCompare(b.name));
    return candidates[0] || null;
  }

  /**
   * Muda dono e/ou setor. `userId: null` devolve para a fila; `departmentId` move de setor.
   * `by` e quem fez (null = sistema).
   */
  async function agentName(clinicId, agentId) {
    return (await ai?.getAgent?.(clinicId, agentId))?.name || "agente";
  }

  /** Agente de IA ativo para o setor (null = sem setor, a triagem). */
  async function agentFor(clinicId, departmentId) {
    return ai?.agentForDepartment ? await ai.agentForDepartment(clinicId, departmentId) : null;
  }

  /** Entrega a conversa a um agente de IA: sai da pessoa, a IA volta a responder. */
  async function giveToAgent(clinicId, contactId, agent, text, q = db) {
    await q.run(
      "UPDATE wa_contacts SET assigned_agent_id = ?, assigned_user_id = NULL, ai_paused_until = NULL, needs_human = 0, ai_error = NULL, conv_status = 'open', resolved_at = NULL WHERE id = ?",
      [agent.id, contactId],
    );
    await event(clinicId, contactId, text, { kind: "assign", agentId: agent.id }, q);
  }

  async function assign(clinicId, contactId, { userId, departmentId, agentId, by = null, auto = false }) {
    // Leitura da conversa + decisao + gravacao + evento na mesma tx (D20): duas atribuicoes
    // simultaneas (ex.: dois "Assumir") nao se misturam. As consultas da IA entram na tx pelo contexto.
    return await db.tx(async (tx) => {
      const c = await tx.one(`SELECT * FROM wa_contacts WHERE id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [contactId, clinicId]);
      if (!c) throw fail(404, "Conversa não encontrada.", "NOT_FOUND");
      // Transferir para um agente de IA (como se fosse um atendente).
      if (agentId) {
        const agent = await ai?.getAgent?.(clinicId, agentId);
        if (!agent || !agent.active) throw fail(404, "Agente não encontrado ou desligado.", "NOT_FOUND");
        await giveToAgent(clinicId, contactId, agent, `${by ? firstName(by.name) : "Sistema"} transferiu para o agente ${agent.name}`, tx);
        return await tx.one("SELECT * FROM wa_contacts WHERE id = ?", [contactId]);
      }
      let nextDep = c.department_id;
      if (departmentId !== undefined) {
        if (departmentId && !(await tx.one("SELECT id FROM wa_departments WHERE id = ? AND clinic_id = ?", [departmentId, clinicId]))) {
          throw fail(404, "Setor não encontrado.", "NOT_FOUND");
        }
        nextDep = departmentId || null;
      }
      let nextUser = c.assigned_user_id;
      if (userId !== undefined) {
        if (userId && !(await memberRole(clinicId, userId, tx))) throw fail(404, "Atendente não encontrado.", "NOT_FOUND");
        if (userId && !(await handlesChat(clinicId, userId, tx))) {
          throw fail(400, "Essa pessoa não atende o WhatsApp (só Recepção ou Gestão).", "NOT_CHAT_MEMBER");
        }
        nextUser = userId || null;
      }
      // Transferiu so de setor: o agente de IA do setor atende primeiro; senao, com distribuicao automatica, alguem de la.
      let nextAgent = userId ? null : c.assigned_agent_id || null;
      if (departmentId !== undefined && userId === undefined) {
        nextUser = null;
        nextAgent = (await agentFor(clinicId, nextDep))?.id || null;
        if (!nextAgent && (await getSettings(clinicId, tx)).autoAssign === "balanced") nextUser = (await pickAgent(clinicId, nextDep, tx))?.id || null;
      }
      if (userId === null && departmentId === undefined) nextAgent = null; // devolver para a fila tira o agente
      await tx.run(
        "UPDATE wa_contacts SET assigned_user_id = ?, department_id = ?, assigned_agent_id = ?, conv_status = 'open', resolved_at = NULL WHERE id = ?",
        [nextUser, nextDep, nextAgent, contactId],
      );
      if (nextAgent && nextAgent !== c.assigned_agent_id) {
        // A IA volta a responder nesta conversa com o agente novo.
        await tx.run("UPDATE wa_contacts SET ai_paused_until = NULL, needs_human = 0, ai_error = NULL WHERE id = ?", [contactId]);
      }

      const who = by ? firstName(by.name) : "";
      const parts = [];
      if (nextDep !== c.department_id) parts.push(nextDep ? `setor ${await depName(nextDep, tx)}` : "sem setor");
      if (nextAgent && nextAgent !== c.assigned_agent_id) parts.push(`agente ${await agentName(clinicId, nextAgent)}`);
      else if (nextUser !== c.assigned_user_id) {
        if (!nextUser) parts.push("fila");
        else if (by && nextUser === by.id) parts.push("assumiu");
        else parts.push(await userName(nextUser, tx));
      }
      if (parts.length) {
        let text;
        if (auto) text = `Distribuída automaticamente para ${await userName(nextUser, tx)}`;
        else if (parts.length === 1 && parts[0] === "assumiu") text = `${who} assumiu o atendimento`;
        else if (!nextUser && departmentId === undefined) text = `${who || "Sistema"} devolveu para a fila`;
        else text = `${who || "Sistema"} transferiu para ${parts.filter((p) => p !== "assumiu").join(" · ") || who}`;
        await event(clinicId, contactId, text, { kind: "assign", userId: nextUser, departmentId: nextDep }, tx);
      }
      return await tx.one("SELECT * FROM wa_contacts WHERE id = ?", [contactId]);
    });
  }

  async function resolve(clinicId, contactId, { by, sendClosing = false }) {
    const c = await db.one("SELECT * FROM wa_contacts WHERE id = ? AND clinic_id = ?", [contactId, clinicId]);
    if (!c) throw fail(404, "Conversa não encontrada.", "NOT_FOUND");
    const msg = (await getSettings(clinicId)).closingMessage.trim();
    if (sendClosing && msg) {
      // Mensagem de encerramento nao conta como "atendente respondeu" para a atribuicao.
      await wa.sendText(clinicId, contactId, msg, { author: by.name, meta: { closing: true }, userId: null, silentHuman: true });
    }
    return await db.tx(async (tx) => {
      await tx.run("UPDATE wa_contacts SET conv_status = 'resolved', resolved_at = ?, unread_count = 0, needs_human = 0, ai_error = NULL WHERE id = ?", [
        nowIso(),
        contactId,
      ]);
      await event(clinicId, contactId, `${firstName(by.name)} finalizou o atendimento`, { kind: "resolve" }, tx);
      return await tx.one("SELECT * FROM wa_contacts WHERE id = ?", [contactId]);
    });
  }

  async function reopen(clinicId, contactId, { by = null, reason = "" } = {}, q = db) {
    return await q.tx(async (tx) => {
      const c = await tx.one(`SELECT * FROM wa_contacts WHERE id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [contactId, clinicId]);
      if (!c) throw fail(404, "Conversa não encontrada.", "NOT_FOUND");
      if (c.conv_status !== "resolved") return c;
      const keep = (await getSettings(clinicId, tx)).reopenKeepsAttendant;
      await tx.run("UPDATE wa_contacts SET conv_status = 'open', resolved_at = NULL, assigned_user_id = ? WHERE id = ?", [
        keep ? c.assigned_user_id : null,
        contactId,
      ]);
      await event(clinicId, contactId, by ? `${firstName(by.name)} reabriu a conversa` : reason || "Conversa reaberta", { kind: "reopen" }, tx);
      return await tx.one("SELECT * FROM wa_contacts WHERE id = ?", [contactId]);
    });
  }

  // ---------------------------------------------------------------------------
  // Ganchos do WhatsApp
  // ---------------------------------------------------------------------------

  async function onInbound({ clinicId, contactId }) {
    // Roda dentro da tx do gancho (abaixo): a linha da conversa fica travada ate o fim (D20),
    // entao mensagens seguidas decidem uma de cada vez.
    const c = await db.one(`SELECT * FROM wa_contacts WHERE id = ?${forNoKeyUpdate(db)}`, [contactId]);
    if (!c) return;
    if (c.conv_status === "resolved") await reopen(clinicId, contactId, { reason: "Paciente voltou a escrever: conversa reaberta" });
    const cur = await db.one("SELECT * FROM wa_contacts WHERE id = ?", [contactId]);
    // Agente de IA do setor (ou da triagem) atende primeiro, se a conversa nao esta com ninguem
    // e se a equipe nao pediu para a IA ficar de fora (needs_human: o agente ja passou para a equipe).
    if (!cur.assigned_user_id && !cur.assigned_agent_id && !cur.needs_human && ai?.lerSettings && (await ai.lerSettings(clinicId)).autoReply) {
      const agent = await agentFor(clinicId, cur.department_id);
      if (agent) return await giveToAgent(clinicId, contactId, agent, `Atendida pelo agente ${agent.name}`);
    }
    if (!cur.assigned_user_id && !cur.assigned_agent_id && (await getSettings(clinicId)).autoAssign === "balanced") {
      const agent = await pickAgent(clinicId, cur.department_id);
      if (agent) await assign(clinicId, contactId, { userId: agent.id, auto: true });
    }
  }

  /** Atendente respondeu pelo Pulso: se estava na fila, a conversa fica com ele. */
  async function onHumanReply({ clinicId, contactId, userId }) {
    await db.tx(async (tx) => {
      const c = await tx.one(`SELECT * FROM wa_contacts WHERE id = ?${forNoKeyUpdate(tx)}`, [contactId]);
      if (!c) return;
      if (c.conv_status === "resolved") {
        await tx.run("UPDATE wa_contacts SET conv_status = 'open', resolved_at = NULL WHERE id = ?", [contactId]);
      }
      if (userId && !c.assigned_user_id && (await memberRole(clinicId, userId, tx))) {
        await tx.run("UPDATE wa_contacts SET assigned_user_id = ?, assigned_agent_id = NULL WHERE id = ?", [userId, contactId]);
        await event(clinicId, contactId, `${firstName(await userName(userId, tx))} assumiu ao responder`, { kind: "assign", userId }, tx);
      } else if (c.assigned_agent_id) {
        // Uma pessoa respondeu (ate pelo celular): o agente sai de cena.
        await tx.run("UPDATE wa_contacts SET assigned_agent_id = NULL WHERE id = ?", [contactId]);
      }
    });
  }

  // Ponte com a IA: o agente passa para a equipe ou manda para outro setor.
  ai?.setTeamBridge?.({
    async handoff(clinicId, contactId, agent) {
      await db.tx(async (tx) => {
        await tx.run("UPDATE wa_contacts SET assigned_agent_id = NULL WHERE id = ? AND clinic_id = ?", [contactId, clinicId]);
        const cur = await tx.one("SELECT * FROM wa_contacts WHERE id = ?", [contactId]);
        const person = (await getSettings(clinicId, tx)).autoAssign === "balanced" ? await pickAgent(clinicId, cur?.department_id || null, tx) : null;
        if (person) await tx.run("UPDATE wa_contacts SET assigned_user_id = ? WHERE id = ?", [person.id, contactId]);
        await event(clinicId, contactId, `${agent.name} passou para a equipe${person ? `: ${await userName(person.id, tx)}` : " (fila)"}`, {
          kind: "assign",
          userId: person?.id || null,
        }, tx);
      });
    },
    async route(clinicId, contactId, agent, depName) {
      const wanted = String(depName || "").trim().toLowerCase();
      const dep = (await listDepartments(clinicId)).find((d) => d.name.trim().toLowerCase() === wanted);
      if (!dep) return false;
      const c = await db.one("SELECT department_id FROM wa_contacts WHERE id = ?", [contactId]);
      if (c?.department_id === dep.id) return false;
      await assign(clinicId, contactId, { departmentId: dep.id, by: { id: null, name: agent.name } });
      return true;
    },
  });

  // onInbound le, decide e grava: roda numa tx para mensagens seguidas nao atribuirem duas vezes.
  // Sem rede dentro dela (a IA so le o banco; o envio ao paciente e do ouvinte da IA, fora daqui).
  // Postgres (D20): se outro onInbound da mesma conversa esta decidindo agora, este pula a vez em
  // vez de segurar uma conexao esperando. A decisao depende so do estado da conversa, e quem esta
  // com a trava ainda nao leu esse estado (le logo depois de pegar a trava) ou ja decidiu sobre o
  // estado que inclui esta mensagem (a gravacao da mensagem espera a linha da conversa).
  wa.setHooks({
    onInbound: (p) => db.tx(async (tx) => {
      if (!(await tryLockResource(tx, "wa-inbound", p.contactId))) return;
      return onInbound(p);
    }),
    onHumanReply,
  }, { prioridade: true });

  // ---------------------------------------------------------------------------
  // Quem esta com a conversa aberta
  // ---------------------------------------------------------------------------

  // Tabela conversation_viewers (M3-T6): vale entre as instancias da API. A tela pergunta a cada
  // poucos segundos; aparece quem abriu a conversa nos ultimos 15 s. Linha com mais de 60 s
  // (VIEWER_TTL_MS) sai no toque da propria conversa e na limpeza diaria.

  /** Marca que `user` esta com a conversa aberta agora. */
  async function touchViewer(contactId, user, clinicId) {
    const agora = Date.now();
    await db.run(
      `INSERT INTO conversation_viewers (clinic_id, contact_id, user_id, seen_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (contact_id, user_id) DO UPDATE SET seen_at = excluded.seen_at`,
      [clinicId, contactId, user.id, agora],
    );
    await db.run("DELETE FROM conversation_viewers WHERE contact_id = ? AND seen_at < ?", [contactId, agora - VIEWER_TTL_MS]);
  }

  /** Quem mais (fora `userId`) esta com a conversa aberta. */
  async function otherViewers(contactId, userId) {
    const rows = await db.all(
      `SELECT v.user_id AS id, u.name FROM conversation_viewers v JOIN users u ON u.id = v.user_id
       WHERE v.contact_id = ? AND v.user_id != ? AND v.seen_at > ? ORDER BY v.seen_at DESC`,
      [contactId, userId, Date.now() - VIEWER_FRESH_MS],
    );
    return rows.map((r) => ({ id: r.id, name: r.name }));
  }

  /** Assinatura "*Ana:*" na mensagem do atendente, se a clinica ligou. */
  async function sign(clinicId, user, text) {
    if (!(await getSettings(clinicId)).signature) return text;
    const n = firstName(user?.name);
    return n ? `*${n}:*\n${text}` : text;
  }

  return {
    getSettings,
    saveSettings,
    getTeam,
    setAvailable,
    addMember,
    removeMember,
    saveDepartment,
    deleteDepartment,
    addNote,
    assign,
    resolve,
    reopen,
    touchViewer,
    otherViewers,
    sign,
    memberRole,
    event,
    listDepartments,
    pauseAi: async (clinicId, contactId) => ai?.pause(clinicId, contactId),
  };
}
