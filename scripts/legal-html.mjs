#!/usr/bin/env node
// Textos legais do SaaS (M10-T7): a fonte e o Markdown em docs/saas/legal/ (o que o advogado
// revisa); as paginas servidas em /legal/*.html saem daqui, com o mesmo visual das paginas de
// public/. Sem dependencia: so o Markdown que esses textos usam (titulos, paragrafos, listas,
// tabelas, citacao, regua, negrito, italico e links). `[campo]` vira destaque para preencher.
//
//   node scripts/legal-html.mjs          grava public/legal/*.html
//   node scripts/legal-html.mjs --check  falha se alguma pagina estiver desatualizada
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DOCS_LEGAIS = [
  { nome: "termos-de-uso", titulo: "Termos de Uso" },
  { nome: "dpa-operador", titulo: "Acordo de Tratamento de Dados" },
  { nome: "politica-de-privacidade", titulo: "Política de Privacidade" },
];

const escapar = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Link de um doc legal para outro (`./x.md`) vira a pagina servida (`/legal/x.html`). */
function destino(url) {
  const m = /^\.\/([\w-]+)\.md(#[\w-]+)?$/.exec(url);
  if (m) return `/legal/${m[1]}.html${m[2] || ""}`;
  if (/^https:\/\//.test(url)) return url;
  throw new Error(`link nao permitido nos textos legais: ${url}`);
}

/** Texto de uma linha: escapa, depois links, negrito, italico e campos [a preencher]. */
export function emLinha(texto) {
  const links = [];
  let s = texto.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, rotulo, url) => {
    links.push({ rotulo, url });
    return `\u0000${links.length - 1}\u0000`;
  });
  s = escapar(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]/g, '<mark class="campo">[$1]</mark>');
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i) => {
    const { rotulo, url } = links[Number(i)];
    const externo = url.startsWith("https://");
    return `<a href="${escapar(destino(url))}"${externo ? ' rel="noopener noreferrer"' : ""}>${emLinha(rotulo)}</a>`;
  });
}

const celulas = (linha) => linha.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

