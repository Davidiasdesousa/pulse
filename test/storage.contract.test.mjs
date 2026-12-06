// Contrato do storage (M4-T1): os mesmos casos nos drivers local e s3.
// O s3 roda contra um MinIO quando PULSO_TEST_S3_ENDPOINT existe:
//   docker compose -f docker-compose.dev.yml --profile storage up -d
//   PULSO_TEST_S3_ENDPOINT=http://127.0.0.1:9010 node --test test/storage.contract.test.mjs
// (bucket PULSO_TEST_S3_BUCKET, padrao pulso-test; chaves pulso / pulso-dev-secret como no compose).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { text } from "node:stream/consumers";
import { createLocalStorage, createS3Storage, createStorage, isNotFound, prefixoDaClinica, storageKey } from "../server/storage/index.mjs";
import { signV4 } from "../server/storage/s3.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-storage-"));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const S3_ENDPOINT = process.env.PULSO_TEST_S3_ENDPOINT || "";
const s3Config = () => ({
  endpoint: S3_ENDPOINT,
  bucket: process.env.PULSO_TEST_S3_BUCKET || "pulso-test",
  region: process.env.PULSO_TEST_S3_REGION || "us-east-1",
  accessKey: process.env.PULSO_TEST_S3_ACCESS_KEY || "pulso",
  secretKey: process.env.PULSO_TEST_S3_SECRET_KEY || "pulso-dev-secret",
});

const drivers = [
  { nome: "local", criar: () => createLocalStorage({ dir: path.join(tmpDir, "local") }), skip: false },
  { nome: "s3 (MinIO)", criar: () => createS3Storage(s3Config()), skip: S3_ENDPOINT ? false : "sem PULSO_TEST_S3_ENDPOINT (suba o MinIO do profile storage)" },
];

