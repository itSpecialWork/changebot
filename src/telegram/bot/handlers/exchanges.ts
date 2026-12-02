/**
 * Список обменов и карточка обмена. Обработчики только вызывают ExchangeService
 * и показывают результат: правила переходов статусов находятся в сервисе.
 */
import {
  ExchangeNotSyncableError,
  ExchangeStatusConflictError,
} from '../../../application/exchanges/errors.js';
import { ExchangeProviderError } from '../../../domain/exchanges/exchange-provider.js';
import type { ExchangeRecord } from '../../../domain/exchanges/exchange.js';
import { storedUiLocale } from '../../../domain/users/ui-locale.js';
import { botCopy } from '../../../i18n/bot/index.js';
import type { BotCopy } from '../../../i18n/bot/types.js';
import type { BotContext, BotDependencies } from '../context.js';
import { describeFailure } from '../error-text.js';
import { escapeHtml, renderExchangeCard } from '../format.js';
import {
  EXCHANGE_PAGE_SIZE,
  exchangeCardKeyboard,
  exchangeListKeyboard,
  mainMenuKeyboard,
} from '../keyboards.js';
import { show } from '../ui.js';

function copyOf(ctx: BotContext): BotCopy {
  return botCopy(storedUiLocale(ctx.appUser.languageCode));
}

export function createExchangeHandlers(deps: BotDependencies) {
  const demo = deps.demo !== undefined;

  async function showCard(
    ctx: BotContext,
    exchange: ExchangeRecord,
    notice?: string,
    fullReceipt = false,
  ): Promise<void> {
    const copy = copyOf(ctx);
    const locale = storedUiLocale(ctx.appUser.languageCode);
    const card = renderExchangeCard(exchange, { demo, fullReceipt, locale });
    const text = notice ? `${escapeHtml(notice)}\n\n${card}` : card;
    await show(
      ctx,
      text,
      exchangeCardKeyboard(exchange, { demo, fullReceipt, labels: copy.buttons }),
    );
  }

  async function showCurrent(ctx: BotContext, exchangeId: string, notice?: string): Promise<void> {
    await showCard(ctx, await deps.exchanges.getForUser(ctx.appUser.id, exchangeId), notice);
  }

  return {
    async list(ctx: BotContext, page = 0): Promise<void> {
      const copy = copyOf(ctx);
      const pendingAddress = ctx.session.flow?.step === 'address';
      const warning = pendingAddress ? `${copy.list.waitingAddress}\n\n` : '';
      const total = await deps.exchanges.countForUser(ctx.appUser.id);
      if (total === 0 && !pendingAddress) {
        await show(ctx, copy.list.empty, mainMenuKeyboard(deps.widgetButton, copy.buttons));
        return;
      }
      const pageCount = Math.max(1, Math.ceil(total / EXCHANGE_PAGE_SIZE));
      const requested = Number.isSafeInteger(page) && page > 0 ? page : 0;
      const current = Math.min(requested, pageCount - 1);
      const exchanges =
        total === 0
          ? []
          : await deps.exchanges.listForUser(
              ctx.appUser.id,
              EXCHANGE_PAGE_SIZE,
              current * EXCHANGE_PAGE_SIZE,
            );
      const heading = copy.list.heading;
      const body =
        exchanges.length === 0
          ? copy.list.empty
          : pageCount > 1
            ? `${heading}\n${copy.list.page(current + 1, pageCount)}`
            : heading;
      await show(
        ctx,
        `${warning}${body}`,
        exchangeListKeyboard(exchanges, {
          pendingAddress,
          page: current,
          pageCount,
          labels: copy.buttons,
        }),
      );
    },

    async open(ctx: BotContext, exchangeId: string): Promise<void> {
      await showCurrent(ctx, exchangeId);
    },

    /** Полная квитанция показывает хеш выплаты. Короткая карточка его снова прячет. */
    async showReceipt(ctx: BotContext, exchangeId: string, full: boolean): Promise<void> {
      await showCard(
        ctx,
        await deps.exchanges.getForUser(ctx.appUser.id, exchangeId),
        undefined,
        full,
      );
    },

    /** DRAFT/QUOTED → AWAITING_CONFIRMATION: свежая котировка и запрос подтверждения. */
    async prepare(ctx: BotContext, exchangeId: string): Promise<void> {
      const exchange = await deps.exchanges.prepareConfirmation(ctx.appUser.id, exchangeId);
      await showCard(ctx, exchange);
    },

    /** Подтверждение: единственное место, откуда запускается создание обмена у провайдера. */
    async confirm(ctx: BotContext, exchangeId: string): Promise<void> {
      try {
        await showCard(ctx, await deps.exchanges.confirmAndCreate(ctx.appUser.id, exchangeId));
      } catch (error) {
        // Повторное нажатие или сбой провайдера: показываем актуальное состояние обмена.
        if (error instanceof ExchangeStatusConflictError) {
          await showCurrent(ctx, exchangeId, copyOf(ctx).list.alreadyProcessed);
        } else if (error instanceof ExchangeProviderError) {
          await showCurrent(
            ctx,
            exchangeId,
            describeFailure(error, storedUiLocale(ctx.appUser.languageCode)),
          );
        } else {
          throw error;
        }
      }
    },

    async cancel(ctx: BotContext, exchangeId: string): Promise<void> {
      await showCard(
        ctx,
        await deps.exchanges.cancelByUser(ctx.appUser.id, exchangeId),
        copyOf(ctx).list.cancelled,
      );
    },

    /** Только в тестовом режиме: двигает обмен у mock-провайдера и сразу сверяет статус. */
    async advanceDemo(ctx: BotContext, exchangeId: string): Promise<void> {
      if (!deps.demo) {
        await showCurrent(ctx, exchangeId);
        return;
      }
      const exchange = await deps.exchanges.getForUser(ctx.appUser.id, exchangeId);
      if (exchange.providerExchangeId === null) {
        await showCard(ctx, exchange, copyOf(ctx).list.noProvider);
        return;
      }

      try {
        deps.demo.advanceProviderStatus(exchange.providerExchangeId);
      } catch (error) {
        const copy = copyOf(ctx);
        const notice =
          error instanceof ExchangeProviderError && error.code === 'NOT_FOUND'
            ? copy.list.demoForgotten
            : copy.list.demoStuck;
        await showCard(ctx, exchange, notice);
        return;
      }

      try {
        // Сверка с провайдером меняет статус и ставит уведомление в outbox.
        const { exchange: synced } = await deps.exchanges.syncWithProvider(exchange.id);
        await showCard(ctx, synced, copyOf(ctx).list.demoMoved);
      } catch (error) {
        if (error instanceof ExchangeNotSyncableError) {
          await showCurrent(ctx, exchangeId);
          return;
        }
        throw error;
      }
    },
  };
}
