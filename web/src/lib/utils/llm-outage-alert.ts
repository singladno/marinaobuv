import { readFileSync, writeFileSync } from 'fs';
import { getTelegramNotifier } from './telegram-notifier';

const STATE_PATH = '/tmp/marinaobuv-llm-outage-alert';
const COOLDOWN_MS = 12 * 60 * 60 * 1000;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Notify admins that parsing stopped because the LLM provider refuses requests. */
export async function alertLlmOutage(reason: string): Promise<void> {
  try {
    const notifier = getTelegramNotifier();
    if (!notifier.isConfigured()) return;

    let last = 0;
    try {
      last = Number(readFileSync(STATE_PATH, 'utf8')) || 0;
    } catch {
      /* first alert */
    }
    if (Date.now() - last < COOLDOWN_MS) return;
    writeFileSync(STATE_PATH, String(Date.now()));

    await notifier.sendMessage(
      [
        '🚨 <b>Парсинг остановлен: нейросеть не отвечает</b>',
        escapeHtml(reason),
        'Проверьте тариф и баланс Immers: https://immers.cloud/ai/ratelimit/',
        'Сообщения остаются в очереди и будут разобраны после восстановления.',
      ].join('\n')
    );
  } catch (error) {
    console.error('Failed to send LLM outage alert:', error);
  }
}
