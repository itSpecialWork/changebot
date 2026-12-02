/**
 * Язык интерфейса, который человек выбрал сам.
 * Код Telegram (`language_code`) сюда не подходит: английский остаётся языком по умолчанию,
 * пока в поле не записан префикс `ui:`. Отдельной колонки для этого нет.
 */
export const LOCALES = ['en', 'uk', 'ro', 'pl', 'cs', 'de'] as const;

export type Locale = (typeof LOCALES)[number];

export const UI_LOCALE_PREFIX = 'ui:';

export function isLocale(value: string): value is Locale {
  return (LOCALES as readonly string[]).includes(value);
}

/** Выбранный язык чата. Чужой или пустой код — английский. */
export function storedUiLocale(languageCode: string | null | undefined): Locale {
  if (languageCode === null || languageCode === undefined) return 'en';
  if (!languageCode.startsWith(UI_LOCALE_PREFIX)) return 'en';
  const code = languageCode.slice(UI_LOCALE_PREFIX.length);
  return isLocale(code) ? code : 'en';
}

export function uiLanguageCode(locale: Locale): string {
  return `${UI_LOCALE_PREFIX}${locale}`;
}

/**
 * Обновление профиля из Telegram не затирает язык, который человек уже выбрал.
 * Значение `ui:uk` остаётся. Всё остальное по-прежнему код Telegram.
 */
export function languageCodeOnUpsert(
  stored: string | null,
  fromTelegram: string | null,
): string | null {
  if (stored?.startsWith(UI_LOCALE_PREFIX) === true) return stored;
  return fromTelegram;
}
