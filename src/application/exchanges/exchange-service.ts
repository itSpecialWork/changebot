/**
 * ExchangeService: единственное место, где меняются статусы обмена.
 *
 * Каждый переход проходит через assertTransition и записывается в историю
 * вместе с изменением обмена (атомарно, в репозитории). Вызовы провайдера
 * выполняются вне транзакций БД и с таймаутом.
 *
 * Порядок критичен там, где есть внешний побочный эффект: статус CREATING
 * фиксируется в БД ДО обращения к провайдеру. Благодаря compare-and-set только
 * один из параллельных запросов (например, при двойном нажатии «Подтвердить»)
 * дойдёт до createExchange.
 */
import type { ExchangeProviderKind, ExchangeRecord } from '../../domain/exchanges/exchange.js';
import {
  ExchangeProviderError,
  type CurrencyPair,
  type ExchangeProvider,
  type ProviderAmountRange,
  type ProviderCurrency,
  type ProviderExchangeStatus,
  type ProviderQuote,
  type RateType,
} from '../../domain/exchanges/exchange-provider.js';
import {
  assertTransition,
  InvalidExchangeStatusTransitionError,
  isTerminalStatus,
  type ExchangeStatus,
} from '../../domain/exchanges/status-transitions.js';
import {
  formatDecimal,
  InvalidDecimalError,
  parseDecimal,
} from '../../domain/shared/decimal-string.js';
import type { Logger } from '../../observability/logger.js';
import { buildExchangeStatusNotification } from '../notifications/exchange-status-notification.js';
import type { NotificationDraft } from '../notifications/notification-repository.js';
import { computeBackoffDelayMs } from './backoff.js';
import {
  ExchangeNotCancellableError,
  ExchangeNotFoundError,
  ExchangeNotSyncableError,
  ExchangeStatusConflictError,
  IdempotencyKeyReuseError,
  InvalidExchangeInputError,
  QuoteExpiredError,
} from './errors.js';
import type { ExchangePatch, ExchangeRepository } from './exchange-repository.js';

export interface ExchangeServiceConfig {
  /** Сколько живёт черновик без котировки. */
  readonly draftTtlMs: number;
  /** Срок жизни floating-котировки (провайдер срок для неё не задаёт). */
  readonly floatingQuoteTtlMs: number;
  /** Через сколько worker должен закрыть обмен, зависший в CREATING. */
  readonly creatingRecoveryDelayMs: number;
  /** Сколько ChangeNOW ждёт депозит на фиксированном курсе после выдачи кошелька. */
  readonly fixedDepositWindowMs: number;
  /** Сколько ChangeNOW ждёт депозит на плавающем курсе. */
  readonly floatingDepositWindowMs: number;
  /** Интервал опроса провайдера для активных обменов. */
  readonly pollIntervalMs: number;
  readonly failureBackoffBaseMs: number;
  readonly failureBackoffMaxMs: number;
  /** После скольких неудач подряд проверка логируется как error (сигнал для разбора). */
  readonly failureAlertThreshold: number;
  /** Таймаут одного вызова провайдера. */
  readonly providerTimeoutMs: number;
}

export const DEFAULT_EXCHANGE_SERVICE_CONFIG: ExchangeServiceConfig = {
  draftTtlMs: 30 * 60_000,
  floatingQuoteTtlMs: 5 * 60_000,
  creatingRecoveryDelayMs: 2 * 60_000,
  fixedDepositWindowMs: 20 * 60_000,
  floatingDepositWindowMs: 24 * 60 * 60_000,
  pollIntervalMs: 30_000,
  failureBackoffBaseMs: 30_000,
  failureBackoffMaxMs: 15 * 60_000,
  failureAlertThreshold: 10,
  providerTimeoutMs: 10_000,
};

export interface ExchangeServiceDependencies {
  readonly repository: ExchangeRepository;
  readonly provider: ExchangeProvider;
  readonly providerKind: ExchangeProviderKind;
  readonly logger: Logger;
  readonly now?: () => Date;
  readonly config?: Partial<ExchangeServiceConfig>;
}

export interface CreateDraftInput {
  readonly userId: string;
  /** Идентификатор запроса от клиента (например, id callback-кнопки): защита от дублей. */
  readonly clientRequestId: string;
  readonly fromCurrency: string;
  readonly fromNetwork: string;
  readonly toCurrency: string;
  readonly toNetwork: string;
  readonly fromAmount: string;
  /**
   * Сумма получения. Заполняется только для «Получить»: fromAmount тогда — депозит
   * из обратной котировки, а создание идёт фиксированным type=reverse.
   */
  readonly toAmount?: string;
  readonly direction?: 'send' | 'receive';
  readonly rateType: RateType;
  readonly payoutAddress: string;
  readonly payoutExtraId?: string | null;
  readonly refundAddress?: string | null;
  readonly refundExtraId?: string | null;
}

