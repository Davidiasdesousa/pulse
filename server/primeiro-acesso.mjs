/**
 * Primeiro acesso: o dono entra e o Pulso guia até a clínica dele estar pronta para atender.
 *
 * Dois modos:
 *  - "criar": a pessoa só tem a clínica de exemplo (instalação nova). O assistente cria a clínica dela.
 *  - "completar": a clínica é de verdade e ainda não terminou o primeiro acesso.
 * A clínica de exemplo, as contas da demo e quem não é da gestão nunca veem o assistente.
 */
import express from "express";
import { CBO_FORA_DA_LISTA, formatCbo, isAllowedCbo, specialtyFromCbo } from "./cbo.mjs"; // [upstream-sus]
import { createActiveClinicMiddleware, createRequireAuth, hasAccess } from "./auth.mjs";
import { makeId } from "./db.mjs";
import { assertLimit, travarLimite } from "./billing/limites.mjs";
import { forNoKeyUpdate } from "./data/locks.mjs";
import { DEMO_EMAIL } from "./security.mjs";

const ehContaDemo = (user) => {
  const email = String(user?.email || "").toLowerCase();
  return email === DEMO_EMAIL || email.endsWith("@demo.pulso.clinic");
};

/**
 * @param {{ reabrir?: boolean }} [opts] reabrir: a pessoa pediu o assistente de novo (menu
 *   "Configuração inicial"); numa clínica de verdade ele abre mesmo já concluído.
 */
export async function statusPrimeiroAcesso(db, req, { reabrir = false } = {}) {
  const user = req.user;
  const clinic = req.clinic;
  const nada = { mostrar: false, modo: null, pendente: false };
  if (!user || !clinic || ehContaDemo(user) || !hasAccess(req, "gestao")) return nada;
  // Gestão de verdade (não só "tem acesso a tudo"): dono ou admin.
  if (!req.clinicAccesses?.has("gestao")) return nada;

  const minhas = await db.all("SELECT c.id, c.exemplo, c.onboarding_done_at FROM clinics c JOIN clinic_members m ON m.clinic_id = c.id WHERE m.user_id = ?", [user.id]);
  const soExemplo = minhas.length > 0 && minhas.every((c) => c.exemplo === 1);
  const row = await db.one("SELECT * FROM clinics WHERE id = ?", [clinic.id]);
  const membro = await db.one("SELECT professional_id FROM clinic_members WHERE user_id = ? AND clinic_id = ?", [user.id, clinic.id]);
  const conta = async (sql) => (await db.one(sql, [clinic.id]))?.n || 0;

  let modo = null;
  if (soExemplo) modo = "criar";
  else if (!row.exemplo && (!row.onboarding_done_at || reabrir)) modo = "completar";
  const meuProf = membro?.professional_id
    ? await db.one("SELECT id, role, registry, cbo_code FROM professionals WHERE id = ? AND clinic_id = ? AND active = 1", [membro.professional_id, clinic.id])
    : null;

  return {
    mostrar: Boolean(modo),
    modo,
    // Ainda não concluído: o menu mostra o atalho "Continuar configuração".
    pendente: Boolean(soExemplo || (!row.exemplo && !row.onboarding_done_at)),
    usuario: { nome: user.name || "" },
    clinica: modo === "completar"
      ? {
          id: row.id,
          nome: row.name,
          especialidade: row.specialty || "",
          whatsapp: row.whatsapp || "",
          cidade: row.city || "",
          uf: row.state || "",
          endereco: row.address || "",
          slug: row.slug,
          cnes: row.cnes || "", // [upstream-sus]
        }
      : null,
    feito: {
      profissionais: await conta("SELECT COUNT(*) AS n FROM professionals WHERE clinic_id = ? AND active = 1"),
      servicos: await conta("SELECT COUNT(*) AS n FROM services WHERE clinic_id = ? AND active = 1"),
      pix: Boolean(String(row.pix_key || "").trim()),
      euAtendo: Boolean(meuProf),
    },
    // O cadastro de profissional da própria pessoa (passo "Quem atende"): volta preenchido.
    meuProfissional: meuProf ? { id: meuProf.id, funcao: meuProf.role || "", registro: meuProf.registry || "", cboCode: meuProf.cbo_code || "" } : null,
  };
}

