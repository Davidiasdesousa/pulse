// Revisao M11 (publico menores 2 e 3): o index.html do site da clinica. Slug com escape torto
// (/c/%E0) nao lanca (antes: URIError -> 500 com stack no log), e `$&`, `$'` e `` $` `` no nome ou
// no slogan da clinica sao texto, nao padrao de substituicao do String.replace.
import { test } from "node:test";
import assert from "node:assert/strict";
import { htmlDoSiteDaClinica, slugDoCaminho } from "../server/site-plataforma.mjs";

const MODELO = `<!doctype html><html><head><title>Bio Leitura</title>
    <meta name="description" content="Sistema para clinicas" />
    <link rel="icon" href="/favicon.svg" />
</head><body><div id="root"></div></body></html>`;

test("slugDoCaminho: escape torto vira null; o resto e decodificado", () => {
  assert.equal(slugDoCaminho("%E0"), null);
  assert.equal(slugDoCaminho("%"), null);
  assert.equal(slugDoCaminho("clinica-a"), "clinica-a");
  assert.equal(slugDoCaminho("cl%C3%ADnica"), "clínica");
});

test("htmlDoSiteDaClinica: `$` no nome e no slogan fica literal (nada do modelo duplicado)", () => {
  const html = htmlDoSiteDaClinica(MODELO, { name: "Clínica $& $' $` $$ Teste", tagline: "Slogan $' com $&", city: "São Paulo", state: "SP", logo_url: "" });
  assert.ok(html.includes("<title>Clínica $&amp; $' $` $$ Teste · São Paulo/SP</title>"), html);
  assert.ok(html.includes('<meta name="description" content="Slogan $\' com $&amp;" />'), html);
  assert.equal(html.match(/<div id="root">/g).length, 1, "o modelo nao e duplicado");
  assert.equal(html.match(/<title>/g).length, 1);
  assert.ok(html.includes('<link rel="icon" href="/favicon.svg" />'));
});

test("htmlDoSiteDaClinica: escapa HTML e so troca o icone por foto da propria midia", () => {
  const html = htmlDoSiteDaClinica(MODELO, { name: '<b>"X"</b>', specialty: "Dermato", logo_url: "/midia/cli_a/img_logo.png" });
  assert.ok(html.includes("<title>&lt;b&gt;&quot;X&quot;&lt;/b&gt;</title>"));
  assert.ok(html.includes('<link rel="icon" href="/midia/cli_a/img_logo.png" />'));
  const outro = htmlDoSiteDaClinica(MODELO, { name: "Y", logo_url: "https://evil.example/x.png" });
  assert.ok(outro.includes('<link rel="icon" href="/favicon.svg" />'));
});