export interface PreviewQuoteInput extends CurrencyPair {
  readonly fromAmount: string;
  readonly rateType: RateType;
  readonly direction?: 'send' | 'receive';
}

export interface AmountRangeInput extends CurrencyPair {
  readonly rateType: RateType;
}

export type SyncOutcome = 'transitioned' | 'unchanged' | 'deferred';

export interface SyncResult {
  readonly outcome: SyncOutcome;
  /** Для deferred: машинный код причины. */
  readonly reason?: string;
  readonly exchange: ExchangeRecord;
}

export interface PollSummary {
  /** Сколько обменов захвачено в этот проход. */
  readonly claimed: number;
  readonly transitioned: number;
  readonly unchanged: number;
  readonly deferred: number;
  /** Непредвиденные ошибки по отдельным обменам (обмен будет проверен после истечения lease). */
  readonly errors: number;
}

/** Статусы, в которых у обмена есть провайдерская часть и его нужно опрашивать. */
const PROVIDER_TRACKED_STATUSES: readonly ExchangeStatus[] = [
  'WAITING_DEPOSIT',
  'CONFIRMING',
  'EXCHANGING',
  'SENDING',
  'VERIFYING',
];

/** Статусы, в которых пользователь может отказаться: у провайдера обмена ещё нет. */
const CANCELLABLE_STATUSES: readonly ExchangeStatus[] = [
  'DRAFT',
  'QUOTED',
  'AWAITING_CONFIRMATION',
];

/** Обратный обмен узнаётся по ключу идемпотентности: отдельной колонки в схеме нет. */
function isReceiveExchange(exchange: { readonly idempotencyKey: string }): boolean {
  return exchange.idempotencyKey.startsWith('receive:');
}

interface MoveOptions {
  readonly nextCheckAt: Date | null;
  readonly patch?: ExchangePatch;
  readonly notification?: NotificationDraft;
}

/** Хэши, которые провайдер уже знает. Пустое значение уже сохранённый хэш не затирает. */
function transactionHashPatch(
  remote: Pick<ProviderExchangeStatus, 'payinHash' | 'payoutHash' | 'refundHash'>,
): { payinHash?: string; payoutHash?: string; refundHash?: string } {
  return {
    ...(remote.payinHash !== null ? { payinHash: remote.payinHash } : {}),
    ...(remote.payoutHash !== null ? { payoutHash: remote.payoutHash } : {}),
    ...(remote.refundHash !== null ? { refundHash: remote.refundHash } : {}),
  };
}

function requireNonEmpty(value: string, field: string): void {
  if (value.trim() === '') {
    throw new InvalidExchangeInputError(`${field} must not be empty`);
  }
}

function normalizeOptional(value: string | null | undefined, field: string): string | null {
  if (value === null || value === undefined) return null;
  requireNonEmpty(value, field);
  return value;
}

function normalizeAmount(value: string): string {
  let scaled: bigint;
  try {
    scaled = parseDecimal(value);
  } catch (error) {
    if (error instanceof InvalidDecimalError) {
      throw new InvalidExchangeInputError('fromAmount is not a valid decimal');
    }
    throw error;
  }
  if (scaled <= 0n) {
    throw new InvalidExchangeInputError('fromAmount must be positive');
  }
  return formatDecimal(scaled);
}

interface DraftAmounts {
  readonly expectedFromAmount: string;
  readonly expectedToAmount: string | null;
  readonly rateType: RateType;
}

interface CreatedLeg {
  readonly providerExchangeId: string;
  readonly payinAddress: string;
  readonly payinExtraId: string | null;
  readonly providerStatus: string;
  readonly expectedFromAmount: string;
  readonly expectedToAmount: string;
}

export class ExchangeService {
  private readonly repository: ExchangeRepository;
  private readonly provider: ExchangeProvider;
  private readonly providerKind: ExchangeProviderKind;
  private readonly logger: Logger;
  private readonly now: () => Date;
  private readonly config: ExchangeServiceConfig;

  constructor(deps: ExchangeServiceDependencies) {
    this.repository = deps.repository;
    this.provider = deps.provider;
    this.providerKind = deps.providerKind;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.config = { ...DEFAULT_EXCHANGE_SERVICE_CONFIG, ...deps.config };
  }

