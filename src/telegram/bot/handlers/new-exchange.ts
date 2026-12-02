/**
 * Диалог «новый обмен»: монета и сеть отправки → монета и сеть получения → сумма →
 * адрес (→ memo) → черновик и котировка → подтверждение.
 *
 * Сеть спрашивается всегда, даже если она одна. Команда «/», которая уже называет пару,
 * выбирает её сразу. Тип курса не спрашивается: фиксированный, если пара его поддерживает,
 * иначе плавающий.
 *
 * Та же монета и та же сеть идут этим же обменом: ввод — сумма отправки.
 *
 * Обработчики собирают ввод и вызывают ExchangeService; проверки пары, суммы и сети
 * выполняет сервис и провайдер. Состояние диалога живёт в сессии (память процесса).
 */
import { randomUUID } from 'node:crypto';
import { GrammyError } from 'grammy';
import {
  ExchangeProviderError,
  type ProviderAmountRange,
  type ProviderCurrency,
  type RateType,
} from '../../../domain/exchanges/exchange-provider.js';
import { matchesPayoutAddressShape } from '../../../domain/exchanges/payout-address.js';
import {
  compareDecimal,
  formatDecimal,
  parseDecimal,
} from '../../../domain/shared/decimal-string.js';
import { storedUiLocale } from '../../../domain/users/ui-locale.js';
import { botCopy } from '../../../i18n/bot/index.js';
import type { BotCopy } from '../../../i18n/bot/types.js';
import type { BotContext, BotDependencies, CurrencyChoice, NewExchangeFlow } from '../context.js';
import {
  clearCurrencyCommands,
  parseCurrencyCommand,
  publishCurrencyCommands,
} from '../currency-commands.js';
import { describeFailure } from '../error-text.js';
import { escapeHtml, formatCurrency, payoutPrompt, renderExchangeCard } from '../format.js';
import {
  cancelFlowKeyboard,
  currencyKeyboard,
  exchangeCardKeyboard,
  mainMenuKeyboard,
  selectCurrencies,
  skipExtraIdKeyboard,
  type CurrencySelection,
} from '../keyboards.js';
import { parseAddressInput, parseAmountInput, parseExtraIdInput } from '../input.js';
import { reply, show } from '../ui.js';

function toChoice(currency: ProviderCurrency): CurrencyChoice {
  return {
    ticker: currency.ticker,
    network: currency.network,
    supportsFixedRate: currency.supportsFixedRate,
    extraId: currency.extraId,
  };
}

function label(choice: CurrencyChoice): string {
  return formatCurrency(choice.ticker, choice.network);
}

function copyOf(ctx: BotContext): BotCopy {
  return botCopy(storedUiLocale(ctx.appUser.languageCode));
}

const MAX_CURRENCY_QUERY = 32;

function receiveAmountPrompt(copy: BotCopy, currencyLabel: string): string {
  return [copy.flow.receiveIntro(escapeHtml(currencyLabel)), copy.flow.receiveFixed].join('\n');
}

function amountPrompt(
  copy: BotCopy,
  currencyLabel: string,
  range: ProviderAmountRange | undefined,
): string {
  const lines = [copy.flow.sendIntro(escapeHtml(currencyLabel))];
  if (range === undefined) {
    lines.push(copy.flow.rangeUnavailable);
    return lines.join('\n');
  }
  lines.push(copy.flow.minimum(escapeHtml(range.minAmount)));
  if (range.maxAmount !== null) {
    lines.push(copy.flow.maximum(escapeHtml(range.maxAmount)));
  }
  lines.push(copy.flow.outsideRange);
  return lines.join('\n');
}

function invalidAmountText(copy: BotCopy, flow: NewExchangeFlow): string {
  const min = flow.amountRange?.minAmount;
  if (min === undefined) return copy.flow.notAmount;
  return copy.flow.notAmountMin(escapeHtml(min));
}

