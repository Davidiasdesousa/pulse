// Catalogo de planos (M7-T1): leitura, validacao e CRUD em /api/platform/plans. Plano com
// assinatura ativa (ou em uso por alguma conta) nao se apaga: so se desativa.
import { forNoKeyUpdate, forUpdate } from "../data/locks.mjs";
import { auditarPlataforma } from "../platform/audit.mjs";
import { FEATURES, INTERVALOS, LIMITES, lerFeatures, lerLimites, planoPadrao } from "./catalogo.mjs";

export { lerFeatures, lerLimites };

const CODIGO = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_PRECO = 10_000_000;
const MAX_LIMITE = 1_000_000;

/** `FOR KEY SHARE` (a trava da FK): segura o plano contra um DELETE concorrente ate o fim da tx, sem barrar a edicao. */
const FOR_KEY_SHARE = " FOR KEY SHARE";

/** Linha de `plans` -> objeto da API. */
export function formatPlano(r) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    description: r.description || "",
    priceCents: Number(r.price_cents || 0),
    billingInterval: r.billing_interval,
    features: lerFeatures(r.features_json),
    limits: lerLimites(r.limits_json),
    active: Boolean(Number(r.active)),
    public: Boolean(Number(r.public)),
    sortOrder: Number(r.sort_order || 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.accounts !== undefined ? { accounts: Number(r.accounts) } : {}),
    ...(r.active_subscriptions !== undefined ? { activeSubscriptions: Number(r.active_subscriptions) } : {}),
  };
}

/**
 * O plano existe? Dentro de uma tx no Postgres, segura a linha (FOR KEY SHARE) ate o commit.
 * @param {import("../data/types.mjs").Db} db
 */
export async function planoExiste(db, planId) {
  if (!planId) return false;
  return Boolean(await db.one(`SELECT id FROM plans WHERE id = ?${FOR_KEY_SHARE}`, [String(planId)]));
}

/**
 * Boot do SaaS (revisao M7a, I5): o plano padrao (`PULSO_PLANO_PADRAO`) precisa existir, senao
 * toda conta sem plano cairia em 503 (direitos fail-closed) sem aviso. Fora do SaaS, nada.
 * @param {import("../data/types.mjs").Db} db
 */
export async function validarPlanoPadrao(db, env = process.env) {
  if (env.PULSO_SAAS !== "1") return;
  const id = planoPadrao(env);
  if (!(await db.one("SELECT id FROM plans WHERE id = ?", [id]))) {
    throw new Error(`PULSO_PLANO_PADRAO=${id}: o plano nao existe no catalogo (plans). Crie o plano ou corrija a variavel.`);
  }
}

/**
 * MRR estimado: soma do preco mensal (anual / 12) do plano das contas `active` e `overdue`.
 * @param {import("../data/types.mjs").Db} db
 */
export async function estimarMrr(db) {
  const rows = await db.all(
    `SELECT p.price_cents, p.billing_interval, COUNT(*) AS n
       FROM accounts a JOIN plans p ON p.id = a.plan_id
      WHERE a.status IN ('active', 'overdue')
      GROUP BY p.id, p.price_cents, p.billing_interval`,
  );
  let cents = 0;
  let contas = 0;
  for (const r of rows) {
    const mensal = r.billing_interval === "year" ? Number(r.price_cents) / 12 : Number(r.price_cents);
    cents += mensal * Number(r.n);
    contas += Number(r.n);
  }
  return { cents: Math.round(cents), accounts: contas };
}

/**
 * Valida o corpo do POST/PUT. Na criacao exige `code` e `name`; na edicao so o que veio.
 * @returns {{erro?: string, dados?: Record<string, any>}} colunas do banco
 */
