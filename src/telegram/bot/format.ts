/**
 * Тексты сообщений бота (HTML parse mode). Все значения, пришедшие извне
 * (адреса, memo, тикеры), экранируются. Слова берутся из выбранного языка.
 */
import type { ExchangeRecord } from '../../domain/exchanges/exchange.js';
import type { ExchangeStatus } from '../../domain/exchanges/status-transitions.js';
import type { Locale } from '../../domain/users/ui-locale.js';
import { botCopy } from '../../i18n/bot/index.js';
import type { BotCopy } from '../../i18n/bot/types.js';

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

const ENGLISH = botCopy('en');

export const STATUS_LABELS: Readonly<Record<ExchangeStatus, string>> = ENGLISH.status;

const STATUS_EMOJI: Readonly<Record<ExchangeStatus, string>> = {
  DRAFT: '📝',
  QUOTED: '💬',
  AWAITING_CONFIRMATION: '⏸',
  CREATING: '⚙️',
  WAITING_DEPOSIT: '⏳',
  CONFIRMING: '🔄',
  EXCHANGING: '💱',
  SENDING: '📤',
  FINISHED: '✅',
  FAILED: '❌',
  REFUNDED: '↩️',
  VERIFYING: '🔍',
  EXPIRED: '⌛',
};

export const DEMO_BANNER = ENGLISH.demoBanner;

export function statusEmoji(status: ExchangeStatus): string {
  return STATUS_EMOJI[status];
}

/**
 * Как сеть выглядит в кнопке и тексте. Код провайдера сохраняется в callback.
 * ChangeNOW называет BNB Smart Chain `bsc`, в интерфейсе это BNB.
 */
const NETWORK_LABELS: Readonly<Record<string, string>> = {
  bsc: 'bnb',
};

export function networkLabel(network: string): string {
  return NETWORK_LABELS[network] ?? network;
}

/** "USDT (trx)"; сеть не повторяется, если совпадает с тикером ("BTC"). */
export function formatCurrency(ticker: string, network: string): string {
  const name = ticker.toUpperCase();
  const net = networkLabel(network);
  return ticker === network || name.toLowerCase() === net ? name : `${name} (${net})`;
}

export function formatPair(exchange: Pick<ExchangeRecord, 'fromCurrency' | 'toCurrency'>): string {
  return `${exchange.fromCurrency.toUpperCase()} → ${exchange.toCurrency.toUpperCase()}`;
}

const TIME_LOCALE: Readonly<Record<Locale, string>> = {
  en: 'en-GB',
  uk: 'uk-UA',
  ro: 'ro-RO',
  pl: 'pl-PL',
  cs: 'cs-CZ',
  de: 'de-DE',
};

