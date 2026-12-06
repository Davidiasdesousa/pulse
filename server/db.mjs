import crypto from "node:crypto";

export function makeId(prefix = "id") {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

export function makeToken(bytes = 18) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function hashSecret(value) {
  return crypto.createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

// Hash de senha: scrypt com parametros OWASP (N=2^17, r=8, p=1 ~ 128 MiB por calculo).
// Formato versionado: scrypt2$N$r$p$salt$hash. O formato antigo "scrypt$salt$hash"
// continua sendo aceito e e re-hasheado automaticamente no proximo login.
const SCRYPT_N = 2 ** 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

function scryptOptions(N, r, p) {
  return { N, r, p, maxmem: SCRYPT_MAXMEM };
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto
    .scryptSync(String(password), salt, SCRYPT_KEYLEN, scryptOptions(SCRYPT_N, SCRYPT_R, SCRYPT_P))
    .toString("hex");
  return `scrypt2$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived}`;
}

/** Versao assincrona de hashPassword (thread pool do libuv): cadastro e redefinicao nao travam o servidor. */
export function hashPasswordAsync(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, SCRYPT_KEYLEN, scryptOptions(SCRYPT_N, SCRYPT_R, SCRYPT_P), (err, derived) => {
      if (err) return reject(err);
      resolve(`scrypt2$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived.toString("hex")}`);
    });
  });
}

function parsePasswordHash(storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length === 3 && parts[0] === "scrypt") {
    return { N: 16384, r: 8, p: 1, salt: parts[1], expectedHex: parts[2], legacy: true };
  }
  if (parts.length === 6 && parts[0] === "scrypt2") {
    const [, N, r, p, salt, expectedHex] = parts;
    const n = Number(N);
    const rr = Number(r);
    const pp = Number(p);
    if (!Number.isInteger(n) || !Number.isInteger(rr) || !Number.isInteger(pp)) return null;
    if (n > 2 ** 20 || rr > 32 || pp > 16) return null; // evita hash forjado que trava o servidor
    return { N: n, r: rr, p: pp, salt, expectedHex, legacy: false };
  }
  return null;
}

export function verifyPassword(password, storedHash) {
  const parsed = parsePasswordHash(storedHash);
  if (!parsed) return false;
  const expected = Buffer.from(parsed.expectedHex, "hex");
  if (!expected.length) return false;
  const derived = crypto.scryptSync(
    String(password),
    parsed.salt,
    expected.length,
    scryptOptions(parsed.N, parsed.r, parsed.p),
  );
  return crypto.timingSafeEqual(derived, expected);
}

/** Versao assincrona (thread pool do libuv): nao trava o servidor durante o login. */
export function verifyPasswordAsync(password, storedHash) {
  return new Promise((resolve) => {
    const parsed = parsePasswordHash(storedHash);
    if (!parsed) return resolve(false);
    const expected = Buffer.from(parsed.expectedHex, "hex");
    if (!expected.length) return resolve(false);
    crypto.scrypt(
      String(password),
      parsed.salt,
      expected.length,
      scryptOptions(parsed.N, parsed.r, parsed.p),
      (err, derived) => {
        if (err) return resolve(false);
        resolve(crypto.timingSafeEqual(derived, expected));
      },
    );
  });
}

export function passwordNeedsRehash(storedHash) {
  const parsed = parsePasswordHash(storedHash);
  if (!parsed) return true;
  return parsed.legacy || parsed.N < SCRYPT_N || parsed.r < SCRYPT_R;
}

// Hash usado quando o e-mail nao existe: o login gasta o mesmo tempo e nao revela
// quais e-mails estao cadastrados (anti-enumeracao por tempo de resposta).
let dummyHash = null;
export function getDummyPasswordHash() {
  if (!dummyHash) dummyHash = hashPassword(crypto.randomBytes(16).toString("hex"));
  return dummyHash;
}

export function safeJsonParse(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function normalizePhoneDigits(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("55") && digits.length >= 12) return digits;
  if (digits.length === 10 || digits.length === 11) return "55" + digits;
  return digits;
}

/**
 * Migracao de isolamento multi-clinica: usuarios criados antes da tabela clinic_members
 * (sem nenhum vinculo) passam a ser membros das clinicas que ja existiam, mantendo o
 * comportamento antigo para quem ja usa. Usuarios novos so enxergam clinicas vinculadas.
 */
export async function backfillClinicMembers(db) {
  // Revisao M11 (dados menor 1): no SaaS nao ha banco antigo do Pulso; o backfill faria do
  // superadmin (criado sem vinculo) dono das clinicas de exemplo. (Sem importar contas.mjs, que
  // importa este arquivo.)
  if (process.env.PULSO_SAAS === "1") return 0;
  // So no banco antigo, quando a tabela de vinculos ainda esta vazia. Depois disso, quem
  // fica sem vinculo foi tirado da clinica de proposito e nao pode voltar sozinho.
  if (await db.one("SELECT 1 FROM clinic_members LIMIT 1", [])) return 0;
  // Admin da plataforma nunca vira membro de clinica por aqui.
  const orphans = await db.all(`
      SELECT u.id, u.role FROM users u
      WHERE u.active = 1 AND NOT EXISTS (SELECT 1 FROM clinic_members m WHERE m.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM platform_admins p WHERE p.user_id = u.id)
    `, []);
  if (!orphans.length) return 0;
  const clinics = await db.all("SELECT id FROM clinics", []);
  const nowIso = new Date().toISOString();
  for (const user of orphans) {
    for (const clinic of clinics) {
      await db.run(
        "INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
        [user.id, clinic.id, user.role || "owner", nowIso],
      );
    }
  }
  return orphans.length;
}

export const TABLE_NAMES = [
  "clinics",
  "professionals",
  "services",
  "patients",
  "appointments",
  "clinical_notes",
  "proposals",
  "transactions",
  "recovery_actions",
  "webhooks",
  "webhook_logs",
  "users",
  "sessions",
  "api_keys",
  "clinic_members",
  "audit_log",
  "wa_connections",
  "wa_contacts",
  "wa_messages",
];