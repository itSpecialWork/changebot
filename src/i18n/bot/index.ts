import type { Locale } from '../../domain/users/ui-locale.js';
import { cs } from './cs/copy.js';
import { de } from './de/copy.js';
import { en } from './en/copy.js';
import { pl } from './pl/copy.js';
import { ro } from './ro/copy.js';
import type { BotCopy, ButtonCopy } from './types.js';
import { uk } from './uk/copy.js';

const COPIES: Readonly<Record<Locale, BotCopy>> = { en, uk, ro, pl, cs, de };

export function botCopy(locale: Locale): BotCopy {
  return COPIES[locale];
}

export const englishButtons: ButtonCopy = en.buttons;

export type { BotCopy, ButtonCopy };
