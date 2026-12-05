import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/index.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-unit-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpDir, ".secret.key");

let server;
let db;

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { await db?.close?.(); } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("createApp sobe e /api/health responde ok", async () => {
  const created = await createApp({
    dbPath: path.join(tmpDir, "unit.sqlite"),
    silent: true,
    whatsappDir: tmpDir,
    examesDir: path.join(tmpDir, "exames"),
    midiaDir: path.join(tmpDir, "midia"),
  });
  db = created.db;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
});