/** Сумма уже разобрана. undefined — она внутри известного диапазона или диапазон неизвестен. */
function amountOutOfRangeText(
  copy: BotCopy,
  amount: string,
  flow: NewExchangeFlow,
): string | undefined {
  const range = flow.amountRange;
  const currency = flow.from ? label(flow.from) : '';
  if (compareDecimal(amount, '0') === 0) return copy.flow.amountZero;
  if (range !== undefined && compareDecimal(amount, range.minAmount) < 0) {
    return copy.flow.belowMin(escapeHtml(range.minAmount), escapeHtml(currency));
  }
  if (
    range?.maxAmount !== undefined &&
    range.maxAmount !== null &&
    compareDecimal(amount, range.maxAmount) > 0
  ) {
    return copy.flow.aboveMax(escapeHtml(range.maxAmount), escapeHtml(currency));
  }
  return undefined;
}

function readAmount(text: string): string | undefined {
  const parsed = parseAmountInput(text);
  if (parsed === undefined) return undefined;
  try {
    return formatDecimal(parseDecimal(parsed));
  } catch {
    return undefined;
  }
}

function chosenRateType(from: CurrencyChoice, to: CurrencyChoice): RateType {
  return from.supportsFixedRate && to.supportsFixedRate ? 'FIXED' : 'FLOATING';
}

function resetTokenList(flow: NewExchangeFlow): void {
  flow.currencyStage = 'token';
  delete flow.pendingTicker;
  flow.networkQuery = '';
  flow.networkPage = 0;
  flow.networkScope = 'popular';
}

/** Подсказка под вопросом. Курсив отделяет её от заголовка, пустая строка даёт паузу. */
function currencyHint(copy: BotCopy, flow: NewExchangeFlow, selection: CurrencySelection): string {
  if (selection.mode === 'search') {
    const query = selection.stage === 'network' ? flow.networkQuery : flow.currencyQuery;
    return copy.flow.searchMatches(escapeHtml(query));
  }
  if (selection.stage === 'network') return '';
  if (selection.mode === 'base') return copy.flow.baseHint;
  if (selection.mode === 'popular') return copy.flow.popularHint;
  return copy.flow.allHint;
}

function currencyStepText(
  copy: BotCopy,
  step: 'from' | 'to',
  flow: NewExchangeFlow,
  selection: CurrencySelection,
): string {
  if (selection.mode === 'search' && selection.items.length === 0) {
    const network = selection.stage === 'network';
    return copy.flow.nothingFound(
      network ? copy.flow.kindNetwork : copy.flow.kindTicker,
      network ? 'trx' : 'btc',
      network ? copy.flow.backWord : copy.flow.basicWord,
    );
  }

  const lines: string[] = [];
  if (step === 'to' && flow.from) {
    lines.push(copy.flow.sendingQuote(escapeHtml(label(flow.from))), '');
  } else if (step === 'from' && selection.stage === 'token') {
    lines.push(
      flow.direction === 'receive' ? copy.flow.directionReceive : copy.flow.directionSend,
      '',
    );
  }

  if (selection.stage === 'network') {
    const ticker = escapeHtml((flow.pendingTicker ?? '').toUpperCase());
    lines.push(copy.flow.chooseNetwork(ticker));
  } else if (step === 'from') {
    lines.push(copy.flow.whatSendingTitle, copy.flow.whatSendingBody);
  } else {
    lines.push(copy.flow.whatReceivingTitle, copy.flow.whatReceivingBody);
  }

  const hint = currencyHint(copy, flow, selection);
  if (hint !== '') lines.push('', hint);
  return lines.join('\n');
}