  /** Создаёт черновик. Повтор с тем же clientRequestId возвращает тот же обмен. */
  async createDraft(input: CreateDraftInput): Promise<ExchangeRecord> {
    requireNonEmpty(input.clientRequestId, 'clientRequestId');
    requireNonEmpty(input.payoutAddress, 'payoutAddress');
    const amounts = this.exchangeDraftAmounts(input);
    const receive = input.direction === 'receive';
    const draft = {
      userId: input.userId,
      provider: this.providerKind,
      idempotencyKey: `${receive ? 'receive' : 'exchange'}:${input.userId}:${input.clientRequestId}`,
      fromCurrency: input.fromCurrency,
      fromNetwork: input.fromNetwork,
      toCurrency: input.toCurrency,
      toNetwork: input.toNetwork,
      expectedFromAmount: amounts.expectedFromAmount,
      expectedToAmount: amounts.expectedToAmount,
      payoutAddress: input.payoutAddress,
      payoutExtraId: normalizeOptional(input.payoutExtraId, 'payoutExtraId'),
      refundAddress: normalizeOptional(input.refundAddress, 'refundAddress'),
      refundExtraId: normalizeOptional(input.refundExtraId, 'refundExtraId'),
      rateType: amounts.rateType,
      nextCheckAt: new Date(this.now().getTime() + this.config.draftTtlMs),
    };

    const { exchange, created } = await this.repository.createDraft(draft);
    if (!created) {
      const same =
        exchange.fromCurrency === draft.fromCurrency &&
        exchange.fromNetwork === draft.fromNetwork &&
        exchange.toCurrency === draft.toCurrency &&
        exchange.toNetwork === draft.toNetwork &&
        exchange.expectedFromAmount === draft.expectedFromAmount &&
        exchange.expectedToAmount === draft.expectedToAmount &&
        exchange.rateType === draft.rateType &&
        exchange.payoutAddress === draft.payoutAddress &&
        exchange.payoutExtraId === draft.payoutExtraId &&
        exchange.refundAddress === draft.refundAddress &&
        exchange.refundExtraId === draft.refundExtraId;
      if (!same) {
        throw new IdempotencyKeyReuseError();
      }
    }
    return exchange;
  }

  /** Список валют провайдера (для выбора монеты отправки). */
  async listCurrencies(): Promise<readonly ProviderCurrency[]> {
    return this.provider.getCurrencies(this.callOptions());
  }

  /**
   * Предварительная котировка без создания обмена: быстрая проверка пары и суммы
   * до того, как пользователь начнёт вводить адрес. Ничего не сохраняет.
   */
  async previewQuote(input: PreviewQuoteInput): Promise<ProviderQuote> {
    return this.provider.getQuote(
      {
        fromCurrency: input.fromCurrency,
        fromNetwork: input.fromNetwork,
        toCurrency: input.toCurrency,
        toNetwork: input.toNetwork,
        fromAmount: normalizeAmount(input.fromAmount),
        rateType: input.direction === 'receive' ? 'FIXED' : input.rateType,
        ...(input.direction === 'receive' ? { direction: 'receive' as const } : {}),
      },
      this.callOptions(),
    );
  }

  /**
   * Допустимый диапазон суммы отправки для уже выбранной пары.
   * Ничего не сохраняет. Суммы приводятся к десятичным строкам.
   */
  async getAmountRange(input: AmountRangeInput): Promise<ProviderAmountRange> {
    const range = await this.provider.getAmountRange(
      {
        fromCurrency: input.fromCurrency,
        fromNetwork: input.fromNetwork,
        toCurrency: input.toCurrency,
        toNetwork: input.toNetwork,
        rateType: input.rateType,
      },
      this.callOptions(),
    );
    return {
      minAmount: normalizeAmount(range.minAmount),
      maxAmount: range.maxAmount === null ? null : normalizeAmount(range.maxAmount),
    };
  }

  /** Обмен пользователя. Чужой обмен неотличим от несуществующего. */
  async getForUser(userId: string, exchangeId: string): Promise<ExchangeRecord> {
    return this.loadOwned(userId, exchangeId);
  }

  /** Обмены пользователя, новые первыми. offset пропускает более новые. */
  async listForUser(userId: string, limit: number, offset = 0): Promise<ExchangeRecord[]> {
    return this.repository.listByUser(userId, limit, offset);
  }

  /** Сколько обменов есть у пользователя. */
  async countForUser(userId: string): Promise<number> {
    return this.repository.countByUser(userId);
  }