for (const d of drivers) {
  describe(`storage ${d.nome}`, { skip: d.skip }, () => {
    const clinica = `cli_contrato_${crypto.randomBytes(4).toString("hex")}`;
    const criadas = new Set();
    const chave = (area, nome) => {
      const k = storageKey(clinica, area, nome);
      criadas.add(k);
      return k;
    };
    /** @type {import("../server/storage/common.mjs").Storage} */
    let st;
    const storage = () => (st ??= d.criar());
    after(async () => {
      for (const k of criadas) await storage().del(k).catch(() => {});
    });

    test("put, exists e getStream devolvem o mesmo conteúdo, tipo e tamanho", async () => {
      const k = chave("exames", "exm_1.pdf");
      const buf = Buffer.from("%PDF-1.4 conteudo do exame");
      assert.equal(await storage().exists(k), false);
      await storage().put(k, buf, { contentType: "application/pdf" });
      assert.equal(await storage().exists(k), true);
      const obj = await storage().getStream(k);
      assert.equal(obj.contentType, "application/pdf");
      assert.equal(obj.size, buf.length);
      assert.equal(await text(obj.stream), buf.toString());
    });

    test("binário grande (2 MB) volta igual byte a byte", async () => {
      const k = chave("anexos", "anx_grande.png");
      const buf = crypto.randomBytes(2 * 1024 * 1024);
      await storage().put(k, buf, { contentType: "image/png" });
      const obj = await storage().getStream(k);
      const partes = [];
      for await (const c of obj.stream) partes.push(c);
      const volta = Buffer.concat(partes);
      assert.equal(volta.length, buf.length);
      assert.ok(volta.equals(buf));
      assert.equal(obj.contentType, "image/png");
    });

    test("put de novo na mesma chave substitui", async () => {
      const k = chave("site", "img_troca.jpg");
      await storage().put(k, Buffer.from("primeira"), { contentType: "image/jpeg" });
      await storage().put(k, Buffer.from("segunda versao"), { contentType: "image/jpeg" });
      const obj = await storage().getStream(k);
      assert.equal(await text(obj.stream), "segunda versao");
      assert.equal(obj.size, "segunda versao".length);
    });

    test("getStream do que não existe rejeita com STORAGE_NOT_FOUND", async () => {
      await assert.rejects(storage().getStream(storageKey(clinica, "exames", "nao_existe.pdf")), (err) => isNotFound(err));
    });

    test("del apaga e é idempotente", async () => {
      const k = chave("whatsapp", "wa_abc.ogg");
      await storage().put(k, Buffer.from("OggS"), { contentType: "audio/ogg" });
      await storage().del(k);
      assert.equal(await storage().exists(k), false);
      await storage().del(k); // de novo: sem erro
      await assert.rejects(storage().getStream(k), (err) => isNotFound(err));
    });

    test("chave com .., barra inicial, barra invertida ou segmento vazio é recusada", async () => {
      for (const ruim of ["../segredo", "clinics/a/../../x.pdf", "/clinics/a/exames/x.pdf", "clinics//a.pdf", "clinics\\a.pdf", "clinics/a/exames/a..b.pdf", "", "clinics/a/./x.pdf"]) {
        await assert.rejects(storage().put(ruim, Buffer.from("x")), TypeError, `put ${JSON.stringify(ruim)}`);
        await assert.rejects(storage().getStream(ruim), TypeError, `getStream ${JSON.stringify(ruim)}`);
        await assert.rejects(storage().del(ruim), TypeError, `del ${JSON.stringify(ruim)}`);
        await assert.rejects(storage().exists(ruim), TypeError, `exists ${JSON.stringify(ruim)}`);
      }
    });

    test("chaves de clínicas diferentes não se misturam", async () => {
      const outra = `${clinica}_b`;
      const ka = chave("exames", "exm_mesmo.pdf");
      const kb = storageKey(outra, "exames", "exm_mesmo.pdf");
      criadas.add(kb);
      await storage().put(ka, Buffer.from("%PDF A"), { contentType: "application/pdf" });
      await storage().put(kb, Buffer.from("%PDF B"), { contentType: "application/pdf" });
      assert.equal(await text((await storage().getStream(ka)).stream), "%PDF A");
      assert.equal(await text((await storage().getStream(kb)).stream), "%PDF B");
    });

    test("list(prefixo): só os objetos da clínica, com tamanho, em ordem; prefixo ruim recusado (M10-T3)", async () => {
      const lc = `${clinica}_lista`;
      const outra = `${lc}x`; // começa igual, mas é outra pasta
      const ks = [storageKey(lc, "exames", "b.pdf"), storageKey(lc, "anexos", "a.pdf"), storageKey(lc, "whatsapp", "m.ogg"), storageKey(outra, "exames", "z.pdf")];
      for (const k of ks) criadas.add(k);
      await storage().put(ks[0], Buffer.from("12345"), { contentType: "application/pdf" });
      await storage().put(ks[1], Buffer.from("1"), { contentType: "application/pdf" });
      await storage().put(ks[2], Buffer.from("123"), { contentType: "audio/ogg" });
      await storage().put(ks[3], Buffer.from("x"), { contentType: "application/pdf" });
      assert.deepEqual(await storage().list(prefixoDaClinica(lc)), [
        { key: ks[1], size: 1 },
        { key: ks[0], size: 5 },
        { key: ks[2], size: 3 },
      ]);
      assert.deepEqual(await storage().list(`clinics/${lc}/exames/`), [{ key: ks[0], size: 5 }]);
      assert.deepEqual(await storage().list(`clinics/${clinica}_nada/`), []);
      for (const ruim of ["clinics/x", "../", "/clinics/", "clinics/../x/", ""]) await assert.rejects(() => storage().list(ruim), TypeError, ruim);
      await storage().del(ks[1]);
      assert.equal((await storage().list(prefixoDaClinica(lc))).length, 2);
    });
  });
}

test("s3 (MinIO): segredo errado é recusado pelo servidor (a assinatura vale de verdade)", { skip: drivers[1].skip }, async () => {
  const st = createS3Storage({ ...s3Config(), secretKey: "segredo-errado" });
  await assert.rejects(st.put("clinics/cli_x/exames/x.pdf", Buffer.from("%PDF")), (err) => err.status === 403 && err.s3Code === "SignatureDoesNotMatch");
});

test("storageKey: formato clinics/<clinicId>/<area>/<id>.<ext>, área conhecida e id limpo", () => {
  assert.equal(storageKey("cli_a", "exames", "exm_1.pdf"), "clinics/cli_a/exames/exm_1.pdf");
  assert.equal(storageKey("cli/../a", "site", "img_1.png"), "clinics/clia/site/img_1.png");
  assert.throws(() => storageKey("cli_a", "outra", "x.pdf"), TypeError);
  assert.throws(() => storageKey("", "site", "x.png"), TypeError);
  assert.throws(() => storageKey("cli_a", "site", "../x.png"), TypeError);
});

