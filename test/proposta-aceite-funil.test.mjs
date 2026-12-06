// DUVIDAS Q31 (resolvida na revisao M11): o aceite de proposta pelo link publico gravava a etapa
// 'active_patient', que nao existe no funil, e o paciente sumia das colunas do CRM. Agora usa
// 'em_tratamento', como o aceite pelo painel: so promove (nao rebaixa quem ja esta em Retorno VIP)
// e registra a passagem no historico. A migracao 7002 corrige os registros antigos.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { subirApp } from "./helpers/plataforma.mjs";

process.env.PULSO_PUBLICO_ESCRITAS_POR_MIN = "100000";

const RAIZ = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
let S;
const agora = () => new Date().toISOString();

before(async () => {
  S = await subirApp("proposta-funil");
  const dono = await S.criarUsuario("dono@funil.test");
  await S.criarClinicaComDono("cli_funil", dono);
});
after(async () => {
  await S?.fechar();
});

async function pacienteComProposta(sufixo, stage) {
  await S.db.run(
    "INSERT INTO patients (id, clinic_id, name, phone, stage, stage_history_json, created_at, updated_at) VALUES (?, 'cli_funil', ?, ?, ?, '[]', ?, ?)",
    [`pat_${sufixo}`, `Paciente ${sufixo}`, `119600000${sufixo.charCodeAt(0) % 100}`, stage, agora(), agora()],
  );
  await S.db.run(
    `INSERT INTO proposals (id, clinic_id, patient_id, token, title, items_json, total_cents, final_cents, status, created_at, updated_at)
     VALUES (?, 'cli_funil', ?, ?, 'Plano de tratamento', '[]', 50000, 50000, 'sent', ?, ?)`,
    [`prp_${sufixo}`, `pat_${sufixo}`, `prp_tok_${sufixo}`, agora(), agora()],
  );
  return `prp_tok_${sufixo}`;
}

const aceitar = (token) => S.http("POST", `/api/public/proposal/${token}`, { body: { action: "accept" } });
const paciente = (sufixo) => S.db.one("SELECT stage, stage_history_json FROM patients WHERE id = ?", [`pat_${sufixo}`]);

test("aceite pelo link publico leva o paciente para Em Tratamento, com a passagem no historico", async () => {
  const token = await pacienteComProposta("a", "avaliado");
  const r = await aceitar(token);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const p = await paciente("a");
  assert.equal(p.stage, "em_tratamento");
  const ultima = JSON.parse(p.stage_history_json).at(-1);
  assert.equal(ultima.from, "avaliado");
  assert.equal(ultima.stage, "em_tratamento");
  assert.match(ultima.note, /Proposta aceita: Plano de tratamento/);
});

test("aceite pelo link publico nao rebaixa quem ja esta em Retorno VIP", async () => {
  const token = await pacienteComProposta("b", "retorno_vip");
  assert.equal((await aceitar(token)).status, 200);
  const p = await paciente("b");
  assert.equal(p.stage, "retorno_vip");
  assert.deepEqual(JSON.parse(p.stage_history_json), []);
});

test("migracao 7002: 'active_patient' antigo vira 'em_tratamento' (etapa e historico)", async () => {
  await S.db.run(
    `INSERT INTO patients (id, clinic_id, name, phone, stage, stage_history_json, created_at, updated_at)
     VALUES ('pat_legado', 'cli_funil', 'Legado', '11955550001', 'active_patient', ?, ?, ?)`,
    [JSON.stringify([{ stage: "avaliado", at: agora() }, { stage: "active_patient", at: agora(), note: 'Aceitou proposta "X"' }]), agora(), agora()],
  );
  const arquivo = fs.readdirSync(path.join(RAIZ, "server", "migrations")).find((f) => f.startsWith("20261206T7002_"));
  assert.ok(arquivo, "migracao 20261206T7002_ existe");
  await S.db.script(fs.readFileSync(path.join(RAIZ, "server", "migrations", arquivo), "utf8"));
  const p = await S.db.one("SELECT stage, stage_history_json FROM patients WHERE id = 'pat_legado'");
  assert.equal(p.stage, "em_tratamento");
  const h = JSON.parse(p.stage_history_json);
  assert.deepEqual(h.map((e) => e.stage), ["avaliado", "em_tratamento"]);
  assert.equal(h[1].note, 'Aceitou proposta "X"');
});