  /**
   * Доводит черновик до AWAITING_CONFIRMATION (DRAFT → QUOTED → AWAITING_CONFIRMATION).
   * Безопасно повторять: уже выполненные шаги пропускаются.
   */
  async prepareConfirmation(userId: string, exchangeId: string): Promise<ExchangeRecord> {
    let exchange = await this.loadOwned(userId, exchangeId);
    if (exchange.status === 'DRAFT') {
      exchange = await this.requestQuote(userId, exchangeId);
    }
    if (exchange.status === 'QUOTED') {
      exchange = await this.requestConfirmation(userId, exchangeId);
    }
    this.requireStatus(exchange, 'AWAITING_CONFIRMATION');
    return exchange;
  }

  /**
   * Отмена пользователем до создания обмена у провайдера.
   * Отдельного статуса «отменён» нет: оба исхода — EXPIRED.
   * Если срок котировки или черновика уже прошёл, причина quote_expired или
   * draft_expired. user_cancelled остаётся только пока срок ещё жив.
   * Уведомление не ставится: карточку пользователь видит в этом же диалоге.
   */
  async cancelByUser(userId: string, exchangeId: string): Promise<ExchangeRecord> {
    const exchange = await this.loadOwned(userId, exchangeId);
    if (!CANCELLABLE_STATUSES.includes(exchange.status)) {
      throw new ExchangeNotCancellableError(exchange.id, exchange.status);
    }
    const reason = this.expiryReason(exchange, { claimed: false }) ?? 'user_cancelled';
    return this.move(exchange, 'EXPIRED', reason, { nextCheckAt: null });
  }

  /** DRAFT → QUOTED: запрашивает котировку у провайдера. */
  async requestQuote(userId: string, exchangeId: string): Promise<ExchangeRecord> {
    const exchange = await this.loadOwned(userId, exchangeId);
    this.requireStatus(exchange, 'DRAFT');

    const receive = isReceiveExchange(exchange);
    const quote = await this.provider.getQuote(
      {
        fromCurrency: exchange.fromCurrency,
        fromNetwork: exchange.fromNetwork,
        toCurrency: exchange.toCurrency,
        toNetwork: exchange.toNetwork,
        fromAmount: receive
          ? this.requireValue(exchange.expectedToAmount, 'expectedToAmount')
          : exchange.expectedFromAmount,
        rateType: receive ? 'FIXED' : exchange.rateType,
        ...(receive ? { direction: 'receive' as const } : {}),
      },
      this.callOptions(),
    );

    const quoteExpiresAt =
      quote.expiresAt ?? new Date(this.now().getTime() + this.config.floatingQuoteTtlMs);
    return this.move(exchange, 'QUOTED', 'quote_obtained', {
      nextCheckAt: quoteExpiresAt,
      patch: {
        ...(receive ? { expectedFromAmount: quote.fromAmount } : {}),
        expectedToAmount: quote.toAmount,
        providerRateId: quote.rateId,
        quoteExpiresAt,
      },
    });
  }

  /** QUOTED → AWAITING_CONFIRMATION: котировка показана пользователю. */
  async requestConfirmation(userId: string, exchangeId: string): Promise<ExchangeRecord> {
    const exchange = await this.loadOwned(userId, exchangeId);
    this.requireStatus(exchange, 'QUOTED');
    await this.expireIfQuoteExpired(exchange);

    return this.move(exchange, 'AWAITING_CONFIRMATION', 'confirmation_requested', {
      nextCheckAt: this.requireQuoteDeadline(exchange),
    });
  }

  /**
   * AWAITING_CONFIRMATION → CREATING → WAITING_DEPOSIT.
   *
   * Исходы вызова провайдера:
   *  - успех: WAITING_DEPOSIT;
   *  - окончательный отказ (не UNAVAILABLE): FAILED, ошибка пробрасывается;
   *  - временная ошибка или таймаут: исход неизвестен (провайдер мог создать обмен),
   *    поэтому обмен остаётся в CREATING для восстановления, ошибка пробрасывается.
   */
  async confirmAndCreate(userId: string, exchangeId: string): Promise<ExchangeRecord> {
    const exchange = await this.loadOwned(userId, exchangeId);
    this.requireStatus(exchange, 'AWAITING_CONFIRMATION');
    await this.expireIfQuoteExpired(exchange);

    const now = this.now();
    // Compare-and-set: при гонке проигравший получит ExchangeStatusConflictError
    // и до провайдера не дойдёт.
    const creating = await this.move(exchange, 'CREATING', 'user_confirmed', {
      nextCheckAt: new Date(now.getTime() + this.config.creatingRecoveryDelayMs),
    });

    let created: CreatedLeg;
    try {
      created = await this.openAtProvider(creating);
    } catch (error) {
      if (error instanceof ExchangeProviderError && !error.retryable) {
        await this.move(creating, 'FAILED', `create_failed_${error.code.toLowerCase()}`, {
          nextCheckAt: null,
        });
      } else {
        this.logger.warn(
          { exchangeId, err: error },
          'Provider createExchange outcome unknown, exchange stays in CREATING',
        );
      }
      throw error;
    }

    try {
      return await this.move(creating, 'WAITING_DEPOSIT', 'provider_exchange_created', {
        nextCheckAt: new Date(this.now().getTime() + this.config.pollIntervalMs),
        patch: {
          providerExchangeId: created.providerExchangeId,
          payinAddress: created.payinAddress,
          payinExtraId: created.payinExtraId,
          providerStatus: created.providerStatus,
          expectedFromAmount: created.expectedFromAmount,
          expectedToAmount: created.expectedToAmount,
        },
      });
    } catch (error) {
      // Обмен у провайдера создан, а сохранить результат не удалось: нужен ручной разбор.
      this.logger.error(
        { exchangeId, providerExchangeId: created.providerExchangeId, err: error },
        'Provider exchange created but local state was not saved',
      );
      throw error;
    }
  }

