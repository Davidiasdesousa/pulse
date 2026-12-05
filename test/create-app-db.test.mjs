import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-unit-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

const dbs = [];

after(async () => {
  for (const db of dbs) {
    try { await db.close(); } catch {}
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function opts(name, extra = {}) {
  return {
    dbPath: path.join(tmpDir, `${name}.sqlite`),
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
    ...extra,
  };
}

test("createApp entrega Db embrulhado", async () => {
  const { db } = await createApp(opts("a"));
  dbs.push(db);
  assert.equal(typeof db.one, "function");
  assert.equal(db.dialect, "sqlite");
  const row = await db.one("SELECT 1 AS n");
  assert.equal(row.n, 1);

  const again = await createApp(opts("b", { db, dbPath: undefined, autoSeed: false }));
  assert.equal(again.db, db, "Db ja embrulhado nao e embrulhado de novo");
});

test("createApp embrulha db cru recebido", async () => {
  const { openDatabase } = await import("../server/db.mjs");
  const raw = openDatabase(path.join(tmpDir, "raw.sqlite"));
  const { db } = await createApp(opts("c", { db: raw, dbPath: undefined, autoSeed: false }));
  dbs.push(db);
  assert.equal(typeof db.one, "function");
  assert.equal(db.raw, raw);
});
