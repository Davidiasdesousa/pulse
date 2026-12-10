// Deploy no InstaCloud: na frente ha a Cloudflare e a borda reescreve o X-Forwarded-For com o IP da
// Cloudflare. O IP real chega em CF-Connecting-IP (a Cloudflare sempre sobrescreve). Com
// PULSO_CLIENT_IP_HEADER o Pulso le esse cabecalho; sem a variavel, nada muda (req.ip).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { getClientIp } from "../server/security.mjs";

const antes = process.env.PULSO_CLIENT_IP_HEADER;
afterEach(() => {
  if (antes === undefined) delete process.env.PULSO_CLIENT_IP_HEADER;
  else process.env.PULSO_CLIENT_IP_HEADER = antes;
});

const pedido = (headers, ip = "172.69.241.149") => ({ ip, headers, socket: { remoteAddress: "10.0.0.5" } });

test("sem PULSO_CLIENT_IP_HEADER o cabecalho e ignorado (nao da para forjar)", () => {
  delete process.env.PULSO_CLIENT_IP_HEADER;
  assert.equal(getClientIp(pedido({ "cf-connecting-ip": "203.0.113.9" })), "172.69.241.149");
});

test("com PULSO_CLIENT_IP_HEADER=cf-connecting-ip vale o IP do cabecalho", () => {
  process.env.PULSO_CLIENT_IP_HEADER = "CF-Connecting-IP";
  assert.equal(getClientIp(pedido({ "cf-connecting-ip": "187.86.28.183" })), "187.86.28.183");
  assert.equal(getClientIp(pedido({ "cf-connecting-ip": " 2804:14c:1::1 " })), "2804:14c:1::1");
});

test("cabecalho ausente, vazio, com lista ou lixo: volta para req.ip", () => {
  process.env.PULSO_CLIENT_IP_HEADER = "cf-connecting-ip";
  assert.equal(getClientIp(pedido({})), "172.69.241.149");
  assert.equal(getClientIp(pedido({ "cf-connecting-ip": "" })), "172.69.241.149");
  assert.equal(getClientIp(pedido({ "cf-connecting-ip": "1.2.3.4, 5.6.7.8" })), "172.69.241.149");
  assert.equal(getClientIp(pedido({ "cf-connecting-ip": "<script>" })), "172.69.241.149");
  assert.equal(getClientIp(pedido({ "cf-connecting-ip": ["1.2.3.4", "5.6.7.8"] })), "172.69.241.149");
});