  /**
   * Сверяет обмен с провайдером и применяет новый статус.
   *
   * Временная ошибка провайдера (UNAVAILABLE) не бросается наружу: обмен
   * остаётся в текущем статусе, счётчик неудач растёт, проверка откладывается
   * с backoff. Окончательный отказ повторно не опрашивается: обмен переходит
   * в FAILED и покидает очередь.
   */
  async syncWithProvider(exchangeId: string): Promise<SyncResult> {
    const exchange = await this.repository.findById(exchangeId);
    if (!exchange) {
      throw new ExchangeNotFoundError(exchangeId);
    }
    if (
      !PROVIDER_TRACKED_STATUSES.includes(exchange.status) ||
      exchange.providerExchangeId === null
    ) {
      throw new ExchangeNotSyncableError(exchangeId, exchange.status);
    }

    let remote: ProviderExchangeStatus;
    try {
      remote = await this.fetchRemoteStatus(exchange);
    } catch (error) {
      if (error instanceof ExchangeProviderError) {
        if (!error.retryable) return this.failProviderCheck(exchange, error.code);
        return this.defer(exchange, `provider_${error.code.toLowerCase()}`);
      }
      throw error;
    }

    const now = this.now();

    if (
      remote.status === 'FINISHED' &&
      (remote.actualFromAmount === null || remote.actualToAmount === null)
    ) {
      // Политика: завершение без фактических сумм не фиксируем и не подставляем
      // выдуманные значения. Обмен остаётся в текущем статусе и перепроверяется.
      return this.defer(exchange, 'finished_without_amounts');
    }

    if (this.depositWindowElapsed(exchange, remote, now)) {
      const notification = buildExchangeStatusNotification(exchange, 'EXPIRED');
      const updated = await this.move(exchange, 'EXPIRED', 'deposit_window_elapsed', {
        nextCheckAt: null,
        ...(notification ? { notification } : {}),
        patch: {
          providerStatus: remote.providerStatus,
          lastCheckedAt: now,
          ...transactionHashPatch(remote),
        },
      });
      return { outcome: 'transitioned', exchange: updated };
    }

    if (remote.status === exchange.status) {
      const updated = await this.repository.recordCheckSuccess({
        exchangeId,
        expectedStatus: exchange.status,
        at: now,
        nextCheckAt: new Date(now.getTime() + this.config.pollIntervalMs),
        providerStatus: remote.providerStatus,
        ...transactionHashPatch(remote),
      });
      return { outcome: 'unchanged', exchange: updated };
    }

    try {
      assertTransition(exchange.status, remote.status);
    } catch (error) {
      if (error instanceof InvalidExchangeStatusTransitionError) {
        this.logger.error(
          { exchangeId, from: error.from, to: error.to },
          'Provider reported an impossible status transition',
        );
        return this.defer(exchange, 'invalid_transition');
      }
      throw error;
    }

    // Уведомляем только о переходах, замеченных при сверке с провайдером: на
    // действия пользователя в диалоге (подтверждение, истечение котировки) бот отвечает сам.
    const notification = buildExchangeStatusNotification(exchange, remote.status);
    const updated = await this.move(exchange, remote.status, 'provider_status_changed', {
      nextCheckAt: isTerminalStatus(remote.status)
        ? null
        : new Date(now.getTime() + this.config.pollIntervalMs),
      ...(notification ? { notification } : {}),
      patch: {
        providerStatus: remote.providerStatus,
        lastCheckedAt: now,
        ...transactionHashPatch(remote),
        ...(remote.actualFromAmount !== null ? { actualFromAmount: remote.actualFromAmount } : {}),
        ...(remote.actualToAmount !== null ? { actualToAmount: remote.actualToAmount } : {}),
      },
    });
    return { outcome: 'transitioned', exchange: updated };
  }