export function formatTime(date: Date, locale: Locale = 'en'): string {
  const formatted = new Intl.DateTimeFormat(TIME_LOCALE[locale], {
    timeZone: 'UTC',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  return `${formatted} UTC`;
}

/** Строка кнопки списка: "✅ USDT → BTC · 100". */
export function formatListButton(exchange: ExchangeRecord): string {
  return `${statusEmoji(exchange.status)} ${formatPair(exchange)} · ${exchange.expectedFromAmount}`;
}

export interface CardOptions {
  readonly demo: boolean;
  /** Хеши транзакций. На обычной карточке их нет: только по кнопке полной квитанции. */
  readonly fullReceipt?: boolean;
  readonly locale?: Locale;
}

/**
 * Заявка уже создана: одна квитанция на всё время оплаты.
 * Пока средства не зачислены, статус остаётся «В ожидании».
 * После зачисления та же карточка показывает «Успешно».
 */
const RECEIPT_STATUSES: ReadonlySet<ExchangeStatus> = new Set([
  'WAITING_DEPOSIT',
  'CONFIRMING',
  'EXCHANGING',
  'SENDING',
  'VERIFYING',
  'FINISHED',
  'FAILED',
  'REFUNDED',
]);

/** Карточка заявки: до оплаты — диалог, дальше — одна квитанция. */
export function renderExchangeCard(exchange: ExchangeRecord, options: CardOptions): string {
  const locale = options.locale ?? 'en';
  const copy = botCopy(locale);
  const lines: string[] = [];
  if (options.demo) lines.push(copy.demoBanner, '');

  if (RECEIPT_STATUSES.has(exchange.status)) {
    lines.push(
      cardTitle(copy, exchange),
      '',
      ...receiptLines(copy, exchange, options.fullReceipt === true, locale),
    );
    if (exchange.status === 'WAITING_DEPOSIT') {
      lines.push('', ...depositLines(copy, exchange));
    } else if (exchange.status === 'FAILED') {
      lines.push('', copy.card.failedSupport);
    }
    return lines.join('\n');
  }

  lines.push(
    cardTitle(copy, exchange),
    copy.card.status(copy.status[exchange.status]),
    '',
    sentAmountLine(copy, exchange, copy.card.youSend),
  );
  const receive = receiveAmountLine(copy, exchange);
  if (receive !== undefined) lines.push(receive);
  lines.push(rateLine(copy, exchange, locale));

  switch (exchange.status) {
    case 'DRAFT':
    case 'QUOTED':
      lines.push('', copy.card.pressContinue);
      break;
    case 'AWAITING_CONFIRMATION':
      lines.push(
        '',
        ...payoutLines(copy, exchange),
        '',
        copy.card.checkAddress,
        copy.card.payAfterConfirm,
      );
      break;
    case 'CREATING':
      lines.push('', copy.card.creating);
      break;
    default:
      break;
  }

  lines.push('', `${copy.card.id} <code>${escapeHtml(exchange.id.slice(-8))}</code>`);
  return lines.join('\n');
}

/**
 * Цельный блок квитанции. Цвет шрифта Bot API не задаёт:
 * ожидание рисуется курсивом, успешное зачисление — жирным.
 */
function receiptLines(
  copy: BotCopy,
  exchange: ExchangeRecord,
  fullReceipt: boolean,
  locale: Locale,
): string[] {
  const lines = [
    copy.card.receipt,
    copy.card.recipientAddress,
    `<code>${escapeHtml(exchange.payoutAddress ?? '—')}</code>`,
  ];
  if (exchange.payoutExtraId !== null) {
    lines.push(`${copy.card.memo} <code>${escapeHtml(exchange.payoutExtraId)}</code>`);
  }
  lines.push('', sentAmountLine(copy, exchange, copy.card.amount));
  const receive = receiveAmountLine(copy, exchange);
  if (receive !== undefined) lines.push(receive);
  lines.push(
    receiptTimingLine(copy, exchange, locale),
    copy.card.status(receiptStatusHtml(copy, exchange.status)),
  );
  lines.push(`${copy.card.id} <code>${escapeHtml(exchange.id)}</code></blockquote>`);
  if (fullReceipt) lines.push(...proofLines(copy, exchange));
  return lines;
}

/**
 * Хеш выплаты на полной квитанции. Свёрнутый блок не растягивает карточку,
 * пока пользователь его не раскроет. Хеш депозита в текст не входит.
 */
function proofLines(copy: BotCopy, exchange: ExchangeRecord): string[] {
  const lines: string[] = [];
  appendCollapsedHash(lines, copy.card.payoutHash, exchange.payoutHash);
  appendCollapsedHash(lines, copy.card.refundHash, exchange.refundHash);
  return lines;
}

function appendCollapsedHash(lines: string[], label: string, value: string | null): void {
  if (value === null) return;
  lines.push('', `<blockquote expandable>${label}\n<code>${escapeHtml(value)}</code></blockquote>`);
}

/** Есть что показать по кнопке полной квитанции. Хеш депозита для этого не считается. */
export function hasReceiptProof(
  exchange: Pick<ExchangeRecord, 'payoutHash' | 'refundHash'>,
): boolean {
  return exchange.payoutHash !== null || exchange.refundHash !== null;
}

function receiptStatusHtml(copy: BotCopy, status: ExchangeStatus): string {
  switch (status) {
    case 'FINISHED':
      return copy.card.successful;
    case 'FAILED':
      return copy.card.failed;
    case 'REFUNDED':
      return copy.card.refunded;
    default:
      return copy.card.pending;
  }
}

function sentAmountLine(copy: BotCopy, exchange: ExchangeRecord, label: string): string {
  const amount = exchange.actualFromAmount ?? exchange.expectedFromAmount;
  const asset = escapeHtml(formatCurrency(exchange.fromCurrency, exchange.fromNetwork));
  return `${label}: <b>${escapeHtml(amount)} ${asset}</b>`;
}

function receiveAmountLine(copy: BotCopy, exchange: ExchangeRecord): string | undefined {
  const toLabel = escapeHtml(formatCurrency(exchange.toCurrency, exchange.toNetwork));
  if (exchange.status === 'FINISHED' && exchange.actualToAmount !== null) {
    return `${copy.card.received}: <b>${escapeHtml(exchange.actualToAmount)} ${toLabel}</b>`;
  }
  if (exchange.expectedToAmount !== null) {
    const approx = exchange.rateType === 'FLOATING' ? '≈ ' : '';
    return `${copy.card.youReceive}: <b>${approx}${escapeHtml(exchange.expectedToAmount)} ${toLabel}</b>`;
  }
  return undefined;
}

function cardTitle(copy: BotCopy, exchange: ExchangeRecord): string {
  return copy.card.title(escapeHtml(formatPair(exchange)));
}

/**
 * На успешном чеке срок котировки уже ни о чём не говорит.
 * Время — момент, когда заявка перешла в «Успешно».
 */
function receiptTimingLine(copy: BotCopy, exchange: ExchangeRecord, locale: Locale): string {
  if (exchange.status === 'FINISHED' && exchange.statusChangedAt instanceof Date) {
    return copy.card.sentAt(formatTime(exchange.statusChangedAt, locale));
  }
  return rateLine(copy, exchange, locale);
}

function rateLine(copy: BotCopy, exchange: ExchangeRecord, locale: Locale): string {
  if (exchange.rateType === 'FIXED') {
    const until = exchange.quoteExpiresAt
      ? copy.card.rateFixedUntil(formatTime(exchange.quoteExpiresAt, locale))
      : '';
    return `${copy.card.rateFixed}${until}`;
  }
  return copy.card.rateFloating;
}

function payoutLines(copy: BotCopy, exchange: ExchangeRecord): string[] {
  const asset = escapeHtml(formatCurrency(exchange.toCurrency, exchange.toNetwork));
  const lines = [
    copy.card.arriveTitle,
    copy.card.arriveBody(asset),
    '',
    `<code>${escapeHtml(exchange.payoutAddress ?? '—')}</code>`,
  ];
  if (exchange.payoutExtraId !== null) {
    lines.push(`${copy.card.memo} <code>${escapeHtml(exchange.payoutExtraId)}</code>`);
  }
  return lines;
}

function depositLines(copy: BotCopy, exchange: ExchangeRecord): string[] {
  const from = escapeHtml(formatCurrency(exchange.fromCurrency, exchange.fromNetwork));
  const amount = `${escapeHtml(exchange.expectedFromAmount)} ${from}`;
  const lines = [
    copy.card.payTitle,
    copy.card.payBody,
    '',
    copy.card.payExactly(amount),
    `<code>${escapeHtml(exchange.payinAddress ?? '—')}</code>`,
  ];
  if (exchange.payinExtraId !== null) {
    lines.push(`${copy.card.memoRequired} <code>${escapeHtml(exchange.payinExtraId)}</code>`);
  }
  lines.push('', copy.card.payNext);
  return lines;
}

/** Подсказка о том, куда придут средства (шаг ввода адреса). */
export function payoutPrompt(toLabel: string, demo: boolean, locale: Locale = 'en'): string {
  const copy = botCopy(locale);
  const example = demo ? copy.flow.addressDemo : '';
  return `${copy.flow.addressPrompt(escapeHtml(toLabel))}${example}`;
}