export function createNewExchangeHandlers(deps: BotDependencies) {
  const demo = deps.demo !== undefined;

  async function staleButton(ctx: BotContext): Promise<void> {
    ctx.session.flow = undefined;
    await clearCurrencyCommands(ctx, deps.logger);
    const copy = copyOf(ctx);
    await show(ctx, copy.flow.stale, mainMenuKeyboard(deps.widgetButton, copy.buttons));
  }

  async function leaveCurrencyMenu(ctx: BotContext, flow: NewExchangeFlow): Promise<void> {
    delete flow.currencyCommands;
    delete flow.commandMenuKey;
    await clearCurrencyCommands(ctx, deps.logger);
  }

  /** Ошибка котировки: недоступная пара сбрасывает диалог, сумма и сбой оставляют шаг. */
  async function reportQuoteFailure(ctx: BotContext, error: unknown): Promise<void> {
    const copy = copyOf(ctx);
    const locale = storedUiLocale(ctx.appUser.languageCode);
    if (error instanceof ExchangeProviderError && error.code === 'PAIR_NOT_SUPPORTED') {
      ctx.session.flow = undefined;
      await reply(
        ctx,
        escapeHtml(describeFailure(error, locale) ?? ''),
        mainMenuKeyboard(deps.widgetButton, copy.buttons),
      );
      return;
    }
    const message = describeFailure(error, locale);
    if (message === undefined) throw error;
    await reply(
      ctx,
      `${escapeHtml(message)}\n${copy.errors.retryAmount}`,
      cancelFlowKeyboard(copy.buttons),
    );
  }

  async function findCurrency(
    ticker: string,
    network: string,
  ): Promise<ProviderCurrency | undefined> {
    const currencies = await deps.exchanges.listCurrencies();
    return currencies.find((c) => c.ticker === ticker && c.network === network);
  }

  function currenciesFor(_flow: NewExchangeFlow): Promise<readonly ProviderCurrency[]> {
    return deps.exchanges.listCurrencies();
  }

  /** Отдельное сообщение: выбранная монета остаётся в чате, кнопки уезжают ниже. */
  function chosenFromNotice(copy: BotCopy, choice: CurrencyChoice): string {
    return copy.flow.choseFrom(escapeHtml(label(choice)));
  }

  async function announceFromChoice(ctx: BotContext, flow: NewExchangeFlow): Promise<void> {
    const from = flow.from;
    if (!from) return;
    const text = chosenFromNotice(copyOf(ctx), from);
    const messageId = ctx.callbackQuery?.message?.message_id ?? flow.screenMessageId;
    const chatId = ctx.chat?.id;
    if (messageId !== undefined && chatId !== undefined) {
      try {
        await ctx.api.editMessageText(chatId, messageId, text, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: [] },
        });
        delete flow.screenMessageId;
        return;
      } catch (error) {
        if (!(error instanceof GrammyError)) throw error;
      }
    }
    await reply(ctx, text);
    delete flow.screenMessageId;
  }

  async function showCurrencies(
    ctx: BotContext,
    flow: NewExchangeFlow,
    forceNew = false,
  ): Promise<void> {
    if (flow.step !== 'from' && flow.step !== 'to') {
      await staleButton(ctx);
      return;
    }
    const from = flow.from;
    const currencies = await currenciesFor(flow);
    const onNetwork = flow.currencyStage === 'network' && flow.pendingTicker !== undefined;
    let selection = selectCurrencies(currencies, {
      query: onNetwork ? flow.networkQuery : flow.currencyQuery,
      page: onNetwork ? flow.networkPage : flow.currencyPage,
      catalog: flow.currencyCatalog,
      stage: onNetwork ? 'network' : 'token',
      networkScope: flow.networkScope,
      ...(flow.pendingTicker !== undefined ? { ticker: flow.pendingTicker } : {}),
    });
    if (!onNetwork && flow.currencyQuery === '' && selection.items.length === 0) {
      if (selection.mode === 'base') {
        flow.currencyCatalog = 'popular';
        selection = selectCurrencies(currencies, {
          query: '',
          page: 0,
          catalog: 'popular',
          stage: 'token',
        });
      }
      if (selection.mode === 'popular') {
        flow.currencyCatalog = 'all';
        selection = selectCurrencies(currencies, {
          query: '',
          page: 0,
          catalog: 'all',
          stage: 'token',
        });
      }
    }
    if (onNetwork) flow.networkPage = selection.page;
    else flow.currencyPage = selection.page;
    const menuKey = `${flow.step}:${from?.ticker ?? ''}:${from?.network ?? ''}`;
    if (flow.commandMenuKey !== menuKey) {
      const lookup = await publishCurrencyCommands(ctx, currencies, deps.logger);
      if (lookup) {
        flow.currencyCommands = lookup;
        flow.commandMenuKey = menuKey;
      }
    }
    const copy = copyOf(ctx);
    const messageId = await show(
      ctx,
      currencyStepText(copy, flow.step, flow, selection),
      currencyKeyboard(flow.step, selection, copy.buttons),
      forceNew || ctx.callbackQuery ? undefined : flow.screenMessageId,
      forceNew,
    );
    if (messageId !== undefined) flow.screenMessageId = messageId;
  }

  async function showAmountStep(ctx: BotContext, flow: NewExchangeFlow): Promise<void> {
    const { from, to, rateType } = flow;
    if (!from || !to || !rateType) {
      await staleButton(ctx);
      return;
    }
    flow.step = 'amount';
    delete flow.amountRange;
    delete flow.depositAmount;
    const copy = copyOf(ctx);
    if (flow.direction === 'receive') {
      await show(ctx, receiveAmountPrompt(copy, label(to)), cancelFlowKeyboard(copy.buttons));
      return;
    }
    try {
      flow.amountRange = await deps.exchanges.getAmountRange({
        fromCurrency: from.ticker,
        fromNetwork: from.network,
        toCurrency: to.ticker,
        toNetwork: to.network,
        rateType,
      });
    } catch (error) {
      if (error instanceof ExchangeProviderError && error.code === 'PAIR_NOT_SUPPORTED') {
        ctx.session.flow = undefined;
        const failed = copyOf(ctx);
        await reply(
          ctx,
          escapeHtml(describeFailure(error, storedUiLocale(ctx.appUser.languageCode)) ?? ''),
          mainMenuKeyboard(deps.widgetButton, failed.buttons),
        );
        return;
      }
      if (!(error instanceof ExchangeProviderError)) throw error;
      deps.logger.warn({ code: error.code }, 'Amount range is unavailable');
    }
    await show(
      ctx,
      amountPrompt(copy, label(from), flow.amountRange),
      cancelFlowKeyboard(copy.buttons),
    );
  }

  /** Создаёт черновик, получает котировку и показывает карточку подтверждения. */
  async function finalize(
    ctx: BotContext,
    flow: NewExchangeFlow,
    extraId: string | null,
  ): Promise<void> {
    const { from, to, rateType, amount, payoutAddress } = flow;
    if (!from || !to || !rateType || amount === undefined || payoutAddress === undefined) {
      await staleButton(ctx);
      return;
    }

    // flow.id — ключ идемпотентности: повторная отправка того же сообщения не создаст дубль.
    const pair = {
      fromCurrency: from.ticker,
      fromNetwork: from.network,
      toCurrency: to.ticker,
      toNetwork: to.network,
    };
    const receive = flow.direction === 'receive';
    const depositAmount = flow.depositAmount;
    if (receive && depositAmount === undefined) {
      await staleButton(ctx);
      return;
    }
    const draft = await deps.exchanges.createDraft({
      userId: ctx.appUser.id,
      clientRequestId: flow.id,
      ...pair,
      fromAmount: depositAmount ?? amount,
      ...(receive ? { toAmount: amount, direction: 'receive' as const } : {}),
      rateType: receive ? 'FIXED' : rateType,
      payoutAddress,
      payoutExtraId: extraId,
    });
    ctx.session.flow = undefined;

    const copy = copyOf(ctx);
    const locale = storedUiLocale(ctx.appUser.languageCode);
    try {
      const exchange = await deps.exchanges.prepareConfirmation(ctx.appUser.id, draft.id);
      await reply(
        ctx,
        renderExchangeCard(exchange, { demo, locale }),
        exchangeCardKeyboard(exchange, { demo, labels: copy.buttons }),
      );
    } catch (error) {
      const text = describeFailure(error, locale);
      if (text === undefined) throw error;
      // Черновик сохранён: его можно продолжить из карточки.
      await reply(
        ctx,
        `${escapeHtml(text)}\n\n${renderExchangeCard(draft, { demo, locale })}`,
        exchangeCardKeyboard(draft, { demo, labels: copy.buttons }),
      );
    }
  }

  async function onAmount(ctx: BotContext, flow: NewExchangeFlow, text: string): Promise<void> {
    const { from, to, rateType } = flow;
    if (!from || !to || !rateType) {
      await staleButton(ctx);
      return;
    }
    const copy = copyOf(ctx);
    const amount = readAmount(text);
    if (amount === undefined) {
      await reply(ctx, invalidAmountText(copy, flow), cancelFlowKeyboard(copy.buttons));
      return;
    }
    const outOfRange = amountOutOfRangeText(copy, amount, flow);
    if (outOfRange !== undefined) {
      await reply(ctx, outOfRange, cancelFlowKeyboard(copy.buttons));
      return;
    }

    const receive = flow.direction === 'receive';
    let toAmount: string;
    let normalized: string;
    try {
      const quote = await deps.exchanges.previewQuote({
        fromCurrency: from.ticker,
        fromNetwork: from.network,
        toCurrency: to.ticker,
        toNetwork: to.network,
        fromAmount: amount,
        rateType: receive ? 'FIXED' : rateType,
        ...(receive ? { direction: 'receive' as const } : {}),
      });
      toAmount = quote.toAmount;
      normalized = quote.fromAmount;
    } catch (error) {
      await reportQuoteFailure(ctx, error);
      return;
    }

    flow.amount = receive ? toAmount : normalized;
    if (receive) flow.depositAmount = normalized;
    flow.step = 'address';
    const approx = !receive && rateType === 'FLOATING' ? '≈ ' : '';
    const locale = storedUiLocale(ctx.appUser.languageCode);
    const toText = escapeHtml(label(to));
    const fromText = escapeHtml(label(from));
    await reply(
      ctx,
      receive
        ? [
            copy.flow.recipientGets(escapeHtml(toAmount), toText),
            copy.flow.toSend(escapeHtml(normalized), fromText),
            '',
            payoutPrompt(label(to), demo, locale),
          ].join('\n')
        : [
            copy.flow.atRate(`${approx}${escapeHtml(toAmount)}`, toText),
            '',
            payoutPrompt(label(to), demo, locale),
          ].join('\n'),
      cancelFlowKeyboard(copy.buttons),
    );
  }

  async function onAddress(ctx: BotContext, flow: NewExchangeFlow, text: string): Promise<void> {
    const to = flow.to;
    if (!to) {
      await staleButton(ctx);
      return;
    }
    const copy = copyOf(ctx);
    const address = parseAddressInput(text);
    if (address === undefined) {
      await reply(ctx, copy.flow.addressInvalid, cancelFlowKeyboard(copy.buttons));
      return;
    }
    if (!demo && !matchesPayoutAddressShape(to.network, address)) {
      await reply(
        ctx,
        copy.flow.addressShape(escapeHtml(label(to))),
        cancelFlowKeyboard(copy.buttons),
      );
      return;
    }
    flow.payoutAddress = address;

    if (to.extraId === 'none') {
      await finalize(ctx, flow, null);
      return;
    }
    flow.step = 'extra_id';
    if (to.extraId === 'required') {
      await reply(
        ctx,
        copy.flow.memoRequired(escapeHtml(label(to))),
        cancelFlowKeyboard(copy.buttons),
      );
    } else {
      await reply(ctx, copy.flow.memoOptional, skipExtraIdKeyboard(copy.buttons));
    }
  }

  async function onCurrencyQuery(
    ctx: BotContext,
    flow: NewExchangeFlow,
    text: string,
  ): Promise<void> {
    const query = text.trim().toLowerCase();
    if (query.length > MAX_CURRENCY_QUERY) {
      const copy = copyOf(ctx);
      await reply(ctx, copy.flow.queryTooLong, cancelFlowKeyboard(copy.buttons));
      return;
    }
    if (flow.currencyStage === 'network') {
      flow.networkQuery = query;
      flow.networkPage = 0;
    } else {
      flow.currencyQuery = query;
      flow.currencyPage = 0;
    }
    await showCurrencies(ctx, flow);
  }

  async function onExtraId(ctx: BotContext, flow: NewExchangeFlow, text: string): Promise<void> {
    const copy = copyOf(ctx);
    const extraId = parseExtraIdInput(text);
    if (extraId === undefined) {
      await reply(
        ctx,
        copy.flow.memoInvalid,
        flow.to?.extraId === 'optional'
          ? skipExtraIdKeyboard(copy.buttons)
          : cancelFlowKeyboard(copy.buttons),
      );
      return;
    }
    await finalize(ctx, flow, extraId);
  }

  async function selectFrom(ctx: BotContext, ticker: string, network: string): Promise<void> {
    const flow = ctx.session.flow;
    const currency = flow?.step === 'from' ? await findCurrency(ticker, network) : undefined;
    if (!flow || !currency) {
      await staleButton(ctx);
      return;
    }
    flow.from = toChoice(currency);
    flow.step = 'to';
    flow.currencyQuery = '';
    flow.currencyPage = 0;
    flow.currencyCatalog = 'base';
    resetTokenList(flow);
    await announceFromChoice(ctx, flow);
    await showCurrencies(ctx, flow, true);
  }

  async function selectTo(ctx: BotContext, ticker: string, network: string): Promise<void> {
    const flow = ctx.session.flow;
    const currency = flow?.step === 'to' ? await findCurrency(ticker, network) : undefined;
    if (!flow?.from || !currency) {
      await staleButton(ctx);
      return;
    }
    const to = toChoice(currency);
    await leaveCurrencyMenu(ctx, flow);
    flow.to = to;
    flow.rateType = flow.direction === 'receive' ? 'FIXED' : chosenRateType(flow.from, to);
    await showAmountStep(ctx, flow);
  }

  /** «/xlm» из меню команд. Чужая команда остаётся обычным сообщением. */
  async function applyCurrencyCommand(
    ctx: BotContext,
    flow: NewExchangeFlow,
    text: string,
  ): Promise<boolean> {
    if (flow.step !== 'from' && flow.step !== 'to') return false;
    const name = parseCurrencyCommand(text);
    const target = name === undefined ? undefined : flow.currencyCommands?.[name];
    if (!target) return false;
    if (flow.step === 'from') await selectFrom(ctx, target.ticker, target.network);
    else await selectTo(ctx, target.ticker, target.network);
    return true;
  }

  return {
    async start(ctx: BotContext, direction: 'send' | 'receive'): Promise<void> {
      const flow: NewExchangeFlow = {
        id: randomUUID(),
        step: 'from',
        direction,
        currencyQuery: '',
        currencyPage: 0,
        currencyCatalog: 'base',
        currencyStage: 'token',
        networkScope: 'popular',
        networkQuery: '',
        networkPage: 0,
      };
      ctx.session.flow = flow;
      await showCurrencies(ctx, flow);
    },

    selectFrom,

    async selectTicker(ctx: BotContext, side: 'from' | 'to', ticker: string): Promise<void> {
      const flow = ctx.session.flow;
      if (flow?.step !== side || flow.currencyStage === 'network') {
        await staleButton(ctx);
        return;
      }
      const currencies = await currenciesFor(flow);
      const selection = selectCurrencies(currencies, {
        query: flow.currencyQuery,
        page: flow.currencyPage,
        catalog: flow.currencyCatalog,
        stage: 'token',
      });
      if (!selection.items.some((item) => item.ticker === ticker)) {
        await staleButton(ctx);
        return;
      }
      const networkScope =
        selection.mode === 'search' || selection.mode === 'all' ? 'all' : 'popular';
      const networks = selectCurrencies(currencies, {
        query: '',
        page: 0,
        catalog: flow.currencyCatalog,
        stage: 'network',
        ticker,
        networkScope,
      });
      const only =
        networks.pageCount === 1 && networks.items.length === 1 ? networks.items[0] : undefined;
      if (only !== undefined) {
        if (side === 'from') await selectFrom(ctx, only.ticker, only.network);
        else await selectTo(ctx, only.ticker, only.network);
        return;
      }
      flow.pendingTicker = ticker;
      flow.currencyStage = 'network';
      flow.networkScope = networkScope;
      flow.networkQuery = '';
      flow.networkPage = 0;
      await showCurrencies(ctx, flow);
    },

    async backToTokens(ctx: BotContext): Promise<void> {
      const flow = ctx.session.flow;
      if (
        !flow ||
        (flow.step !== 'from' && flow.step !== 'to') ||
        flow.currencyStage !== 'network'
      ) {
        await staleButton(ctx);
        return;
      }
      flow.currencyStage = 'token';
      delete flow.pendingTicker;
      flow.networkQuery = '';
      flow.networkPage = 0;
      await showCurrencies(ctx, flow);
    },

    async changePage(ctx: BotContext, direction: 'next' | 'prev'): Promise<void> {
      const flow = ctx.session.flow;
      if (!flow || (flow.step !== 'from' && flow.step !== 'to')) {
        await staleButton(ctx);
        return;
      }
      const delta = direction === 'next' ? 1 : -1;
      if (flow.currencyStage === 'network') flow.networkPage += delta;
      else flow.currencyPage += delta;
      await showCurrencies(ctx, flow);
    },

    selectTo,

    async selectRate(ctx: BotContext): Promise<void> {
      await staleButton(ctx);
    },

    async setCatalog(ctx: BotContext, catalog: 'base' | 'popular' | 'all'): Promise<void> {
      const flow = ctx.session.flow;
      if (!flow || (flow.step !== 'from' && flow.step !== 'to')) {
        await staleButton(ctx);
        return;
      }
      resetTokenList(flow);
      flow.currencyCatalog = catalog;
      flow.currencyQuery = '';
      flow.currencyPage = 0;
      await showCurrencies(ctx, flow);
    },

    /** Снова просит адрес. Незавершённый диалог при этом не сбрасывается. */
    async resumeAddress(ctx: BotContext): Promise<void> {
      const flow = ctx.session.flow;
      const to = flow?.step === 'address' ? flow.to : undefined;
      if (!flow || !to) {
        await staleButton(ctx);
        return;
      }
      const copy = copyOf(ctx);
      await show(
        ctx,
        payoutPrompt(label(to), demo, storedUiLocale(ctx.appUser.languageCode)),
        cancelFlowKeyboard(copy.buttons),
      );
    },

    /** Снимает ожидание адреса. Другой шаг диалога не трогает. */
    async dropAddressWait(ctx: BotContext): Promise<void> {
      if (ctx.session.flow?.step !== 'address') return;
      ctx.session.flow = undefined;
      await clearCurrencyCommands(ctx, deps.logger);
    },

    async skipExtraId(ctx: BotContext): Promise<void> {
      const flow = ctx.session.flow;
      if (flow?.step !== 'extra_id' || flow.to?.extraId !== 'optional') {
        await staleButton(ctx);
        return;
      }
      await finalize(ctx, flow, null);
    },

    /**
     * Текстовое сообщение как ввод для текущего шага диалога.
     * Возвращает false, если диалога нет и сообщение никто не ждал.
     */
    async onText(ctx: BotContext, text: string): Promise<boolean> {
      const flow = ctx.session.flow;
      if (!flow) return false;
      if (text.startsWith('/')) return applyCurrencyCommand(ctx, flow, text);
      switch (flow.step) {
        case 'from':
        case 'to':
          await onCurrencyQuery(ctx, flow, text);
          break;
        case 'amount':
          await onAmount(ctx, flow, text);
          break;
        case 'address':
          await onAddress(ctx, flow, text);
          break;
        case 'extra_id':
          await onExtraId(ctx, flow, text);
          break;
        default: {
          const copy = copyOf(ctx);
          await reply(ctx, copy.flow.useButton, cancelFlowKeyboard(copy.buttons));
        }
      }
      return true;
    },
  };
}