  /**
   * Один проход фонового опроса.
   *
   * Сначала закрывает обмены, которых у провайдера ещё нет и чей nextCheckAt
   * уже прошёл: DRAFT, QUOTED, AWAITING_CONFIRMATION → EXPIRED. Затем CREATING
   * без id провайдера → FAILED, повторно обмен у провайдера не создаётся.
   * Затем захватывает до `limit` созревших обменов с id провайдера и сверяет
   * каждый. Окно депозита закрывает WAITING_DEPOSIT только после успешного
   * ответа, который всё ещё ждёт оплату. Ошибка одного не влияет на остальные.
   *
   * Lease (nextCheckAt) покрывает вызов провайдера с запасом. Если проверка
   * не завершилась, обмен вернётся в работу после истечения lease.
   */
  async pollDueExchanges(limit: number): Promise<PollSummary> {
    const expired = await this.expireDueBeforeProvider(limit);
    const creating = await this.failStuckCreating(limit);
    const polled = await this.pollProviderExchanges(limit);
    return {
      claimed: expired.claimed + creating.claimed + polled.claimed,
      transitioned: expired.transitioned + creating.transitioned + polled.transitioned,
      unchanged: expired.unchanged + creating.unchanged + polled.unchanged,
      deferred: polled.deferred,
      errors: expired.errors + creating.errors + polled.errors,
    };
  }

