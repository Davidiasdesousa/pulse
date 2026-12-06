import express from "express";
import fs from "node:fs";
import path from "node:path";
import { createActiveClinicMiddleware, createRequireAuth, hasAccess } from "./auth.mjs";
import { makeId, safeJsonParse } from "./db.mjs";
import { audit } from "./security.mjs";
import { forNoKeyUpdate } from "./data/locks.mjs";

/*
 * Fotos públicas da clínica: logo, capa do site, galeria e foto dos profissionais,
 * além da foto de cada pessoa da equipe no "Meu perfil".
 *
 * São imagens que aparecem no site aberto, então ficam fora dos arquivos de paciente
 * (data/midia/<clínica>/...) e são servidas em /midia. Só entra JPG, PNG ou WEBP
 * de verdade (confere os primeiros bytes), até 5 MB.
 */

const TIPOS = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_GALERIA = 8;

function imagemDeVerdade(mime, buf) {
  if (mime === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === "image/png") return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (mime === "image/webp") return buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP";
  return false;
}

export function ensureMidiaSchema(raw) {
  const cols = (t) => raw.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  if (!cols("clinics").includes("logo_url")) raw.exec("ALTER TABLE clinics ADD COLUMN logo_url TEXT NOT NULL DEFAULT ''");
  if (!cols("users").includes("avatar_url")) raw.exec("ALTER TABLE users ADD COLUMN avatar_url TEXT NOT NULL DEFAULT ''");
}

/** Arquivos em /midia: imagem pura, sem rodar nada. */
export function createMidiaStatic(midiaDir) {
  fs.mkdirSync(midiaDir, { recursive: true });
  const servir = express.static(midiaDir, {
    maxAge: "1d",
    index: false,
    dotfiles: "deny",
    fallthrough: false,
    setHeaders(res) {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    },
  });
  return (req, res, next) => {
    if (!/^\/[\w-]+\/img_[\w-]+\.(jpg|png|webp)$/.test(req.path)) return res.status(404).end();
    return servir(req, res, next);
  };
}

