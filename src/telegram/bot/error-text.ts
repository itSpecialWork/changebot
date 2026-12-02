/**
 * Перевод ошибок application-слоя в понятные пользователю сообщения.
 * Технические детали (тексты исключений, коды провайдера) пользователю не показываются.
 */
import {
  ExchangeNotCancellableError,
  ExchangeNotFoundError,
  ExchangeStatusConflictError,
  IdempotencyKeyReuseError,
  InvalidExchangeInputError,
  QuoteExpiredError,
} from '../../application/exchanges/errors.js';
import {
  ExchangeProviderError,
  type ExchangeProviderErrorCode,
} from '../../domain/exchanges/exchange-provider.js';
import type { Locale } from '../../domain/users/ui-locale.js';
import { botCopy } from '../../i18n/bot/index.js';

/** Текст для пользователя или undefined, если ошибка непредвиденная (её нужно залогировать). */
export function describeFailure(error: unknown, locale: Locale = 'en'): string | undefined {
  const errors = botCopy(locale).errors;
  const provider: Readonly<Record<ExchangeProviderErrorCode, string>> = {
    UNAVAILABLE: errors.unavailable,
    INVALID_REQUEST: errors.invalidRequest,
    PAIR_NOT_SUPPORTED: errors.pair,
    AMOUNT_OUT_OF_RANGE: errors.amountRange,
    QUOTE_EXPIRED: errors.quoteOutOfDate,
    NOT_FOUND: errors.providerMissing,
  };
  if (error instanceof ExchangeProviderError) return provider[error.code];
  if (error instanceof InvalidExchangeInputError) return errors.invalidDetails;
  if (error instanceof ExchangeNotFoundError) return errors.notFound;
  if (error instanceof ExchangeStatusConflictError) return errors.stateChanged;
  if (error instanceof ExchangeNotCancellableError) return errors.notCancellable;
  if (error instanceof QuoteExpiredError) return errors.quoteExpired;
  if (error instanceof IdempotencyKeyReuseError) return errors.startAgain;
  return undefined;
}
