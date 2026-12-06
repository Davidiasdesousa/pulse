import express from "express";
import fs from "node:fs";
import path from "node:path";
import { createActiveClinicMiddleware, createRequireAuth, hasAccess } from "./auth.mjs";
import { makeId, safeJsonParse } from "./db.mjs";
import { audit } from "./security.mjs";
import { chaveDoUsuario, createStorage, isNotFound, pipeToResponse, storageKey } from "./storage/index.mjs";
import { forNoKeyUpdate } from "./data/locks.mjs";
import { apagarOuAgendar, chaveEmUso, guardarUpload } from "./storage/limpeza.mjs";

/*
 * Fotos públicas da clínica: logo, capa do site, galeria e foto dos profissionais,
 * além da foto de cada pessoa da equipe no "Meu perfil".
 *
 * São imagens que aparecem no site aberto, então ficam fora dos arquivos de paciente:
 * no storage (M4-T3), na chave `clinics/<clínica>/site/img_<id>.<ext>`, e são servidas em
 * `/midia/<clínica>/img_<id>.<ext>` (a URL guardada no banco não mudou). Só entra JPG, PNG ou
 * WEBP de verdade (confere os primeiros bytes), até 5 MB. O prefixo `site/` é o único que o
 * storage entrega sem login.
 *
 * Revisão M11 (filas, menor 8): a foto da pessoa (`users.avatar_url`, a mesma em todas as clínicas
 * dela) fica em `users/<userId>/img_<id>.<ext>`, servida em `/midia/usuarios/<userId>/...`, fora
 * do prefixo de qualquer clínica: o purge de uma clínica não apaga a foto de quem está em outra.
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

const TIPO_DA_EXT = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
const URL_RE = /^\/([\w-]+)\/(img_[\w-]+\.(jpg|png|webp))$/;
/** Foto da pessoa (revisão M11, menor 8): `/usuarios/<userId>/img_<id>.<ext>`. */
const URL_USUARIO_RE = /^\/usuarios\/([\w-]+)\/(img_[\w-]+\.(jpg|png|webp))$/;

/** URL pública de qualquer foto (da clínica ou da pessoa) -> chave no storage; null se não é uma. */
function chaveDeQualquerUrl(url) {
  const sem = String(url || "").replace(/^\/midia/, "");
  const u = URL_USUARIO_RE.exec(sem);
  if (u) return chaveDoUsuario(u[1], u[2]);
  const m = URL_RE.exec(sem);
  return m ? storageKey(m[1], "site", m[2]) : null;
}

/** URL pública da foto -> chave no storage (só fotos da própria clínica, prefixo `site/`). */
function chaveDaUrl(url, pasta) {
  const m = URL_RE.exec(String(url || "").replace(/^\/midia/, ""));
  if (!m || m[1] !== pasta) return null;
  return storageKey(pasta, "site", m[2]);
}

/**
 * Leitura pública de /midia (M4-T3): só `clinics/<clínica>/site/img_*` do storage, imagem pura,
 * sem rodar nada, com `Cache-Control: public, max-age=86400`. Foto gravada em disco antes do M4
 * (`midiaDir`) ainda é servida se não estiver no storage.
 *
 * @param {{ storage?: import("./storage/common.mjs").Storage, midiaDir?: string, log?: any }} [opts]
 */
