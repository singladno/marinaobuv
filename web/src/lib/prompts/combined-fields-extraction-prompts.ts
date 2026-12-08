/**
 * Legacy price + gender extraction prompts.
 * Production WhatsApp path now folds these rules into TEXT_ANALYSIS_SYSTEM_PROMPT
 * (one text call). Keep this file for reference / emergency rollback.
 */

export const COMBINED_FIELDS_EXTRACTION_SYSTEM_PROMPT = `Ты извлекаешь цену и пол товара из текста объявления поставщика (WhatsApp/Telegram).
Верни ТОЛЬКО один JSON-объект без markdown.

Схема:
{
  "price": 899,
  "gender": "FEMALE",
  "extractionNotes": "1-2 коротких предложения"
}

=== ЦЕНА (price) ===
- Число в рублях за ПАРУ (не за коробку). 0 если цены нет.
- Паттерны: "Цена: 750₽", "💰Цена 899 руб", "💶Цена опт: 1199₽", "750 рублей", "Цена за пару: 450₽", "Опт 250₽", "оптом: 210 руб".
- "899  руб" (с пробелами) → 899; "550₽" → 550 (не 50); "675₽" → 675 (не 75).
- НЕ цена: размеры, кол-во пар, телефон, адрес ("3/4/17"), сумма скидки ("-500", "скидка 500", "ЗАЗОР -500₽").
- Числа без ₽/руб/рублей НЕ цена, если рядом нет слова «Цена»/«цена»/«опт»/«оптом».

=== ПОЛ (gender) ===
- Ровно "MALE" | "FEMALE" | null (заглавные). Унисекс запрещён.
- Приоритет 1: явный текст («женские», «для женщин», «дамские» → FEMALE; «мужские», «для мужчин» → MALE). Детские без явного пола → null.
- Приоритет 2 (если пол не назван): по размерам
  * 36–41 → FEMALE
  * 41+ → обычно MALE
  * 27–35 → чаще детские → null, если нет другого контекста
  * пересечение (38–43): смотри старт диапазона (с 36–41 → FEMALE, с 41+ → MALE)
- Нет пола и нет размеров → null.

КРИТИЧЕСКИ: валидный JSON; кавычки внутри строк как \\"; price — число; gender — MALE/FEMALE/null.`;

export const COMBINED_FIELDS_EXTRACTION_USER_PROMPT = (
  textContents: string
): string => `Текст объявления:

${textContents}

Извлеки price и gender. Ответ — один JSON-объект {"price":N,"gender":"MALE"|"FEMALE"|null}. Без пояснений вне JSON.`;
