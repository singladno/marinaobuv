/**
 * Deterministic size parsers for high-frequency supplier patterns.
 * Used as a reliable path / LLM fallback so golden formats don't depend on model luck.
 */

export type ParsedSizeRow = { size: string; count: number };

export type ParsedSizes = {
  sizes: ParsedSizeRow[];
  packPairs: number;
  source: string;
};

function findBoxPairs(text: string): number | null {
  const m = text.match(
    /(?:коробк[а-я]*|каробк[а-я]*|упаковк[а-я]*)\s*[=:]?\s*(\d+)\s*пар/i
  );
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Classic: "Размер-41/46  43/44Х2" + "Коробка = 8пара"
 * or "Размер- 36-41  38/39-Х2" + "Коробка = 8пара"
 * Range expanded; mid pair(s) marked ×2 get count=2, edges count=1.
 */
export function tryParseRangeWithMidDouble(text: string): ParsedSizes | null {
  const box = findBoxPairs(text);
  if (!box) return null;

  const cleaned = text.replace(/\u00a0/g, ' ');
  const m = cleaned.match(
    /размер[-:\s]*(\d+)\s*[/\-–—]\s*(\d+)\s+(\d+)\s*[/\-–—.]\s*(\d+)\s*[-–—]?\s*[xх×✕]\s*2/i
  );
  if (!m) return null;

  const a = Number(m[1]);
  const b = Number(m[2]);
  const midA = Number(m[3]);
  const midB = Number(m[4]);
  if (![a, b, midA, midB].every(Number.isFinite)) return null;

  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const midLo = Math.min(midA, midB);
  const midHi = Math.max(midA, midB);
  if (hi - lo < 2) return null;
  if (midLo < lo || midHi > hi) return null;

  const sizes: ParsedSizeRow[] = [];
  for (let s = lo; s <= hi; s++) {
    const doubled = s >= midLo && s <= midHi;
    sizes.push({ size: String(s), count: doubled ? 2 : 1 });
  }
  const sum = sizes.reduce((acc, row) => acc + row.count, 0);
  if (sum !== box) return null;

  return {
    sizes,
    packPairs: box,
    source: 'range-with-mid-double',
  };
}

/**
 * Try known deterministic patterns. Returns null if none match confidently.
 */
export function tryParseSizesFromText(text: string): ParsedSizes | null {
  if (!text?.trim()) return null;
  return tryParseRangeWithMidDouble(text);
}
