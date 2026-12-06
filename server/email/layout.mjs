// Moldura dos e-mails transacionais com a marca Bio Leitura (D21). HTML com estilo inline
// (clientes de e-mail ignoram <style>) e versao em texto puro sempre junto.

export const MARCA = "Bio Leitura";

/** Escapa texto para HTML. */
export function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/**
 * Texto livre de usuario (nome, clinica) num e-mail: sem link clicavel. Tira URLs com esquema
 * e quebra o que o cliente de e-mail transformaria em link (dominio, e-mail) trocando o ponto
 * e a arroba por caracteres parecidos. Evita "Ana, acesse www.golpe.com" num e-mail nosso.
 */
export function textoSemLink(v, max = 80) {
  return String(v ?? "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, "")
    .replace(/(\S)\.(?=[a-z0-9])/gi, "$1\u2024")
    .replace(/@/g, "\uFF20")
    .replace(/[<>]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, max);
}

/** Link so http(s); qualquer outra coisa vira "#" (nunca javascript: num e-mail). */
export function linkSeguro(v) {
  try {
    const u = new URL(String(v || ""));
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : "#";
  } catch {
    return "#";
  }
}

/**
 * @param {{titulo: string, paragrafos: string[], botao?: {texto: string, link: string}, rodape?: string, origem?: string}} p
 * Paragrafos e rodape sao texto puro (escapados aqui).
 * @returns {{text: string, html: string}}
 */
export function moldura({ titulo, paragrafos, botao, rodape, origem }) {
  const link = botao ? linkSeguro(botao.link) : "";
  const logo = origem ? `${linkSeguro(origem).replace(/\/$/, "")}/brand/logo.png` : "";
  const text = [
    titulo,
    "",
    ...paragrafos.flatMap((p) => [p, ""]),
    ...(botao ? [`${botao.texto}: ${link}`, ""] : []),
    ...(rodape ? [rodape, ""] : []),
    `— ${MARCA}`,
  ].join("\n");
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(titulo)}</title></head>
<body style="margin:0;padding:0;background:#edf0f5;font-family:Manrope,Segoe UI,Arial,sans-serif;color:#0d1424;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#edf0f5;padding:32px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:24px;padding:32px;">
<tr><td style="padding-bottom:24px;">${logo ? `<img src="${esc(logo)}" alt="${MARCA}" height="32" style="height:32px;display:block;">` : `<strong style="font-size:18px;">${MARCA}</strong>`}</td></tr>
<tr><td><h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;">${esc(titulo)}</h1></td></tr>
${paragrafos.map((p) => `<tr><td><p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#4c566b;">${esc(p)}</p></td></tr>`).join("\n")}
${botao ? `<tr><td style="padding:8px 0 20px;"><a href="${esc(link)}" style="display:inline-block;background:#1f56ff;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:14px 22px;border-radius:12px;">${esc(botao.texto)}</a></td></tr>
<tr><td><p style="margin:0 0 14px;font-size:12px;line-height:1.5;color:#7f889c;">Se o botão não abrir, copie este endereço: <br><span style="word-break:break-all;">${esc(link)}</span></p></td></tr>` : ""}
${rodape ? `<tr><td><p style="margin:8px 0 0;font-size:12px;line-height:1.5;color:#7f889c;">${esc(rodape)}</p></td></tr>` : ""}
</table>
<p style="font-size:12px;color:#7f889c;margin:16px 0 0;">${MARCA}</p>
</td></tr></table>
</body></html>`;
  return { text, html };
}