export function validarPlano(body, { criacao }) {
  const b = body && typeof body === "object" ? body : {};
  const d = {};
  if (criacao) {
    const code = String(b.code ?? "").trim();
    if (!CODIGO.test(code)) return { erro: "Código inválido: letras minúsculas, números, - e _ (até 40)." };
    d.code = code;
  } else if (b.code !== undefined) {
    return { erro: "O código do plano não muda depois de criado." };
  }
  if (criacao || b.name !== undefined) {
    const name = String(b.name ?? "").trim();
    if (!name || name.length > 60) return { erro: "Informe o nome do plano (até 60 caracteres)." };
    d.name = name;
  }
  if (b.description !== undefined) {
    const desc = String(b.description ?? "").trim();
    if (desc.length > 200) return { erro: "Descrição com até 200 caracteres." };
    d.description = desc;
  }
  if (b.priceCents !== undefined) {
    if (!Number.isInteger(b.priceCents) || b.priceCents < 0 || b.priceCents > MAX_PRECO) return { erro: "Preço inválido (centavos, inteiro)." };
    d.price_cents = b.priceCents;
  }
  if (b.billingInterval !== undefined) {
    if (!INTERVALOS.includes(b.billingInterval)) return { erro: "Ciclo inválido: month ou year." };
    d.billing_interval = b.billingInterval;
  }
  if (b.features !== undefined) {
    if (!Array.isArray(b.features)) return { erro: "Recursos: envie uma lista." };
    const desconhecido = b.features.find((f) => !FEATURES.includes(f));
    if (desconhecido !== undefined) return { erro: `Recurso desconhecido: ${String(desconhecido).slice(0, 40)}.` };
    d.features_json = JSON.stringify(FEATURES.filter((f) => b.features.includes(f)));
  }
  if (b.limits !== undefined) {
    if (!b.limits || typeof b.limits !== "object" || Array.isArray(b.limits)) return { erro: "Limites: envie um objeto." };
    const limites = {};
    for (const [k, v] of Object.entries(b.limits)) {
      if (!LIMITES.includes(k)) return { erro: `Limite desconhecido: ${k.slice(0, 40)}.` };
      if (v === null) continue; // sem limite
      if (!Number.isInteger(v) || v < 0 || v > MAX_LIMITE) return { erro: `Limite inválido em ${k}.` };
      limites[k] = v;
    }
    d.limits_json = JSON.stringify(limites);
  }
  for (const [campo, coluna] of [["active", "active"], ["public", "public"]]) {
    if (b[campo] === undefined) continue;
    if (typeof b[campo] !== "boolean") return { erro: `${campo} deve ser verdadeiro ou falso.` };
    d[coluna] = b[campo] ? 1 : 0;
  }
  if (b.sortOrder !== undefined) {
    if (!Number.isInteger(b.sortOrder) || b.sortOrder < 0 || b.sortOrder > 1000) return { erro: "Ordem inválida (0 a 1000)." };
    d.sort_order = b.sortOrder;
  }
  return { dados: d };
}

const SELECT_PLANOS = `
  SELECT p.*,
         (SELECT COUNT(*) FROM accounts a WHERE a.plan_id = p.id) AS accounts,
         (SELECT COUNT(*) FROM subscriptions s WHERE s.plan_id = p.id AND s.status IN ('active', 'overdue')) AS active_subscriptions
    FROM plans p`;

/**
 * Rotas /plans no router da plataforma (ja atras do requirePlatformAdmin). Leitura para todo
 * admin (auditada); criar, editar e apagar so o dono da plataforma, com motivo.
 * @param {import("express").Router} router
 * @param {import("../data/types.mjs").Db} db
 * @param {{soDono: any, motivoDe: (req: any) => string}} deps
 */