test("createStorage: local por padrão, s3 pede as variáveis, driver desconhecido falha", () => {
  assert.equal(createStorage({}, { dir: tmpDir }).driver, "local");
  assert.equal(createStorage({ PULSO_STORAGE: "local", PULSO_STORAGE_DIR: tmpDir }).driver, "local");
  assert.throws(() => createStorage({ PULSO_STORAGE: "s3" }), /PULSO_S3_ENDPOINT/);
  const s3 = createStorage({ PULSO_STORAGE: "s3", PULSO_S3_ENDPOINT: "http://127.0.0.1:1", PULSO_S3_BUCKET: "b", PULSO_S3_ACCESS_KEY: "k", PULSO_S3_SECRET_KEY: "s" });
  assert.equal(s3.driver, "s3");
  assert.throws(() => createStorage({ PULSO_STORAGE: "ftp" }), /PULSO_STORAGE/);
});

test("SigV4: vetor do exemplo GET Object da documentação da AWS", () => {
  const h = signV4({
    method: "GET",
    url: "https://examplebucket.s3.amazonaws.com/test.txt",
    headers: { Range: "bytes=0-9" },
    payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    region: "us-east-1",
    accessKey: "AKIAIOSFODNN7EXAMPLE",
    secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    amzDate: "20130524T000000Z",
  });
  assert.equal(
    h.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
});

test("s3: assina o hash do corpo, path-style, e erro do servidor vira exceção com o código", async () => {
  const chamadas = [];
  const fetchFalso = async (url, init) => {
    chamadas.push({ url, init });
    if (init.method === "PUT") return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    if (init.method === "HEAD") return new Response(null, { status: 404 });
    return new Response(null, { status: 204 });
  };
  const st = createS3Storage({ endpoint: "http://minio.local:9000", bucket: "pulso", accessKey: "k", secretKey: "s", fetchImpl: fetchFalso });
  const buf = Buffer.from("conteudo");
  await assert.rejects(st.put("clinics/a/exames/x.pdf", buf, { contentType: "application/pdf" }), (err) => err.status === 403 && err.s3Code === "AccessDenied");
  const put = chamadas[0];
  assert.equal(put.url, "http://minio.local:9000/pulso/clinics/a/exames/x.pdf");
  assert.equal(put.init.headers["x-amz-content-sha256"], crypto.createHash("sha256").update(buf).digest("hex"));
  assert.match(put.init.headers.authorization, /SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date/);
  assert.equal(await st.exists("clinics/a/exames/x.pdf"), false);
  await st.del("clinics/a/exames/x.pdf");
});

test("revisão do M4, M2: só NoSuchKey é 'não existe'; NoSuchBucket e 403 são falha (503 nas rotas); check() do bucket", async () => {
  let resposta = () => new Response(null, { status: 200 });
  const st = createS3Storage({ endpoint: "http://minio.local:9000", bucket: "pulso", accessKey: "k", secretKey: "s", fetchImpl: async (url, init) => resposta(url, init) });
  const k = "clinics/a/exames/x.pdf";
  resposta = () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
  await assert.rejects(st.getStream(k), (err) => isNotFound(err));
  resposta = () => new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
  await assert.rejects(st.getStream(k), (err) => !isNotFound(err) && err.s3Code === "NoSuchBucket");
  await assert.rejects(st.del(k), (err) => err.s3Code === "NoSuchBucket", "apagar em bucket que não existe não é sucesso");
  resposta = () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
  await assert.rejects(st.getStream(k), (err) => !isNotFound(err) && err.status === 403);
  resposta = () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
  await st.del(k); // 404 de objeto: idempotente

  const vistos = [];
  resposta = (url, init) => {
    vistos.push(`${init.method} ${url}`);
    return new Response(null, { status: 200 });
  };
  await st.check();
  assert.deepEqual(vistos, ["HEAD http://minio.local:9000/pulso"], "HEAD Bucket (s3:ListBucket)");
  resposta = () => new Response(null, { status: 404 });
  await assert.rejects(st.check(), /não existe|nao existe/);
  resposta = () => new Response(null, { status: 403 });
  await assert.rejects(st.check(), /ListBucket/);
});

test("revisão do M4, M2: check() do driver local cria a pasta e confere leitura/gravação", async () => {
  const dir = path.join(tmpDir, "check-local", "sub");
  await createLocalStorage({ dir }).check();
  assert.ok(fs.statSync(dir).isDirectory());
});

test("s3 (MinIO): check() do bucket de teste passa; bucket inexistente falha", { skip: drivers[1].skip }, async () => {
  await createS3Storage(s3Config()).check();
  await assert.rejects(createS3Storage({ ...s3Config(), bucket: "pulso-nao-existe" }).check(), /nao existe/);
});
