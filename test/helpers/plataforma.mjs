// Fixtures do superadmin (M6-T6..T10): app de pe, usuarios, login e 2FA.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashPassword, makeId } from "../../server/db.mjs";
import { totpGenerate } from "../../server/platform/totp.mjs";
import { emitirCodigoAtivacao } from "../../server/platform/auth.mjs";
import { definirDonoDaConta, inserirClinica } from "./contas.mjs";
import { apagarDbsDeTeste, dbDeTeste } from "./pg.mjs";

export const SENHA = "senha-bem-forte-123";
const fetchReal = globalThis.fetch;

/** Sobe o app num banco de teste. Chame `fechar()` no `after`. `extra` vai para o createApp. */
export async function subirApp(prefixo, extra = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `pulso-${prefixo}-`));
  process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");
  const { createApp } = await import("../../server/index.mjs");
  const created = await createApp({
    db: await dbDeTeste(path.join(tmpDir, `${prefixo}.sqlite`)),
    autoSeed: false,
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
    ...extra,
  });
  const server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  server.keepAliveTimeout = 120_000;
  const base = `http://127.0.0.1:${server.address().port}`;
  const db = created.db;

  /** fetch com cookie e JSON. */
  async function http(metodo, url, { cookie = "", body, headers = {} } = {}) {
    const res = await fetchReal(`${base}${url}`, {
      method: metodo,
      headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { _texto: text };
    }
    return { status: res.status, json, headers: res.headers, setCookies: res.headers.getSetCookie?.() || [] };
  }

  async function criarUsuario(email, { nome = email } = {}) {
    const id = makeId("usr");
    const agora = new Date().toISOString();
    await db.run(
      `INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at, email_verified_at)
       VALUES (?, ?, ?, ?, 'owner', NULL, 1, ?, ?)`,
      [id, nome, email, hashPassword(SENHA), agora, agora],
    );
    return id;
  }

  /** Clinica numa conta, com o usuario como dono (membro owner e dono da conta). */
  async function criarClinicaComDono(clinicId, userId, { accountId } = {}) {
    const conta = await inserirClinica(db, { id: clinicId, name: `Clínica ${clinicId}`, accountId });
    await db.run("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)", [userId, clinicId, new Date().toISOString()]);
    await definirDonoDaConta(db, clinicId, userId);
    return conta;
  }

  async function login(email) {
    const r = await http("POST", "/api/auth/login", { body: { email, password: SENHA } });
    if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(r.json)}`);
    return r.setCookies.map((c) => c.split(";")[0]).join("; ");
  }

  /**
   * Superadmin pronto: usuario, platform_admins, login e TOTP cadastrado (sessao com 2FA).
   * @returns {Promise<{userId: string, cookie: string, secret: string}>}
   */
  async function superadmin(email, role = "owner") {
    const userId = await criarUsuario(email, { nome: `Admin ${role}` });
    await db.run("INSERT INTO platform_admins (user_id, role, created_at) VALUES (?, ?, ?)", [userId, role, new Date().toISOString()]);
    const cookie = await login(email);
    const activationCode = await emitirCodigoAtivacao(db, userId);
    const setup = await http("POST", "/api/platform/auth/totp/setup", { cookie, body: { activationCode } });
    if (setup.status !== 200) throw new Error(`totp/setup: ${setup.status}`);
    const conf = await http("POST", "/api/platform/auth/totp/confirm", { cookie, body: { code: totpGenerate(setup.json.secret) } });
    if (conf.status !== 200) throw new Error(`totp/confirm: ${conf.status} ${JSON.stringify(conf.json)}`);
    return { userId, cookie, secret: setup.json.secret };
  }

  async function fechar() {
    await new Promise((r) => server.close(r));
    try { await db.close(); } catch {}
    await apagarDbsDeTeste();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { app: created.app, db, base, http, criarUsuario, criarClinicaComDono, login, superadmin, fechar, tmpDir };
}
