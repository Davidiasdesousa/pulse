/**
 * Limpa vícios de texto de IA (conceito blader/humanizer + Wikipedia Signs of AI writing).
 * Não inventa fato: só corta encenação, closers e meta-fala.
 */

const CLOSER_RE =
  /\n?(?:deixe isso sink in|let that sink in|é isso|simples assim|o resto é histórico|e o melhor de tudo[^.]*)\.?\s*$/i;

const RUNUP_RE =
  /^(?:olha|vejamos|aqui vai|vamos l[aá]|honestamente|na verdade|o ponto [eé]|aqui est[aá] o lance)[,:]?\s+/i;

const NOT_X_BUT_Y = [
  // drop the whole theatrical "não é X, é Y" clause; keep the Y side only when it's the sentence
  [/\b[Ii]sso n[aã]o [eé] (?:apenas|s[oó]|simplesmente)?\s*.+?[,.] (?:[eé]|mas) (.+?)(?=[.!?\n]|$)/gi, '$1'],
  [/\bn[aã]o [eé] (?:apenas|s[oó]|simplesmente) .+?[,.] (?:[eé]|mas) (.+?)(?=[.!?\n]|$)/gi, '$1'],
  [/\beu n[aã]o sou .+?[—–-] sou (.+)/gi, '$1'],
];

const AI_WORDS = [
  [/\bmergulhar\b/gi, 'ver'],
  [/\bdelve\b/gi, 'look'],
  [/\btestament[oa]?\b/gi, 'prova'],
  [/\blandscape\b/gi, 'cenário'],
  [/\bshowcase\w*\b/gi, 'mostrar'],
  [/\bpivotal\b/gi, 'importante'],
  [/\bcortesmente\b/gi, ''],
  [/com certeza!?/gi, ''],
  [/ótima pergunta!?/gi, ''],
  [/otima pergunta!?/gi, ''],
  [/espero (que )?isso (ajude|tenha ajudado)!?/gi, ''],
  [/fique [aà] vontade (para|pra)/gi, ''],
  [/no final do dia/gi, ''],
  [/no fim das contas/gi, ''],
  [/em sua ess[eê]ncia/gi, ''],
  [/no [cç]or[ae] do assunto/gi, ''],
  [/uma nova forma de/gi, ''],
  [/toda uma nova/gi, 'uma'],
  [/insight/gi, 'dado'],
];

const META_ASIDE = [
  /\n*_?Clica[^.!]*[.!]?\s*/gi,
  /\n*_?No mapa:[^.!]*[.!]?\s*/gi,
  /\n*_?Use [Vv]incular[^.!]*[.!]?\s*/gi,
  /\n*_?Fontes:[^_]*_\s*/gi,
  /\n*dossi[eê] completo_?\s*/gi,
];

export function humanizeText(input) {
  let s = String(input || '');
  if (!s.trim()) return s;

  s = s.replace(/\r\n/g, '\n');

  for (const re of META_ASIDE) s = s.replace(re, '\n');

  // chatbot residue (repeat openers)
  s = s.replace(/^(?:(?:claro|com prazer|beleza|perfeito)!?\s*)+/gim, '');
  s = s.replace(/\n?(?:se precisar de mais alguma coisa[^.]*|estou [aà] disposi[cç][aã]o[^.]*)\.?\s*$/gim, '');

  for (const [re, to] of NOT_X_BUT_Y) s = s.replace(re, to);
  for (const [re, to] of AI_WORDS) s = s.replace(re, to);

  s = s.replace(RUNUP_RE, '');
  s = s.replace(CLOSER_RE, '');
  // second pass if openers/runups stacked
  s = s.replace(/^(?:(?:claro|com prazer|beleza|perfeito)!?\s*)+/gim, '');
  s = s.replace(RUNUP_RE, '');
  s = s.replace(CLOSER_RE, '');

  // bold decoration on single words used as labels — keep **blocks** with spaces (real emphasis)
  // strip decorative italic wrappers that are only stage direction
  s = s.replace(/^_(.+)_\s*$/gm, '$1');

  // leftover punctuation after stripping fillers
  s = s.replace(/^[,\s.;:]+/gm, '');
  s = s.replace(/[ \t]{2,}/g, ' '); // so espacos: quebra de linha importa no WhatsApp
  s = s.replace(/ +\n/g, '\n');

  // collapse excess blank lines
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return s;
}