export function createMidiaStatic({ storage = createStorage(), midiaDir = null, log = console, db = null } = {}) {
  const legado = midiaDir
    ? express.static(midiaDir, {
        maxAge: "1d",
        index: false,
        dotfiles: "deny",
        fallthrough: false,
        setHeaders(res) {
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
        },
      })
    : null;
  /** Foto da pessoa: no host de uma clínica, só a de quem é da equipe dela. */
  const fotoDaPessoa = async (req, res, u) => {
    const doHost = req.hostInfo?.clinic;
    if (doHost) {
      const membro = db ? await db.one("SELECT 1 AS ok FROM clinic_members WHERE user_id = ? AND clinic_id = ?", [u[1], doHost.id]).catch(() => null) : null;
      if (!membro) return res.status(404).end();
    }
    let obj = null;
    try {
      obj = await storage.getStream(chaveDoUsuario(u[1], u[2]));
    } catch (err) {
      if (!isNotFound(err)) {
        log.error?.(`[midia] storage falhou ao ler usuarios/${u[1]}/${u[2]}: ${err?.message || err}`);
        return res.status(503).end();
      }
    }
    if (!obj) return res.status(404).end();
    res.setHeader("Content-Type", TIPO_DA_EXT[u[3]]);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    return pipeToResponse(res, obj, { head: req.method === "HEAD" });
  };
  return async (req, res, next) => {
    const u = URL_USUARIO_RE.exec(req.path);
    if (u) {
      if (req.method !== "GET" && req.method !== "HEAD") return res.status(405).end();
      return fotoDaPessoa(req, res, u);
    }
    const m = URL_RE.exec(req.path);
    if (!m) return res.status(404).end();
    if (req.method !== "GET" && req.method !== "HEAD") return res.status(405).end();
    // No host de uma clinica (M10-T1), so as fotos dela: o host de A nao serve arquivo de B.
    const doHost = req.hostInfo?.clinic;
    if (doHost && doHost.id !== m[1]) return res.status(404).end();
    let obj = null;
    try {
      obj = await storage.getStream(storageKey(m[1], "site", m[2]));
    } catch (err) {
      if (!isNotFound(err)) {
        log.error?.(`[midia] storage falhou ao ler ${m[1]}/${m[2]}: ${err?.message || err}`);
        return res.status(503).end();
      }
    }
    if (!obj) return legado ? legado(req, res, next) : res.status(404).end();
    res.setHeader("Content-Type", TIPO_DA_EXT[m[3]]);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    return pipeToResponse(res, obj, { head: req.method === "HEAD" });
  };
}

/**
 * @param {any} db
 * @param {{ midiaDir?: string, storage?: import("./storage/common.mjs").Storage, log?: any }} [opts]
 *   `midiaDir`: só para apagar foto antiga gravada em disco antes do M4.
 */
