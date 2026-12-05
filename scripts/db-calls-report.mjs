// Relatorio de progresso da conversao db.prepare/db.exec -> API assincrona.
// Uso: node scripts/db-calls-report.mjs [--file server/x.mjs] [--check]
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, relative, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PATTERN = /\bdb\s*\.\s*(prepare|exec)\s*\(/g;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, base, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (dir === base && e.name === 'data') continue; // server/data/ fica de fora
      if (e.name === 'node_modules') continue;
      walk(full, base, out);
    } else if (e.isFile() && e.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

/** Conta chamadas legadas por arquivo .mjs. Chaves relativas a `dir` (separador "/"). */
export function countLegacyCalls(dir) {
  const result = {};
  for (const f of walk(dir, dir, []).sort()) {
    const n = (readFileSync(f, 'utf8').match(PATTERN) || []).length;
    if (n > 0) result[relative(dir, f).split(sep).join('/')] = n;
  }
  return result;
}

function main(argv) {
  const check = argv.includes('--check');
  const fi = argv.indexOf('--file');
  const only = fi >= 0 ? argv[fi + 1]?.split(sep).join('/') : null;
  // No CLI as chaves ficam relativas a raiz do repo ("server/x.mjs").
  const counts = Object.fromEntries(
    Object.entries(countLegacyCalls(join(ROOT, 'server'))).map(([k, v]) => [`server/${k}`, v]),
  );
  const allowPath = join(ROOT, 'scripts', 'db-calls-allowlist.json');
  const allow = existsSync(allowPath) ? JSON.parse(readFileSync(allowPath, 'utf8')) : {};
  const entries = Object.entries(counts)
    .filter(([f]) => !only || f === only)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  let total = 0;
  const over = [];
  for (const [f, n] of entries) {
    total += n;
    const max = allow[f]?.max ?? 0;
    if (n > max) over.push(`${f}: ${n} > ${max}`);
    console.log(`${String(n).padStart(5)}  ${f}${allow[f] ? `  (permitido ate ${max}: ${allow[f].motivo})` : ''}`);
  }
  console.log(`${String(total).padStart(5)}  TOTAL`);
  if (check && over.length) {
    console.error(`\nExcedem o limite (${over.length}):\n  ${over.join('\n  ')}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
