import { describe, expect, it } from 'vitest';
import {
  languageCodeOnUpsert,
  storedUiLocale,
  uiLanguageCode,
} from '../../src/domain/users/ui-locale.js';

describe('ui locale', () => {
  it('оставляет английский, пока человек сам не выбрал язык', () => {
    expect(storedUiLocale(null)).toBe('en');
    expect(storedUiLocale('uk')).toBe('en');
    expect(storedUiLocale('ru')).toBe('en');
    expect(storedUiLocale('ui:nope')).toBe('en');
  });

  it('читает выбранный язык и не даёт профилю Telegram его затереть', () => {
    expect(storedUiLocale(uiLanguageCode('pl'))).toBe('pl');
    expect(languageCodeOnUpsert('ui:de', 'ru')).toBe('ui:de');
    expect(languageCodeOnUpsert('uk', 'en')).toBe('en');
    expect(languageCodeOnUpsert(null, 'ro')).toBe('ro');
  });
});
