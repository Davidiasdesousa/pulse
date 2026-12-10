// Deploy no InstaCloud (projeto BioLeitura): banco `pulso` dentro do Postgres ligado e bucket pela
// credencial AWS_* que a plataforma injeta.
import { test } from "node:test";
import assert from "node:assert/strict";
import { urlDoBanco } from "../server/data/pg.mjs";
import { createStorage } from "../server/storage/index.mjs";

test("PULSO_DATABASE_NAME troca so o nome do banco da URL", () => {
  const url = "postgresql://user:s%40nha@db.exemplo.com:5432/neondb?sslmode=require";
  assert.equal(urlDoBanco(url, {}), url);
  assert.equal(urlDoBanco(url, { PULSO_DATABASE_NAME: "" }), url);
  assert.equal(urlDoBanco(url, { PULSO_DATABASE_NAME: "pulso" }), "postgresql://user:s%40nha@db.exemplo.com:5432/pulso?sslmode=require");
  assert.equal(urlDoBanco("postgres://u:p@h:5432", { PULSO_DATABASE_NAME: "pulso" }), "postgres://u:p@h:5432/pulso");
  assert.throws(() => urlDoBanco(url, { PULSO_DATABASE_NAME: "pulso; drop" }), /PULSO_DATABASE_NAME invalido/);
  assert.throws(() => urlDoBanco(url, { PULSO_DATABASE_NAME: "a/b" }), /invalido/);
});

test("storage s3 aceita a credencial AWS_* do InstaCloud quando nao ha PULSO_S3_*", async () => {
  const pedidos = [];
  const fetchImpl = async (url, init) => {
    pedidos.push({ url: String(url), init });
    return new Response("ok", { status: 200 });
  };
  const s = createStorage(
    {
      NODE_ENV: "production",
      PULSO_STORAGE: "s3",
      AWS_ENDPOINT_URL_S3: "https://t3.storage.dev",
      BUCKET_NAME: "insta-bucket",
      AWS_REGION: "auto",
      AWS_ACCESS_KEY_ID: "tid_x",
      AWS_SECRET_ACCESS_KEY: "tsec_y",
    },
    { fetchImpl },
  );
  await s.put("clinics/cli_1/exames/a.txt", Buffer.from("oi"), { contentType: "text/plain" });
  assert.equal(pedidos.length, 1);
  assert.ok(pedidos[0].url.startsWith("https://t3.storage.dev/insta-bucket/clinics/cli_1/exames/a.txt"), pedidos[0].url);
  assert.match(String(pedidos[0].init.headers.authorization || pedidos[0].init.headers.Authorization), /Credential=tid_x\/\d{8}\/auto\/s3\//);
  // PULSO_S3_* explicito ganha.
  const s2 = createStorage({ PULSO_STORAGE: "s3", PULSO_S3_ENDPOINT: "https://minio.local", PULSO_S3_BUCKET: "b", PULSO_S3_ACCESS_KEY: "a", PULSO_S3_SECRET_KEY: "s", BUCKET_NAME: "outro" }, { fetchImpl });
  await s2.put("clinics/cli_1/exames/b.txt", Buffer.from("oi"), { contentType: "text/plain" });
  assert.ok(pedidos[1].url.startsWith("https://minio.local/b/"), pedidos[1].url);
});

test("Asaas: ASAAS_ENVIRONMENT vale sem ASAAS_ENV, sem diferenca de maiusculas", async () => {
  const { ambienteDoEnv, asaasConfigurado } = await import("../server/billing/asaas.mjs");
  assert.equal(ambienteDoEnv({}), "sandbox");
  assert.equal(ambienteDoEnv({ ASAAS_ENVIRONMENT: "PRODUCTION" }), "production");
  assert.equal(ambienteDoEnv({ ASAAS_ENVIRONMENT: "prod" }), "prod");
  assert.equal(asaasConfigurado({ ASAAS_API_KEY: "k", ASAAS_ENVIRONMENT: "prod" }), false);
  assert.equal(ambienteDoEnv({ ASAAS_ENV: "sandbox", ASAAS_ENVIRONMENT: "production" }), "sandbox");
  assert.equal(asaasConfigurado({ ASAAS_API_KEY: "k", ASAAS_ENVIRONMENT: "Production" }), true);
  assert.equal(asaasConfigurado({ ASAAS_API_KEY: "k", ASAAS_ENVIRONMENT: "homolog" }), false);
});
