// M10-T7: textos legais do SaaS (Termos, DPA do operador e Politica de privacidade da plataforma).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DOCS_LEGAIS, caminhoMd, emLinha, gerarPaginas, mdParaHtml } from "../scripts/legal-html.mjs";

const md = (nome) => fs.readFileSync(caminhoMd(nome), "utf8");

test("as paginas /legal/*.html estao em dia com o Markdown de docs/saas/legal", () => {
  for (const p of gerarPaginas()) {
    assert.ok(fs.existsSync(p.arquivo), `${p.nome}: rode node scripts/legal-html.mjs`);
    assert.equal(fs.readFileSync(p.arquivo, "utf8").replace(/\r\n/g, "\n"), p.html, `${p.nome} desatualizada: rode node scripts/legal-html.mjs`);
  }
});

test("todo texto: modelo com [campos], aviso de revisao por advogado, marca Bio Leitura e sem a marca antiga", () => {
  for (const { nome } of DOCS_LEGAIS) {
    const t = md(nome);
    assert.match(t, /precisa de revisão por advogado/, nome);
    assert.match(t, /\[razão social\]/, `${nome}: campo da razao social`);
    assert.match(t, /Bio Leitura/, nome);
    assert.doesNotMatch(t, /\bPulso\b/, nome);
  }
  assert.doesNotMatch(fs.readFileSync("public/privacidade.html", "utf8"), /roda nos computadores dela/, "aviso ao paciente ainda descreve o software instalado");
});

test("LGPD: clinica controladora, plataforma operadora, prontuario de 20 anos com a clinica (Q16) e subprocessadores", () => {
  const termos = md("termos-de-uso");
  const dpa = md("dpa-operador");
  const priv = md("politica-de-privacidade");
  for (const [nome, t] of [["termos", termos], ["dpa", dpa], ["privacidade", priv]]) {
    assert.match(t, /controladora/i, nome);
    assert.match(t, /operador/i, nome);
    assert.match(t, /13\.787/, `${nome}: lei do prontuario`);
    assert.match(t, /20 anos/, nome);
  }
  // A plataforma entrega a exportacao e nao guarda o prontuario depois do prazo.
  assert.match(termos, /não guarda o prontuário depois/);
  assert.match(dpa, /\*\*não guarda o prontuário\*\*/);
  assert.match(dpa, /exportação total/);
  for (const sub of ["Asaas", "e-mail transacional", "armazenamento de arquivos", "Evolution", "Meta", "inteligência artificial"]) {
    assert.ok(dpa.includes(sub), `DPA sem o suboperador: ${sub}`);
  }
  // Suporte sem prontuario (Q17) e incidente (art. 48).
  assert.match(dpa, /30 minutos/);
  assert.match(dpa, /art\. 48/);
});

test("o site da plataforma, o cadastro e o login linkam os textos; o aviso ao paciente cita a plataforma", () => {
  const site = fs.readFileSync("src/pages/SitePlataforma.tsx", "utf8");
  for (const { nome } of DOCS_LEGAIS) assert.ok(site.includes(`/legal/${nome}.html`), `site da plataforma sem ${nome}`);
  assert.doesNotMatch(site, /placeholder até a revisão jurídica/);
  for (const f of ["src/pages/Cadastro.tsx", "src/components/AuthGate.tsx"]) {
    const t = fs.readFileSync(f, "utf8");
    assert.ok(t.includes("/legal/termos-de-uso.html") && t.includes("/legal/politica-de-privacidade.html"), f);
  }
  assert.match(fs.readFileSync("public/termos-de-uso.html", "utf8"), /url=\/legal\/termos-de-uso\.html/);
  assert.match(fs.readFileSync("public/privacidade.html", "utf8"), /\/legal\/politica-de-privacidade\.html/);
});

test("conversor: escapa HTML, so aceita link interno .md ou https e destaca [campo]", () => {
  assert.equal(emLinha("a <b> & [campo]"), 'a &lt;b&gt; &amp; <mark class="campo">[campo]</mark>');
  assert.equal(emLinha("[Termos](./termos-de-uso.md)"), '<a href="/legal/termos-de-uso.html">Termos</a>');
  assert.equal(emLinha("[x](https://exemplo.com/a)"), '<a href="https://exemplo.com/a" rel="noopener noreferrer">x</a>');
  assert.throws(() => emLinha("[x](javascript:alert(1))"), /link nao permitido/);
  assert.throws(() => emLinha("[x](http://inseguro.com)"), /link nao permitido/);
  assert.equal(mdParaHtml("| a | b |\n|---|---|\n| 1 | **2** |").includes("<td><strong>2</strong></td>"), true);
});
