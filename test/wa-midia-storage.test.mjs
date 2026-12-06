// M4-T4: mídia recebida do WhatsApp vai para o storage (clinics/<clínica>/whatsapp/) e a rota lê
// de lá; mídia gravada em disco antes do M4 continua legível. Com PULSO_TEST_S3_ENDPOINT, o mesmo
// caminho contra o MinIO.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { createLocalStorage, createS3Storage } from "../server/storage/index.mjs";
import { createWhatsAppService } from "../server/whatsapp.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wa-midia-"));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const S3 = process.env.PULSO_TEST_S3_ENDPOINT || "";
const drivers = [
  ["local", () => createLocalStorage({ dir: path.join(tmpDir, "storage") }), false],
  ["s3 (MinIO)", () => createS3Storage({
    endpoint: S3, bucket: process.env.PULSO_TEST_S3_BUCKET || "pulso-test", region: "us-east-1",
    accessKey: process.env.PULSO_TEST_S3_ACCESS_KEY || "pulso", secretKey: process.env.PULSO_TEST_S3_SECRET_KEY || "pulso-dev-secret",
  }), S3 ? false : "sem PULSO_TEST_S3_ENDPOINT"],
];

const msgImagem = (id) => ({ key: { id }, message: { imageMessage: { mimetype: "image/jpeg; x=1", fileLength: 4, caption: "minha receita" } } });
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

for (const [nome, criar, skip] of drivers) {
  test(`mídia do WhatsApp no storage ${nome}: grava na chave da clínica e openMedia devolve por stream`, { skip }, async () => {
    const storage = criar();
    const clinica = `cli_wa_${Date.now().toString(36)}`;
    const wa = createWhatsAppService(/** @type {any} */ ({}), { dataDir: path.join(tmpDir, "wa"), log: {}, storage });
    const r = await wa.readIncomingMedia(clinica, msgImagem("ABC:1/2"), async () => JPG);
    assert.deepEqual(r, { text: "minha receita", meta: { media: { kind: "image", file: "wa_ABC12.jpg", mimetype: "image/jpeg", caption: "minha receita" } } });
    const key = `clinics/${clinica}/whatsapp/wa_ABC12.jpg`;
    assert.equal(await storage.exists(key), true);
    assert.ok(!fs.existsSync(path.join(tmpDir, "wa", "media")), "nada em disco fora do storage");
    const obj = await wa.openMedia(clinica, "wa_ABC12.jpg");
    assert.equal(obj.contentType, "image/jpeg");
    assert.equal(obj.size, JPG.length);
    assert.equal(await text(obj.stream), JPG.toString());
    // Nome fora do padrão ou de outra clínica: nada.
    for (const ruim of ["../wa_ABC12.jpg", "wa_ABC12.html", "x.jpg", ""]) assert.equal(await wa.openMedia(clinica, ruim), null, ruim);
    assert.equal(await wa.openMedia(`${clinica}_b`, "wa_ABC12.jpg"), null);
    await storage.del(key);
  });

  test(`mídia do WhatsApp no storage ${nome}: timeout durante o envio não deixa objeto órfão`, { skip }, async () => {
    const storage = criar();
    const clinica = `cli_wa_${Date.now().toString(36)}`;
    const controle = { cancelado: false };
    const lento = { ...storage, put: async (k, b, o) => { await storage.put(k, b, o); controle.cancelado = true; } };
    const wa = createWhatsAppService(/** @type {any} */ ({}), { dataDir: path.join(tmpDir, "wa"), log: {}, storage: lento });
    assert.equal(await wa.readIncomingMedia(clinica, msgImagem("T1"), async () => JPG, controle), null);
    assert.equal(await storage.exists(`clinics/${clinica}/whatsapp/wa_T1.jpg`), false);
  });
}

test("mídia gravada em disco antes do M4 continua legível pela rota", async () => {
  const dataDir = path.join(tmpDir, "wa-antigo");
  const wa = createWhatsAppService(/** @type {any} */ ({}), { dataDir, log: {}, storage: createLocalStorage({ dir: path.join(tmpDir, "storage-vazio") }) });
  fs.mkdirSync(path.join(dataDir, "media", "cli_a"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "media", "cli_a", "wa_velha.ogg"), "OggS");
  const obj = await wa.openMedia("cli_a", "wa_velha.ogg");
  assert.equal(obj.contentType, "audio/ogg");
  assert.equal(await text(obj.stream), "OggS");
});
