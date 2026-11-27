export type CombinedFieldsResult = {
  price: number | null;
  gender: 'MALE' | 'FEMALE' | null;
};

function unwrapJsonObject(raw: string): string {
  const unfenced = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  return start >= 0 && end > start ? unfenced.slice(start, end + 1) : unfenced;
}

/** Parse combined price/gender LLM JSON. */
export function parseCombinedFieldsJson(raw: string): CombinedFieldsResult {
  const parsed = JSON.parse(unwrapJsonObject(raw)) as {
    price?: unknown;
    gender?: unknown;
  };

  const price =
    typeof parsed.price === 'number' && parsed.price > 0 ? parsed.price : null;
  const gender =
    parsed.gender === 'MALE' || parsed.gender === 'FEMALE'
      ? parsed.gender
      : null;

  return { price, gender };
}