export function createMidiaRouter(db, { midiaDir }) {
  if (db.dialect === "sqlite") ensureMidiaSchema(db.raw); // M2-T7: remover ramo sqlite (Postgres: migracoes)
  const router = express.Router();
  router.use(express.json({ limit: "8mb" }));
  router.use(createRequireAuth(db));
  router.use(createActiveClinicMiddleware(db));

  const salvar = (req, res) => {
    const f = req.body?.file || {};
    const ext = TIPOS[f.mime];
    if (!ext) {
      res.status(400).json({ error: "Envie uma foto JPG, PNG ou WEBP.", code: "INVALID_FILE" });
      return null;
    }
    const buf = Buffer.from(String(f.dataBase64 || ""), "base64");
    if (!buf.length || buf.length > MAX_BYTES) {
      res.status(400).json({ error: "A foto está vazia ou passa de 5 MB.", code: "INVALID_FILE" });
      return null;
    }
    if (!imagemDeVerdade(f.mime, buf)) {
      res.status(400).json({ error: "O arquivo não é uma imagem de verdade.", code: "INVALID_FILE" });
      return null;
    }
    const pasta = req.clinic.id.replace(/[^\w-]/g, "");
    const dir = path.join(midiaDir, pasta);
    fs.mkdirSync(dir, { recursive: true });
    const nome = `${makeId("img")}${ext}`;
    fs.writeFileSync(path.join(dir, nome), buf);
    return `/midia/${pasta}/${nome}`;
  };

  /** Apaga do disco uma foto antiga desta clínica (nunca as fotos padrão em /clinica). */
  const apagarAntiga = (req, url) => {
    const pasta = req.clinic.id.replace(/[^\w-]/g, "");
    if (!url || !String(url).startsWith(`/midia/${pasta}/`)) return;
    const fp = path.resolve(midiaDir, String(url).replace(/^\/midia\//, ""));
    if (fp.startsWith(path.resolve(midiaDir) + path.sep)) fs.rmSync(fp, { force: true });
  };

  const negar = (res, msg = "Só a gestão troca as fotos da clínica.") => res.status(403).json({ error: msg, code: "ROLE_FORBIDDEN" });

  const fotosDaClinica = async (clinicId) => {
    const c = await db.one("SELECT logo_url, hero_image, gallery_json FROM clinics WHERE id = ?", [clinicId]);
    const profs = await db.all("SELECT id, name, role, avatar_url FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY name", [clinicId]);
    return {
      logoUrl: c?.logo_url || "",
      heroImage: c?.hero_image || "",
      gallery: safeJsonParse(c?.gallery_json, []).filter((g) => g && g.url),
      professionals: profs.map((p) => ({ id: p.id, name: p.name, role: p.role, avatarUrl: p.avatar_url || "" })),
    };
  };

  // Fotos da clínica (logo, capa, galeria, equipe) para a tela de fotos.
  router.get("/", async (req, res) => {
    if (!hasAccess(req)) return negar(res);
    return res.json(await fotosDaClinica(req.clinic.id));
  });

  // Trocar logo, capa, colocar na galeria ou trocar a foto de um profissional.
  router.post("/", async (req, res) => {
    const alvo = String(req.body?.alvo || "");
    if (!["logo", "capa", "galeria", "profissional"].includes(alvo)) return res.status(400).json({ error: "Diga onde a foto vai.", code: "INVALID_TARGET" });
    if (!hasAccess(req)) return negar(res);
    // Leitura da clinica, limite da galeria e gravacao juntos (D20). A foto antiga so sai do disco depois do commit.
    const out = await db.tx(async (tx) => {
      // Linha da clinica travada (D20); NO KEY: nao barra INSERT de quem referencia a clinica.
      const clinic = await tx.one(`SELECT * FROM clinics WHERE id = ?${forNoKeyUpdate(tx)}`, [req.clinic.id]);
      let prof = null;
      if (alvo === "profissional") {
        prof = await tx.one("SELECT id, avatar_url FROM professionals WHERE id = ? AND clinic_id = ?", [String(req.body?.professionalId || ""), req.clinic.id]);
        if (!prof) return { status: 404, body: { error: "Profissional não encontrado.", code: "NOT_FOUND" } };
      }
      if (alvo === "galeria" && safeJsonParse(clinic.gallery_json, []).length >= MAX_GALERIA) {
        return { status: 400, body: { error: `A galeria tem no máximo ${MAX_GALERIA} fotos. Tire uma antes.`, code: "GALLERY_FULL" } };
      }
      const url = salvar(req, res);
      if (!url) return { enviada: true };
      const agora = new Date().toISOString();
      let antiga = null;
      if (alvo === "logo") {
        antiga = clinic.logo_url;
        await tx.run("UPDATE clinics SET logo_url = ?, updated_at = ? WHERE id = ?", [url, agora, clinic.id]);
      } else if (alvo === "capa") {
        antiga = clinic.hero_image;
        await tx.run("UPDATE clinics SET hero_image = ?, updated_at = ? WHERE id = ?", [url, agora, clinic.id]);
      } else if (alvo === "galeria") {
        const alt = String(req.body?.legenda || "").trim().slice(0, 120) || `Foto da ${clinic.name}`;
        const g = [...safeJsonParse(clinic.gallery_json, []), { url, alt }];
        await tx.run("UPDATE clinics SET gallery_json = ?, updated_at = ? WHERE id = ?", [JSON.stringify(g), agora, clinic.id]);
      } else if (prof) {
        antiga = prof.avatar_url;
        await tx.run("UPDATE professionals SET avatar_url = ? WHERE id = ?", [url, prof.id]);
      }
      return { status: 201, url, antiga, profId: prof?.id || null };
    });
    if (out.enviada) return undefined;
    if (out.status !== 201) return res.status(out.status).json(out.body);
    apagarAntiga(req, out.antiga);
    await audit(db, req, "midia.updated", { meta: { alvo, professionalId: out.profId } });
    return res.status(201).json({ url: out.url, ...(await fotosDaClinica(req.clinic.id)) });
  });

  // Tirar o logo ou uma foto da galeria.
  router.delete("/", async (req, res) => {
    if (!hasAccess(req)) return negar(res);
    const alvo = String(req.body?.alvo || "");
    // Leitura da galeria e gravacao juntas: remocoes simultaneas nao perdem uma a outra (D20). O arquivo sai depois do commit.
    const out = await db.tx(async (tx) => {
      // Linha da clinica travada (D20); NO KEY: nao barra INSERT de quem referencia a clinica.
      const clinic = await tx.one(`SELECT * FROM clinics WHERE id = ?${forNoKeyUpdate(tx)}`, [req.clinic.id]);
      if (alvo === "logo") {
        await tx.run("UPDATE clinics SET logo_url = '' WHERE id = ?", [clinic.id]);
        return { status: 200, antiga: clinic.logo_url };
      }
      if (alvo === "galeria") {
        const url = String(req.body?.url || "");
        const g = safeJsonParse(clinic.gallery_json, []);
        if (!g.some((x) => x.url === url)) return { status: 404, body: { error: "Foto não está na galeria.", code: "NOT_FOUND" } };
        await tx.run("UPDATE clinics SET gallery_json = ? WHERE id = ?", [JSON.stringify(g.filter((x) => x.url !== url)), clinic.id]);
        return { status: 200, antiga: url };
      }
      return { status: 400, body: { error: "Diga qual foto tirar.", code: "INVALID_TARGET" } };
    });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    apagarAntiga(req, out.antiga);
    await audit(db, req, "midia.removed", { meta: { alvo } });
    return res.json(await fotosDaClinica(req.clinic.id));
  });

  // Minha foto: cada pessoa troca a própria. Quem atende troca também a foto pública do site.
  router.post("/minha-foto", async (req, res) => {
    const url = salvar(req, res);
    if (!url) return undefined;
    const u = await db.one("SELECT avatar_url FROM users WHERE id = ?", [req.user.id]);
    apagarAntiga(req, u?.avatar_url);
    await db.run("UPDATE users SET avatar_url = ? WHERE id = ?", [url, req.user.id]);
    if (req.professionalId) {
      const p = await db.one("SELECT avatar_url FROM professionals WHERE id = ? AND clinic_id = ?", [req.professionalId, req.clinic.id]);
      if (p && p.avatar_url !== u?.avatar_url) apagarAntiga(req, p.avatar_url);
      await db.run("UPDATE professionals SET avatar_url = ? WHERE id = ? AND clinic_id = ?", [url, req.professionalId, req.clinic.id]);
    }
    await audit(db, req, "me.photo_updated", { meta: { professionalId: req.professionalId || null } });
    return res.status(201).json({ avatarUrl: url });
  });

  return router;
}
