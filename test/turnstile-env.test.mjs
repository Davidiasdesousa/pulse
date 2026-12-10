// Deploy no InstaCloud: as chaves do Turnstile valem pelos nomes do projeto ou pelos da Bio Leitura.
import { test } from "node:test";
import assert from "node:assert/strict";
import { turnstileSecret, turnstileSiteKey } from "../server/turnstile-env.mjs";

test("turnstile: nomes PULSO_* ganham; TURNSTILE_KEY e TURNSTILE_SECRET valem sem eles", () => {
  assert.equal(turnstileSiteKey({}), "");
  assert.equal(turnstileSecret({}), "");
  assert.equal(turnstileSiteKey({ TURNSTILE_KEY: "0x4site" }), "0x4site");
  assert.equal(turnstileSecret({ TURNSTILE_SECRET: "0x4secret" }), "0x4secret");
  assert.equal(turnstileSiteKey({ PULSO_TURNSTILE_SITE_KEY: "a", TURNSTILE_KEY: "b" }), "a");
  assert.equal(turnstileSecret({ PULSO_TURNSTILE_SECRET: "a", TURNSTILE_SECRET: "b" }), "a");
  assert.equal(turnstileSecret({ TURNSTILE_SECRET: "  " }), "");
});
