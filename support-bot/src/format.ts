import { InlineKeyboard } from 'grammy';
import {
  supportPageCallback,
  type SupportExchange,
  type SupportExchangeSummary,
  type SupportListQuery,
} from './lookup.js';

const STATUS_LABELS: Readonly<Record<string, string>> = {
  DRAFT: 'Черновик',
  QUOTED: 'Котировка получена',
  AWAITING_CONFIRMATION: 'Ждёт подтверждения',
  CREATING: 'Создаётся',
  WAITING_DEPOSIT: 'Ожидаем платёж',
  CONFIRMING: 'Ждём подтверждения сети',
  EXCHANGING: 'Выполняется обмен',
  SENDING: 'Отправляем средства',
  FINISHED: 'Завершён',
  FAILED: 'Не удался',
  REFUNDED: 'Средства возвращены',
  VERIFYING: 'Проверяется провайдером',
  EXPIRED: 'Истёк или отменён',
};

const timeFormat = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'UTC',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Карточка заявки для админа. Кнопок и смены статуса здесь нет. */
export function renderSupportCard(exchange: SupportExchange): string {
  const lines = [
    '<b>Заявка поддержки</b>',
    escapeHtml(pairLine(exchange)),
    `Статус: ${escapeHtml(STATUS_LABELS[exchange.status] ?? exchange.status)}`,
    `<code>${escapeHtml(exchange.status)}</code>`,
    `Провайдер: ${escapeHtml(exchange.provider)} · ${code(exchange.providerStatus)}`,
    `Курс: ${exchange.rateType === 'FIXED' ? 'фиксированный' : 'плавающий'}`,
    '',
  ];
  pushAmount(
    lines,
    'Отправка',
    exchange.expectedFromAmount,
    exchange.fromCurrency,
    exchange.fromNetwork,
  );
  pushAmount(
    lines,
    'Факт отправки',
    exchange.actualFromAmount,
    exchange.fromCurrency,
    exchange.fromNetwork,
  );
  pushAmount(
    lines,
    'Получение',
    exchange.expectedToAmount,
    exchange.toCurrency,
    exchange.toNetwork,
  );
  pushAmount(
    lines,
    'Факт получения',
    exchange.actualToAmount,
    exchange.toCurrency,
    exchange.toNetwork,
  );
  lines.push(
    '',
    ...addressBlock('Депозит', exchange.payinAddress, exchange.payinExtraId),
    ...addressBlock('Выплата', exchange.payoutAddress, exchange.payoutExtraId),
    ...addressBlock('Возврат', exchange.refundAddress, exchange.refundExtraId),
    ...hashLine('Хеш депозита', exchange.payinHash),
    ...hashLine('Хеш выплаты', exchange.payoutHash),
    ...hashLine('Хеш возврата', exchange.refundHash),
    '',
    `ID: <code>${escapeHtml(exchange.id)}</code>`,
    `ID провайдера: ${code(exchange.providerExchangeId)}`,
    `Telegram ID: <code>${escapeHtml(exchange.telegramId)}</code>`,
    `Username: ${code(exchange.username === null ? null : `@${exchange.username}`)}`,
    `Создана: ${escapeHtml(formatTime(exchange.createdAt))}`,
    `Статус изменён: ${escapeHtml(formatTime(exchange.statusChangedAt))}`,
  );
  return lines
    .join('\n')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim();
}

/** Список заявок одного имени. Полный ID можно отправить следом, чтобы открыть карточку. */
export function renderSupportList(
  username: string,
  exchanges: readonly SupportExchangeSummary[],
  page: { readonly page: number; readonly pageCount: number },
): string {
  const title = /^\d+$/.test(username) ? username : `@${username}`;
  const lines = [`<b>Заявки ${escapeHtml(title)}</b>`];
  const telegramIds = new Set(exchanges.map((exchange) => exchange.telegramId));
  if (telegramIds.size === 1) {
    const telegramId = exchanges[0]?.telegramId;
    if (telegramId !== undefined) lines.push(`Telegram ID: <code>${escapeHtml(telegramId)}</code>`);
  }
  if (page.pageCount > 1) {
    lines.push(`Страница ${String(page.page + 1)} из ${String(page.pageCount)}.`);
  }
  lines.push('');
  for (const exchange of exchanges) {
    lines.push(
      escapeHtml(formatTime(exchange.createdAt)),
      escapeHtml(pairLine(exchange)),
      `${escapeHtml(exchange.expectedFromAmount)} · ${escapeHtml(STATUS_LABELS[exchange.status] ?? exchange.status)}`,
    );
    if (telegramIds.size > 1) {
      lines.push(`Telegram ID: <code>${escapeHtml(exchange.telegramId)}</code>`);
    }
    lines.push(`ID: <code>${escapeHtml(exchange.id)}</code>`, '');
  }
  lines.push('Пришлите ID, чтобы открыть карточку.');
  return lines.join('\n').trim();
}

/** Кнопки листания. На одной странице их нет. */
export function supportListKeyboard(
  query: SupportListQuery,
  page: number,
  pageCount: number,
): InlineKeyboard | undefined {
  if (pageCount <= 1) return undefined;
  const keyboard = new InlineKeyboard();
  if (page > 0) keyboard.text('◀️ Назад', supportPageCallback(query, page - 1));
  if (page + 1 < pageCount) keyboard.text('Дальше ▶️', supportPageCallback(query, page + 1));
  const row = keyboard.inline_keyboard[0];
  if (row === undefined || row.length === 0) return undefined;
  return keyboard;
}

function pairLine(exchange: SupportExchange | SupportExchangeSummary): string {
  return `${asset(exchange.fromCurrency, exchange.fromNetwork)} → ${asset(exchange.toCurrency, exchange.toNetwork)}`;
}

function asset(currency: string, network: string): string {
  return `${currency.toUpperCase()} / ${network}`;
}

function pushAmount(
  lines: string[],
  label: string,
  amount: string | null,
  currency: string,
  network: string,
): void {
  if (amount === null) return;
  lines.push(`${label}: <b>${escapeHtml(`${amount} ${asset(currency, network)}`)}</b>`);
}

function addressBlock(title: string, address: string | null, extraId: string | null): string[] {
  if (address === null && extraId === null) return [];
  const lines = ['', title];
  if (address !== null) lines.push(`<code>${escapeHtml(address)}</code>`);
  if (extraId !== null) lines.push(`Memo: <code>${escapeHtml(extraId)}</code>`);
  return lines;
}

function hashLine(label: string, value: string | null): string[] {
  if (value === null) return [];
  return [`${label}: <code>${escapeHtml(value)}</code>`];
}

function code(value: string | null): string {
  return value === null ? '—' : `<code>${escapeHtml(value)}</code>`;
}

function formatTime(date: Date): string {
  return `${timeFormat.format(date)} UTC`;
}
