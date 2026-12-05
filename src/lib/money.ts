/** "1.250,00", "1250,5" ou "1250.50" em centavos. */
export function reaisToCents(v: string): number {
  const t = String(v || "").trim().replace(/[^\d.,]/g, "");
  if (!t) return 0;
  const lastComma = t.lastIndexOf(",");
  const lastDot = t.lastIndexOf(".");
  let norm: string;
  if (lastComma > lastDot) norm = t.replace(/\./g, "").replace(",", ".");
  else if (lastDot > -1 && t.length - lastDot - 1 === 3 && lastComma === -1) norm = t.replace(/\./g, "");
  else norm = t.replace(/,/g, "");
  return Math.max(0, Math.round((parseFloat(norm) || 0) * 100));
}