export function createPrimeiroAcessoRouter(db) {
  const router = express.Router();
  router.use(createRequireAuth(db));
  router.use(createActiveClinicMiddleware(db));

  const soGestao = (req, res) => {
    if (req.clinicAccesses?.has("gestao")) return true;
    res.status(403).json({ error: "Só a gestão da clínica faz o primeiro acesso.", code: "ROLE_FORBIDDEN" });
    return false;
  };
  const naoNoExemplo = async (req, res) => {
    const c = await db.one("SELECT exemplo FROM clinics WHERE id = ?", [req.clinic.id]);
    if (!c?.exemplo) return true;
    res.status(409).json({ error: "Esta é a clínica de exemplo. Crie a sua primeiro.", code: "CLINICA_EXEMPLO" });
    return false;
  };

  router.get("/", async (req, res) => res.json(await statusPrimeiroAcesso(db, req, { reabrir: req.query.reabrir === "1" })));

  /**
   * "Eu também atendo": cria o cadastro de profissional com o nome da pessoa e liga ao login dela,
   * para ela abrir o prontuário e aparecer na agenda. Gestão continua.
   */
  router.post("/eu-atendo", async (req, res) => {
    if (!soGestao(req, res) || !(await naoNoExemplo(req, res))) return;
    const funcao = String(req.body?.funcao || "Médico(a)").trim().slice(0, 120) || "Médico(a)";
    const registro = String(req.body?.registro || "").trim().slice(0, 80);
    // [upstream-sus] Quem atende tem CBO da lista liberada; a ficha do prontuário sai dele.
    if (!isAllowedCbo(req.body?.cboCode)) return res.status(400).json({ error: CBO_FORA_DA_LISTA, code: "CBO_REQUIRED" });
    const cbo = formatCbo(req.body.cboCode);
    const especialidade = specialtyFromCbo(req.body.cboCode);
    // Leitura do membro e escrita dependente na mesma transação (D20).
    const profId = await db.tx(async (tx) => {
      // Trava consultiva do limite antes da linha do membro (M2-T5).
      await travarLimite(tx, req.clinic.account_id, "professionals");
      const membro = await tx.one(`SELECT * FROM clinic_members WHERE user_id = ? AND clinic_id = ?${forNoKeyUpdate(tx)}`, [req.user.id, req.clinic.id]);
      if (!membro) return null;
      let id = membro.professional_id;
      const atual = id ? await tx.one("SELECT active FROM professionals WHERE id = ? AND clinic_id = ?", [id, req.clinic.id]) : null;
      // Novo ou reativado conta no limite de profissionais do plano (M7-T3).
      if (!atual || !Number(atual.active)) await assertLimit(tx, req.clinic.account_id, "professionals");
      if (atual) {
        await tx.run("UPDATE professionals SET role = ?, registry = ?, cbo_code = ?, specialty_key = ?, active = 1 WHERE id = ?", [funcao, registro, cbo, especialidade, id]);
      } else {
        id = makeId("prof");
        await tx.run(`
        INSERT INTO professionals (id, clinic_id, name, role, cbo_code, specialty_key, registry, bio, avatar_url, room_name, commission_pct, slot_interval_min, schedule_json, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, 'Consultório 01', 0, 30, '{}', 1, ?)
      `, [id, req.clinic.id, String(req.user.name || "Profissional").slice(0, 120), funcao, cbo, especialidade, registro, String(req.user.avatarUrl || req.user.avatar_url || ""), new Date().toISOString()]);
      }
      const acessos = new Set(String(membro.accesses || "").split(",").map((s) => s.trim()).filter(Boolean));
      if (membro.role === "owner" || membro.role === "admin") acessos.add("gestao");
      acessos.add("profissional");
      await tx.run("UPDATE clinic_members SET professional_id = ?, accesses = ? WHERE user_id = ? AND clinic_id = ?", [
        id,
        [...acessos].join(","),
        req.user.id,
        req.clinic.id,
      ]);
      return id;
    });
    if (!profId) return res.status(404).json({ error: "Você não é desta clínica.", code: "NOT_FOUND" });
    res.json({ ok: true, professionalId: profId });
  });

  router.post("/concluir", async (req, res) => {
    if (!soGestao(req, res) || !(await naoNoExemplo(req, res))) return;
    await db.run("UPDATE clinics SET onboarding_done_at = ? WHERE id = ? AND onboarding_done_at IS NULL", [new Date().toISOString(), req.clinic.id]);
    res.json({ ok: true });
  });

  return router;
}