  private async pollProviderExchanges(limit: number): Promise<PollSummary> {
    const now = this.now();
    const ids = await this.repository.claimDueForProviderCheck({
      now,
      limit,
      statuses: PROVIDER_TRACKED_STATUSES,
      provider: this.providerKind,
      leaseUntil: new Date(now.getTime() + this.config.providerTimeoutMs * 2),
    });

    const results = await Promise.allSettled(ids.map((id) => this.syncWithProvider(id)));

    let transitioned = 0;
    let unchanged = 0;
    let deferred = 0;
    let errors = 0;
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        if (result.value.outcome === 'transitioned') transitioned += 1;
        else if (result.value.outcome === 'unchanged') unchanged += 1;
        else deferred += 1;
      } else {
        errors += 1;
        this.logger.error(
          { exchangeId: ids[index], err: result.reason },
          'Unexpected error while checking exchange',
        );
      }
    });
    return { claimed: ids.length, transitioned, unchanged, deferred, errors };
  }

  /**
   * Закрывает просроченные обмены до провайдера. Захват сдвигает nextCheckAt,
   * поэтому черновик после захвата закрывается по статусу, а котировка — по
   * quoteExpiresAt, который захват не трогает.
   * О котировке пишем в чат: пользователя в диалоге уже нет. Черновик молча:
   * карточку подтверждения он ещё не видел.
   */
  private async expireDueBeforeProvider(limit: number): Promise<PollSummary> {
    const now = this.now();
    const ids = await this.repository.claimDueBeforeProvider({
      now,
      limit,
      statuses: CANCELLABLE_STATUSES,
      provider: this.providerKind,
      leaseUntil: new Date(now.getTime() + this.config.providerTimeoutMs * 2),
    });

    let transitioned = 0;
    let unchanged = 0;
    let errors = 0;
    for (const exchangeId of ids) {
      try {
        const exchange = await this.repository.findById(exchangeId);
        if (!exchange) {
          unchanged += 1;
          continue;
        }
        const reason = this.expiryReason(exchange, { claimed: true });
        if (reason === null) {
          unchanged += 1;
          continue;
        }
        const notification =
          reason === 'quote_expired'
            ? buildExchangeStatusNotification(exchange, 'EXPIRED')
            : undefined;
        await this.move(exchange, 'EXPIRED', reason, {
          nextCheckAt: null,
          ...(notification ? { notification } : {}),
        });
        transitioned += 1;
      } catch (error) {
        if (error instanceof ExchangeStatusConflictError) {
          unchanged += 1;
          continue;
        }
        errors += 1;
        this.logger.error({ exchangeId, err: error }, 'Unexpected error while expiring exchange');
      }
    }
    return { claimed: ids.length, transitioned, unchanged, deferred: 0, errors };
  }

  /**
   * Закрывает CREATING, у которого нет id провайдера и срок восстановления вышел.
   * createExchange повторно не вызывается: неизвестно, создал ли провайдер обмен
   * в прошлый раз, и второй вызов открыл бы ещё одну заявку.
   */
  private async failStuckCreating(limit: number): Promise<PollSummary> {
    const now = this.now();
    const ids = await this.repository.claimDueBeforeProvider({
      now,
      limit,
      statuses: ['CREATING'],
      provider: this.providerKind,
      leaseUntil: new Date(now.getTime() + this.config.providerTimeoutMs * 2),
    });

    let transitioned = 0;
    let unchanged = 0;
    let errors = 0;
    for (const exchangeId of ids) {
      try {
        const exchange = await this.repository.findById(exchangeId);
        if (exchange?.status !== 'CREATING') {
          unchanged += 1;
          continue;
        }
        const notification = buildExchangeStatusNotification(exchange, 'FAILED');
        await this.move(exchange, 'FAILED', 'creating_timeout', {
          nextCheckAt: null,
          ...(notification ? { notification } : {}),
        });
        transitioned += 1;
      } catch (error) {
        if (error instanceof ExchangeStatusConflictError) {
          unchanged += 1;
          continue;
        }
        errors += 1;
        this.logger.error(
          { exchangeId, err: error },
          'Unexpected error while closing stuck exchange',
        );
      }
    }
    return { claimed: ids.length, transitioned, unchanged, deferred: 0, errors };
  }

  /**
   * Окно депозита ChangeNOW вышло, а успешный ответ всё ещё ждёт оплату
   * и не знает хеш депозита. Более поздний статус и видимый депозит сюда не входят.
   */
  private depositWindowElapsed(
    exchange: ExchangeRecord,
    remote: ProviderExchangeStatus,
    now: Date,
  ): boolean {
    if (exchange.status !== 'WAITING_DEPOSIT' || remote.status !== 'WAITING_DEPOSIT') return false;
    if (remote.payinHash !== null) return false;
    const windowMs = this.depositWindowMs(exchange.rateType);
    return now.getTime() >= exchange.statusChangedAt.getTime() + windowMs;
  }

  private depositWindowMs(rateType: RateType): number {
    return rateType === 'FIXED'
      ? this.config.fixedDepositWindowMs
      : this.config.floatingDepositWindowMs;
  }

  // --- Внутренняя логика --------------------------------------------------------

  private exchangeDraftAmounts(input: CreateDraftInput): DraftAmounts {
    if (input.direction === 'receive') {
      if (input.toAmount === undefined) {
        throw new InvalidExchangeInputError('toAmount is required to receive a fixed amount');
      }
      return {
        expectedFromAmount: normalizeAmount(input.fromAmount),
        expectedToAmount: normalizeAmount(input.toAmount),
        rateType: 'FIXED',
      };
    }
    return {
      expectedFromAmount: normalizeAmount(input.fromAmount),
      expectedToAmount: null,
      rateType: input.rateType,
    };
  }

  private async openAtProvider(creating: ExchangeRecord): Promise<CreatedLeg> {
    const receive = isReceiveExchange(creating);
    const created = await this.provider.createExchange(
      {
        fromCurrency: creating.fromCurrency,
        fromNetwork: creating.fromNetwork,
        toCurrency: creating.toCurrency,
        toNetwork: creating.toNetwork,
        fromAmount: receive
          ? this.requireValue(creating.expectedToAmount, 'expectedToAmount')
          : creating.expectedFromAmount,
        rateType: receive ? 'FIXED' : creating.rateType,
        ...(receive ? { direction: 'receive' as const } : {}),
        payoutAddress: this.requireValue(creating.payoutAddress, 'payoutAddress'),
        payoutExtraId: creating.payoutExtraId,
        refundAddress: creating.refundAddress,
        refundExtraId: creating.refundExtraId,
        rateId: creating.providerRateId,
      },
      this.callOptions(),
    );
    return {
      providerExchangeId: created.providerExchangeId,
      payinAddress: created.payinAddress,
      payinExtraId: created.payinExtraId,
      providerStatus: created.providerStatus,
      expectedFromAmount: created.expectedFromAmount,
      expectedToAmount: created.expectedToAmount,
    };
  }

  private async fetchRemoteStatus(exchange: ExchangeRecord): Promise<ProviderExchangeStatus> {
    const providerExchangeId = this.requireValue(exchange.providerExchangeId, 'providerExchangeId');
    return this.provider.getExchangeStatus(providerExchangeId, this.callOptions());
  }

  private async loadOwned(userId: string, exchangeId: string): Promise<ExchangeRecord> {
    const exchange = await this.repository.findById(exchangeId);
    // Чужой обмен неотличим от несуществующего.
    if (exchange?.userId !== userId) {
      throw new ExchangeNotFoundError(exchangeId);
    }
    return exchange;
  }

  private requireStatus(exchange: ExchangeRecord, expected: ExchangeStatus): void {
    if (exchange.status !== expected) {
      throw new ExchangeStatusConflictError(exchange.id, expected, exchange.status);
    }
  }

  private requireQuoteDeadline(exchange: ExchangeRecord): Date {
    return this.requireValue(exchange.quoteExpiresAt, 'quoteExpiresAt');
  }

  private requireValue<T>(value: T | null, field: string): T {
    if (value === null) {
      throw new Error(`Invariant violated: ${field} is missing`);
    }
    return value;
  }

  private callOptions(): { signal: AbortSignal } {
    return { signal: AbortSignal.timeout(this.config.providerTimeoutMs) };
  }

  private async expireIfQuoteExpired(exchange: ExchangeRecord): Promise<void> {
    const deadline = this.requireQuoteDeadline(exchange);
    if (deadline.getTime() <= this.now().getTime()) {
      await this.move(exchange, 'EXPIRED', 'quote_expired', { nextCheckAt: null });
      throw new QuoteExpiredError(exchange.id);
    }
  }

  /**
   * Причина закрытия, если срок уже прошёл. null — срок ещё жив.
   * После захвата worker-ом nextCheckAt сдвинут вперёд, поэтому для черновика
   * факт захвата и есть доказательство срока. Котировка смотрит на quoteExpiresAt.
   */
  private expiryReason(
    exchange: ExchangeRecord,
    options: { readonly claimed: boolean },
  ): 'draft_expired' | 'quote_expired' | null {
    if (exchange.status === 'DRAFT') {
      if (options.claimed) return 'draft_expired';
      const deadline = exchange.nextCheckAt;
      return deadline !== null && deadline.getTime() <= this.now().getTime()
        ? 'draft_expired'
        : null;
    }
    if (exchange.status !== 'QUOTED' && exchange.status !== 'AWAITING_CONFIRMATION') return null;
    const deadline = exchange.quoteExpiresAt;
    return deadline !== null && deadline.getTime() <= this.now().getTime() ? 'quote_expired' : null;
  }

  private async move(
    exchange: ExchangeRecord,
    to: ExchangeStatus,
    reason: string,
    options: MoveOptions,
  ): Promise<ExchangeRecord> {
    assertTransition(exchange.status, to);
    const updated = await this.repository.transition({
      exchangeId: exchange.id,
      from: exchange.status,
      to,
      reason,
      at: this.now(),
      nextCheckAt: options.nextCheckAt,
      ...(options.patch ? { patch: options.patch } : {}),
      ...(options.notification ? { notification: options.notification } : {}),
    });
    this.logger.info(
      { exchangeId: exchange.id, from: exchange.status, to, reason },
      'Exchange status changed',
    );
    return updated;
  }

  /**
   * Окончательный отказ провайдера не лечится повтором. Обмен сразу уходит
   * из очереди опроса, иначе одна и та же ошибка будет всплывать без конца.
   */
  private async failProviderCheck(
    exchange: ExchangeRecord,
    code: ExchangeProviderError['code'],
  ): Promise<SyncResult> {
    const reason = `provider_${code.toLowerCase()}`;
    this.logger.error(
      { exchangeId: exchange.id, status: exchange.status, reason },
      'Provider rejected the status check, exchange stopped',
    );
    const notification = buildExchangeStatusNotification(exchange, 'FAILED');
    const updated = await this.move(exchange, 'FAILED', reason, {
      nextCheckAt: null,
      ...(notification ? { notification } : {}),
    });
    return { outcome: 'transitioned', exchange: updated };
  }

  private async defer(exchange: ExchangeRecord, reason: string): Promise<SyncResult> {
    const now = this.now();
    const failures = exchange.checkFailureCount + 1;
    const delay = computeBackoffDelayMs(
      failures,
      this.config.failureBackoffBaseMs,
      this.config.failureBackoffMaxMs,
    );
    const updated = await this.repository.recordCheckFailure({
      exchangeId: exchange.id,
      expectedStatus: exchange.status,
      at: now,
      nextCheckAt: new Date(now.getTime() + delay),
    });

    const logContext = { exchangeId: exchange.id, status: exchange.status, reason, failures };
    if (failures >= this.config.failureAlertThreshold) {
      this.logger.error(logContext, 'Exchange check keeps failing, manual review required');
    } else {
      this.logger.warn(logContext, 'Exchange check deferred');
    }
    return { outcome: 'deferred', reason, exchange: updated };
  }
}
