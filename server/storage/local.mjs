/*
 * Driver `local` do storage (M4-T1): um arquivo por chave debaixo de `dir`. Para dev, testes e
 * instalacao de um servidor so (com mais de uma replica, `dir` precisa ser um volume comum).
 * Gravacao atomica (arquivo temporario + rename): quem le nunca ve arquivo pela metade.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StorageNotFoundError, assertKey, assertPrefix, contentTypeFromKey } from "./common.mjs";

/** @returns {import("./common.mjs").Storage} */
export function createLocalStorage({ dir }) {
  if (!dir) throw new TypeError("Storage local sem pasta (PULSO_STORAGE_DIR).");
  const root = path.resolve(dir);

  const caminho = (key) => {
    const fp = path.resolve(root, assertKey(key));
    // assertKey ja barra `..`; a conferencia aqui e a segunda trava.
    if (!fp.startsWith(root + path.sep)) throw new TypeError("Chave de storage fora da pasta.");
    return fp;
  };

  return {
    driver: "local",

    async put(key, buf, { contentType: _ignorado } = {}) {
      const fp = caminho(key);
      await fs.promises.mkdir(path.dirname(fp), { recursive: true, mode: 0o700 });
      const tmp = `${fp}.tmp-${crypto.randomBytes(6).toString("hex")}`;
      try {
        await fs.promises.writeFile(tmp, buf, { mode: 0o600 });
        await fs.promises.rename(tmp, fp);
      } catch (err) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    },

    async getStream(key) {
      const fp = caminho(key);
      let st;
      try {
        st = await fs.promises.stat(fp);
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw new StorageNotFoundError(key);
        throw err;
      }
      if (!st.isFile()) throw new StorageNotFoundError(key);
      return { stream: fs.createReadStream(fp), contentType: contentTypeFromKey(key), size: st.size };
    },

    async del(key) {
      await fs.promises.rm(caminho(key), { force: true });
    },

    /** A pasta existe (cria se faltar) e da para ler e gravar nela: boot e /api/ready. */
    async check() {
      await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
      await fs.promises.access(root, fs.constants.R_OK | fs.constants.W_OK);
    },

    /** Objetos sob o prefixo (arquivos temporarios da gravacao atomica ficam de fora). */
    async list(prefix) {
      const p = assertPrefix(prefix);
      const base = caminho(p.slice(0, -1));
      const out = [];
      async function andar(dir, rel) {
        let itens;
        try {
          itens = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch (err) {
          if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return;
          throw err;
        }
        for (const it of itens) {
          const r = `${rel}${it.name}`;
          if (it.isDirectory()) await andar(path.join(dir, it.name), `${r}/`);
          else if (it.isFile() && !/\.tmp-[0-9a-f]+$/.test(it.name)) {
            const st = await fs.promises.stat(path.join(dir, it.name));
            out.push({ key: `${p}${r}`, size: st.size });
          }
        }
      }
      await andar(base, "");
      return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },

    async exists(key) {
      try {
        return (await fs.promises.stat(caminho(key))).isFile();
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
        throw err;
      }
    },
  };
}
