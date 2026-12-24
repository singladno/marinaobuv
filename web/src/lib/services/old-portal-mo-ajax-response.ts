function truncateDetail(message: string, max = 8000): string {
  if (message.length <= max) return message;
  return `${message.slice(0, max)}…`;
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Errors where the request clearly failed BEFORE mo_ajax.php could write
 * products, so retrying the same XML is safe and will not create duplicates.
 *
 * NOTE: HTTP 504, timeouts, empty responses, and socket drops are deliberately
 * excluded because mo_ajax.php is NOT idempotent and often keeps writing
 * products in PHP after the gateway times out.
 */
export function isTransientMoAjaxError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes('http 502') ||
    m.includes('http 503') ||
    m.includes('econnrefused')
  );
}

/**
 * Ambiguous failures where mo_ajax.php may already have created some or all
 * products in the batch. Callers must NOT retry or re-send the same batch
 * on the next cron run, or duplicates will accumulate on the legacy portal.
 */
export function isAmbiguousMoAjaxError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes('http 504') ||
    m.includes('таймаут') ||
    m.includes('etimedout') ||
    m.includes('пустой ответ') ||
    m.includes('socket hang up') ||
    m.includes('econnreset')
  );
}

export interface MoAjaxImportResult {
  recorded: number;
  total: number;
  partial: boolean;
}

/**
 * Interpret `mo_ajax.php` body (same markup as `#result` on the legacy page).
 * Live checks: success `Записано товаров: N из M.`; error `<p style="color:red">…</p>`.
 *
 * Partial success (`0 < N < M`) returns `{ partial: true }` instead of throwing
 * so the caller advances the watermark and does not duplicate the N already-created products.
 */
export function interpretMoAjaxResponseBody(body: string): MoAjaxImportResult {
  const raw = body.trim();
  if (!raw) {
    throw new Error('Пустой ответ от mo_ajax.php');
  }

  const lower = raw.toLowerCase();
  if (
    lower.includes('color:red') ||
    lower.includes('color: red') ||
    /style\s*=\s*["'][^"']*color\s*:\s*red/i.test(raw)
  ) {
    throw new Error(truncateDetail(stripHtml(raw)));
  }

  const plain = stripHtml(raw);

  const recorded = plain.match(/Записано\s+товаров:\s*(\d+)\s*из\s*(\d+)/i);
  if (recorded) {
    const n = parseInt(recorded[1], 10);
    const total = parseInt(recorded[2], 10);
    if (!Number.isFinite(n) || !Number.isFinite(total)) {
      throw new Error(
        `Некорректные числа в ответе: ${truncateDetail(plain.slice(0, 400))}`
      );
    }
    if (total > 0 && n === 0) {
      throw new Error(
        `Ни один товар не записан на старый портал: записано 0 из ${total}.`
      );
    }
    return { recorded: n, total, partial: n !== total };
  }

  throw new Error(
    `Не удалось разобрать ответ старого портала: ${truncateDetail(plain.slice(0, 500))}`
  );
}