/** Markdown (o subconjunto dos textos legais) para HTML. */
export function mdParaHtml(md) {
  const linhas = md.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let i = 0;
  while (i < linhas.length) {
    const l = linhas[i];
    if (!l.trim()) {
      i++;
      continue;
    }
    let m;
    if ((m = /^(#{1,3}) (.+)$/.exec(l))) {
      const n = m[1].length;
      const id = m[2].toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      out.push(`<h${n} id="${id}">${emLinha(m[2])}</h${n}>`);
      i++;
    } else if (/^---+$/.test(l.trim())) {
      out.push("<hr>");
      i++;
    } else if (l.startsWith("> ")) {
      const bloco = [];
      while (i < linhas.length && linhas[i].startsWith("> ")) bloco.push(linhas[i++].slice(2));
      out.push(`<blockquote class="aviso"><p>${emLinha(bloco.join(" "))}</p></blockquote>`);
    } else if (/^- /.test(l)) {
      const itens = [];
      while (i < linhas.length && /^- /.test(linhas[i])) itens.push(`<li>${emLinha(linhas[i++].slice(2))}</li>`);
      out.push(`<ul>\n${itens.join("\n")}\n</ul>`);
    } else if (/^\d+\. /.test(l)) {
      const itens = [];
      while (i < linhas.length && /^\d+\. /.test(linhas[i])) itens.push(`<li>${emLinha(linhas[i++].replace(/^\d+\. /, ""))}</li>`);
      out.push(`<ol>\n${itens.join("\n")}\n</ol>`);
    } else if (l.startsWith("|")) {
      const tab = [];
      while (i < linhas.length && linhas[i].startsWith("|")) tab.push(linhas[i++]);
      const [cab, , ...corpo] = tab;
      const th = celulas(cab).map((c) => `<th>${emLinha(c)}</th>`).join("");
      const trs = corpo.map((r) => `<tr>${celulas(r).map((c) => `<td>${emLinha(c)}</td>`).join("")}</tr>`).join("\n");
      out.push(`<div class="tabela"><table>\n<thead><tr>${th}</tr></thead>\n<tbody>\n${trs}\n</tbody>\n</table></div>`);
    } else {
      const par = [];
      while (i < linhas.length && linhas[i].trim() && !/^(#{1,3} |> |- |\d+\. |\||---+$)/.test(linhas[i])) par.push(linhas[i++]);
      out.push(`<p>${emLinha(par.join(" "))}</p>`);
    }
  }
  return out.join("\n");
}

const ESTILO = `body{margin:0;background:#f6f8ff;color:#141a2e;font:17px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:760px;margin:0 auto;padding:48px 22px 80px}
.marca{display:flex;align-items:center;gap:10px;font-weight:700;color:#1f56ff;margin-bottom:28px;text-decoration:none}
.marca img{width:36px;height:36px}
h1{font-size:2rem;line-height:1.15;margin:0 0 6px}
h2{font-size:1.15rem;margin:34px 0 8px}
a{color:#1f56ff}
ul,ol{padding-left:22px}li{margin:4px 0}
hr{border:0;border-top:1px solid #d9def0;margin:36px 0}
mark.campo{background:#fff3c4;color:inherit;padding:0 3px;border-radius:3px}
blockquote.aviso{margin:18px 0;padding:12px 16px;background:#fff8e1;border-left:4px solid #f0b400;border-radius:6px}
blockquote.aviso p{margin:0}
.tabela{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:.92rem;margin:12px 0}
th,td{border:1px solid #d9def0;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#e8edff}
nav.legal{display:flex;flex-wrap:wrap;gap:14px;margin-top:40px;font-size:.95rem}`;

/** Pagina completa de um doc legal. */
export function paginaLegal({ nome, titulo }, md) {
  const nav = DOCS_LEGAIS.map((d) => (d.nome === nome ? `<strong>${escapar(d.titulo)}</strong>` : `<a href="/legal/${d.nome}.html">${escapar(d.titulo)}</a>`)).join("\n");
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapar(titulo)} · Bio Leitura</title><link rel="icon" href="/favicon.ico"><meta name="robots" content="noindex">
<!-- Gerado por scripts/legal-html.mjs a partir de docs/saas/legal/${nome}.md. Nao edite aqui. -->
<style>${ESTILO}</style></head>
<body><main><a class="marca" href="/"><img src="/brand/logo.png" alt="">Bio Leitura</a>
${mdParaHtml(md)}
<nav class="legal" aria-label="Textos legais">
${nav}
</nav>
</main></body></html>
`;
}

export const caminhoMd = (nome) => path.join(RAIZ, "docs", "saas", "legal", `${nome}.md`);
export const caminhoHtml = (nome) => path.join(RAIZ, "public", "legal", `${nome}.html`);

/** As paginas como devem estar: [{nome, arquivo, html}]. */
export function gerarPaginas() {
  return DOCS_LEGAIS.map((d) => ({ nome: d.nome, arquivo: caminhoHtml(d.nome), html: paginaLegal(d, fs.readFileSync(caminhoMd(d.nome), "utf8")) }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const conferir = process.argv.includes("--check");
  let desatualizadas = 0;
  for (const p of gerarPaginas()) {
    // Fim de linha nao conta (core.autocrlf no Windows grava CRLF na arvore de trabalho).
    const atual = fs.existsSync(p.arquivo) ? fs.readFileSync(p.arquivo, "utf8").replace(/\r\n/g, "\n") : null;
    if (atual === p.html) continue;
    if (conferir) {
      console.error(`desatualizada: ${path.relative(RAIZ, p.arquivo)} (rode node scripts/legal-html.mjs)`);
      desatualizadas++;
    } else {
      fs.mkdirSync(path.dirname(p.arquivo), { recursive: true });
      fs.writeFileSync(p.arquivo, p.html);
      console.log(`gravada: ${path.relative(RAIZ, p.arquivo)}`);
    }
  }
  process.exit(desatualizadas ? 1 : 0);
}