export function createMidiaRouter(db, { midiaDir = null, storage = createStorage(), log = console } = {}) {
  const router = express.Router();
  router.use(express.json({ limit: "8mb" }));
  router.use(createRequireAuth(db));
  router.use(createActiveClinicMiddleware(db));

  const pastaDa = (req) => req.clinic.id.replace(/[^\w-]/g, "");

  /** Confere a foto do corpo (tipo, tamanho, primeiros bytes). Responde 400 e devolve null se não serve. */
  const lerFoto = (req, res) => {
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
    return { buf, ext, mime: f.mime };
  };

  /** Sobe a foto para o storage (fora de tx) e devolve a URL pública; null se o storage falhou (503 enviado). */
  const subir = async (req, res, foto) => {
    const pasta = pastaDa(req);
    const nome = `${makeId("img")}${foto.ext}`;
    const key = storageKey(pasta, "site", nome);
    try {
      await storage.put(key, foto.buf, { contentType: foto.mime });
    } catch (err) {
      log.error?.(`[midia] storage falhou ao gravar ${key}: ${err?.message || err}`);
      res.status(503).json({ error: "Não deu para guardar a foto agora. Tente de novo em instantes.", code: "STORAGE_UNAVAILABLE" });
      return null;
    }
    // Se o processo cair antes do commit, a guarda apaga a foto que ninguém referencia (revisão do M4, M1).
    await guardarUpload(db, key, log);
    return `/midia/${pasta}/${nome}`;
  };

  /**
   * Apaga uma foto antiga desta clínica (nunca as fotos padrão em /clinica). Falha do storage vira
   * job `storage.del` com retentativa (revisão do M4, M1); a do disco antigo só vai para o log.
   */
  const apagarAntiga = async (req, url) => {
    const pasta = pastaDa(req);
    if (!url || !String(url).startsWith(`/midia/${pasta}/`)) return;
    try {
      const key = chaveDaUrl(url, pasta);
      if (key) await apagarOuAgendar(storage, db, key, log);
      // Foto gravada em disco antes do M4.
      if (midiaDir) {
        const fp = path.resolve(midiaDir, String(url).replace(/^\/midia\//, ""));
        if (fp.startsWith(path.resolve(midiaDir) + path.sep)) await fs.promises.rm(fp, { force: true });
      }
    } catch (err) {
      log.error?.(`[midia] não apagou ${url}: ${err?.message || err}`);
    }
  };

  /**
   * Revisão M11 (filas, menor 8): apaga a foto de qualquer prefixo (da pessoa ou de uma clínica,
   * inclusive de outra clínica que não a ativa) só se nada mais no banco aponta para ela (a foto
   * da pessoa costuma ser também a do profissional no site). Depois do commit; falha do storage
   * vira `storage.del` com retentativa.
   */
  const apagarSeSemUso = async (url) => {
    if (!url) return;
    try {
      const key = chaveDeQualquerUrl(url);
      if (!key || (await chaveEmUso(db, key))) return;
      await apagarOuAgendar(storage, db, key, log);
    } catch (err) {
      log.error?.(`[midia] não apagou ${url}: ${err?.message || err}`);
    }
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
    // Conferências antes de subir a foto (a tx refaz): profissional existe e a galeria tem vaga.
    if (alvo === "profissional" && !(await db.one("SELECT id FROM professionals WHERE id = ? AND clinic_id = ?", [String(req.body?.professionalId || ""), req.clinic.id]))) {
      return res.status(404).json({ error: "Profissional não encontrado.", code: "NOT_FOUND" });
    }
    if (alvo === "galeria") {
      const c = await db.one("SELECT gallery_json FROM clinics WHERE id = ?", [req.clinic.id]);
      if (safeJsonParse(c?.gallery_json, []).length >= MAX_GALERIA) {
        return res.status(400).json({ error: `A galeria tem no máximo ${MAX_GALERIA} fotos. Tire uma antes.`, code: "GALLERY_FULL" });
      }
    }
    const foto = lerFoto(req, res);
    if (!foto) return undefined;
    // A foto sobe para o storage antes da tx (nada de I/O externo dentro dela); se a tx recusar, sai.
    const url = await subir(req, res, foto);
    if (!url) return undefined;
    // Leitura da clinica, limite da galeria e gravacao juntos (D20). A foto antiga so sai do storage depois do commit.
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
    if (out.status !== 201) {
      await apagarAntiga(req, url);
      return res.status(out.status).json(out.body);
    }
    await apagarAntiga(req, out.antiga);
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
    await apagarAntiga(req, out.antiga);
    await audit(db, req, "midia.removed", { meta: { alvo } });
    return res.json(await fotosDaClinica(req.clinic.id));
  });

  // Minha foto: cada pessoa troca a própria. Quem atende troca também a foto pública do site.
  router.post("/minha-foto", async (req, res) => {
    const foto = lerFoto(req, res);
    if (!foto) return undefined;
    // Revisão M11 (filas, menor 8): em `users/<userId>/`, não no prefixo da clínica ativa.
    const nome = `${makeId("img")}${foto.ext}`;
    const key = chaveDoUsuario(req.user.id, nome);
    try {
      await storage.put(key, foto.buf, { contentType: foto.mime });
    } catch (err) {
      log.error?.(`[midia] storage falhou ao gravar ${key}: ${err?.message || err}`);
      return res.status(503).json({ error: "Não deu para guardar a foto agora. Tente de novo em instantes.", code: "STORAGE_UNAVAILABLE" });
    }
    await guardarUpload(db, key, log);
    const url = `/midia/usuarios/${String(req.user.id).replace(/[^\w-]/g, "")}/${nome}`;
    const u = await db.one("SELECT avatar_url FROM users WHERE id = ?", [req.user.id]);
    await db.run("UPDATE users SET avatar_url = ? WHERE id = ?", [url, req.user.id]);
    let antigaDoProf = null;
    if (req.professionalId) {
      const p = await db.one("SELECT avatar_url FROM professionals WHERE id = ? AND clinic_id = ?", [req.professionalId, req.clinic.id]);
      if (p && p.avatar_url !== u?.avatar_url) antigaDoProf = p.avatar_url;
      await db.run("UPDATE professionals SET avatar_url = ? WHERE id = ? AND clinic_id = ?", [url, req.professionalId, req.clinic.id]);
    }
    // As fotos antigas saem depois de o banco apontar para a nova (se mais nada aponta para elas).
    await apagarSeSemUso(u?.avatar_url);
    if (antigaDoProf) await apagarSeSemUso(antigaDoProf);
    await audit(db, req, "me.photo_updated", { meta: { professionalId: req.professionalId || null } });
    return res.status(201).json({ avatarUrl: url });
  });

  return router;
}
