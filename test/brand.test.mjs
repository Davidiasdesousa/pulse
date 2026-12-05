import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("index.html usa a marca Bio Leitura", () => {
  const html = fs.readFileSync("index.html", "utf8");
  assert.match(html, /<title>[^<]*Bio Leitura[^<]*<\/title>/);
  assert.ok(html.includes('href="/favicon.ico"'));
  assert.ok(!html.includes("Pulso"));
});

test("páginas públicas sem a marca antiga", () => {
  for (const f of ["public/privacidade.html", "public/termos-de-uso.html"]) {
    assert.doesNotMatch(fs.readFileSync(f, "utf8"), /\bPulso\b/, f);
  }
});

test("logo e ícone existem", () => {
  assert.ok(fs.existsSync("public/brand/logo.png"));
  assert.ok(fs.existsSync("public/favicon.ico"));
});
