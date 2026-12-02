import type { Locale } from '../../domain/users/ui-locale.js';

/** Имя языка на нём самом: так кнопку видно, даже если чат ещё на английском. */
export const LOCALE_NATIVE_NAMES: Readonly<Record<Locale, string>> = {
  en: 'English',
  uk: 'Українська',
  ro: 'Română',
  pl: 'Polski',
  cs: 'Čeština',
  de: 'Deutsch',
};
