import assert from 'node:assert';

import {
  interpretMoAjaxResponseBody,
  isAmbiguousMoAjaxError,
  isTransientMoAjaxError,
} from './old-portal-mo-ajax-response';

assert.deepStrictEqual(
  interpretMoAjaxResponseBody('Записано товаров: 1 из 1.'),
  {
    recorded: 1,
    total: 1,
    partial: false,
  }
);
assert.deepStrictEqual(
  interpretMoAjaxResponseBody(
    '<p style="color:green">Записано товаров: 25 из 25.</p>'
  ),
  { recorded: 25, total: 25, partial: false }
);

// Partial success (n > 0) must NOT throw so watermark advances and avoids duplicates
assert.deepStrictEqual(
  interpretMoAjaxResponseBody('Записано товаров: 79 из 80.'),
  { recorded: 79, total: 80, partial: true }
);

assert.throws(() => {
  interpretMoAjaxResponseBody('<p style="color:red">Ошибка загрузки XML</p>');
});

assert.throws(() => {
  interpretMoAjaxResponseBody('Записано товаров: 0 из 3.');
});

assert.throws(() => {
  interpretMoAjaxResponseBody('');
});

// Safe pre-execution retries only
assert.strictEqual(isTransientMoAjaxError('HTTP 502: bad gateway'), true);
assert.strictEqual(
  isTransientMoAjaxError('HTTP 503: service unavailable'),
  true
);
assert.strictEqual(isTransientMoAjaxError('connect ECONNREFUSED'), true);

// Ambiguous outcomes must NOT be retried (mo_ajax.php is not idempotent)
assert.strictEqual(isTransientMoAjaxError('HTTP 504: gateway timeout'), false);
assert.strictEqual(
  isTransientMoAjaxError('Пустой ответ от mo_ajax.php'),
  false
);
assert.strictEqual(isAmbiguousMoAjaxError('HTTP 504: gateway timeout'), true);
assert.strictEqual(isAmbiguousMoAjaxError('Пустой ответ от mo_ajax.php'), true);
assert.strictEqual(
  isAmbiguousMoAjaxError('Таймаут HTTP (45 мин) при обращении к mo_ajax.php'),
  true
);
assert.strictEqual(isTransientMoAjaxError('Ошибка загрузки XML'), false);

console.log('old-portal-mo-ajax-response.test.ts: OK');