export function montarRotasPlanos(router, db, { soDono, motivoDe }) {
  const erro = (res, status, error, code) => res.status(status).json({ error, code });

  router.get("/plans", async (req, res) => {
    const rows = await db.all(`${SELECT_PLANOS} ORDER BY p.sort_order ASC, p.created_at ASC, p.id ASC`);
    await auditarPlataforma(db, req, { action: "view.plans" });
    return res.json({ items: rows.map(formatPlano) });
  });

  router.post("/plans", soDono, async (req, res) => {
    const reason = motivoDe(req);
    if (!reason) return erro(res, 400, "Informe o motivo (pelo menos 3 caracteres).", "REASON_REQUIRED");
    const v = validarPlano(req.body, { criacao: true });
    if (v.erro) return erro(res, 400, v.erro, "INVALID_PLAN");
    const agora = new Date().toISOString();
    const linha = {
      description: "",
      price_cents: 0,
      billing_interval: "month",
      features_json: "[]",
      limits_json: "{}",
      active: 1,
      public: 1,
      sort_order: 0,
      ...v.dados,
      id: v.dados.code,
      created_at: agora,
      updated_at: agora,
    };
    const out = await db.tx(async (tx) => {
      if (await tx.one("SELECT 1 AS x FROM plans WHERE id = ? OR code = ?", [linha.id, linha.code])) return { conflito: true };
      const cols = Object.keys(linha);
      await tx.run(`INSERT INTO plans (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((c) => linha[c]));
      await auditarPlataforma(tx, req, { action: "plan.create", targetType: "plan", targetId: linha.id, reason, meta: { plano: v.dados } });
      return {};
    }).catch((e) => {
      if (e?.code === "23505") return { conflito: true };
      throw e;
    });
    if (out.conflito) return erro(res, 409, "Já existe um plano com esse código.", "PLAN_CODE_TAKEN");
    const criado = await db.one(`${SELECT_PLANOS} WHERE p.id = ?`, [linha.id]);
    return res.status(201).json({ ok: true, plan: formatPlano(criado) });
  });

  router.put("/plans/:id", soDono, async (req, res) => {
    const reason = motivoDe(req);
    if (!reason) return erro(res, 400, "Informe o motivo (pelo menos 3 caracteres).", "REASON_REQUIRED");
    const v = validarPlano(req.body, { criacao: false });
    if (v.erro) return erro(res, 400, v.erro, "INVALID_PLAN");
    const cols = Object.keys(v.dados);
    if (!cols.length) return erro(res, 400, "Nada para mudar.", "INVALID_PLAN");
    const id = String(req.params.id);
    const achou = await db.tx(async (tx) => {
      const antes = await tx.one(`SELECT * FROM plans WHERE id = ?${forNoKeyUpdate(tx)}`, [id]);
      if (!antes) return false;
      const set = { ...v.dados, updated_at: new Date().toISOString() };
      const ks = Object.keys(set);
      await tx.run(`UPDATE plans SET ${ks.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...ks.map((c) => set[c]), id]);
      const de = Object.fromEntries(cols.map((c) => [c, antes[c]]));
      await auditarPlataforma(tx, req, { action: "plan.update", targetType: "plan", targetId: id, reason, meta: { de, para: v.dados } });
      return true;
    });
    if (!achou) return erro(res, 404, "Plano não encontrado.", "NOT_FOUND");
    return res.json({ ok: true, plan: formatPlano(await db.one(`${SELECT_PLANOS} WHERE p.id = ?`, [id])) });
  });

  // Apagar so plano sem uso. Com assinatura ativa (ou conta nele, ou historico de assinatura),
  // o caminho e desativar (PUT active=false): some das vendas, quem ja tem continua.
  router.delete("/plans/:id", soDono, async (req, res) => {
    const reason = motivoDe(req);
    if (!reason) return erro(res, 400, "Informe o motivo (pelo menos 3 caracteres).", "REASON_REQUIRED");
    const id = String(req.params.id);
    const out = await db
      .tx(async (tx) => {
        const plano = await tx.one(`SELECT * FROM plans WHERE id = ?${forUpdate(tx)}`, [id]);
        if (!plano) return { erro: [404, "Plano não encontrado.", "NOT_FOUND"] };
        // Revisao M7a (I5): o plano padrao (contas sem plano no SaaS) nao se apaga.
        if (id === planoPadrao()) {
          return { erro: [409, "Este é o plano padrão das contas sem plano (PULSO_PLANO_PADRAO): troque a variável antes de apagar.", "PLAN_IS_DEFAULT"] };
        }
        const ativas = await tx.one("SELECT COUNT(*) AS n FROM subscriptions WHERE plan_id = ? AND status IN ('active', 'overdue', 'pending')", [id]);
        if (Number(ativas.n) > 0) {
          return { erro: [409, "Este plano tem assinatura ativa: desative em vez de apagar.", "PLAN_HAS_ACTIVE_SUBSCRIPTION"] };
        }
        const usos = await tx.one(
          "SELECT (SELECT COUNT(*) FROM accounts WHERE plan_id = ?) + (SELECT COUNT(*) FROM subscriptions WHERE plan_id = ?) AS n",
          [id, id],
        );
        if (Number(usos.n) > 0) return { erro: [409, "Este plano está em uso (contas ou histórico de assinatura): desative em vez de apagar.", "PLAN_IN_USE"] };
        await tx.run("DELETE FROM plans WHERE id = ?", [id]);
        await auditarPlataforma(tx, req, { action: "plan.delete", targetType: "plan", targetId: id, reason, meta: { plano: formatPlano(plano) } });
        return {};
      })
      .catch((e) => {
        // Corrida com uma troca de plano: a FK decide.
        if (e?.code === "23503") return { erro: [409, "Este plano está em uso: desative em vez de apagar.", "PLAN_IN_USE"] };
        throw e;
      });
    if (out.erro) return erro(res, out.erro[0], out.erro[1], out.erro[2]);
    return res.json({ ok: true });
  });
}

