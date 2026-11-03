/**
 * Порт хранилища обменов. Реализация (Prisma) лежит в src/database/repositories.
 *
 * Гарантии, которые обязана давать реализация:
 *  - каждое изменение статуса атомарно с записью в ExchangeStatusHistory;
 *  - переход выполняется как compare-and-set по ожидаемому статусу
 *    (при расхождении — ExchangeStatusConflictError);
 *  - транзакция никогда не охватывает вызов внешнего провайдера.
 */
import type { ExchangeRecord, ExchangeProviderKind } from '../../domain/exchanges/exchange.js';
import type { RateType } from '../../domain/exchanges/exchange-provider.js';
import type { ExchangeStatus } from '../../domain/exchanges/status-transitions.js';
import type { NotificationDraft } from '../notifications/notification-repository.js';

export interface NewDraft {
  readonly userId: string;
  readonly provider: ExchangeProviderKind;
  readonly idempotencyKey: string;
  readonly fromCurrency: string;
  readonly fromNetwork: string;
  readonly toCurrency: string;
  readonly toNetwork: string;
  readonly expectedFromAmount: string;
  /**
   * Сумма получения, если она известна уже в черновике.
   * Для обычного обмена null: её записывает котировка.
   * Для перевода одной монеты это сумма, которую задал пользователь.
   */
  readonly expectedToAmount?: string | null;
  readonly payoutAddress: string;
  readonly payoutExtraId: string | null;
  readonly refundAddress: string | null;
  readonly refundExtraId: string | null;
  readonly rateType: RateType;
  /** Дедлайн черновика: после него обмен подлежит истечению. */
  readonly nextCheckAt: Date;
}

/** Поля, которые могут измениться вместе с переходом статуса. */
export interface ExchangePatch {
  readonly expectedFromAmount?: string;
  readonly expectedToAmount?: string;
  readonly actualFromAmount?: string;
  readonly actualToAmount?: string;
  readonly providerExchangeId?: string;
  readonly providerRateId?: string | null;
  readonly quoteExpiresAt?: Date;
  readonly payinAddress?: string;
  readonly payinExtraId?: string | null;
  readonly providerStatus?: string;
  readonly lastCheckedAt?: Date;
  /** Пишется, только когда провайдер прислал хэш. Отсутствие поля уже записанный хэш не стирает. */
  readonly payinHash?: string;
  readonly payoutHash?: string;
  readonly refundHash?: string;
}

export interface TransitionParams {
  readonly exchangeId: string;
  readonly from: ExchangeStatus;
  readonly to: ExchangeStatus;
  /** Машинный код причины для истории, например quote_obtained. */
  readonly reason: string;
  readonly at: Date;
  /** NULL допустим только для терминальных статусов (инвариант в БД). */
  readonly nextCheckAt: Date | null;
  readonly patch?: ExchangePatch;
  /**
   * Уведомление для пользователя. Записывается в outbox в той же транзакции,
   * что и переход, с dedupeKey по записи истории: переход без уведомления
   * и уведомление без перехода невозможны.
   */
  readonly notification?: NotificationDraft;
}

export interface CheckFailureParams {
  readonly exchangeId: string;
  readonly expectedStatus: ExchangeStatus;
  readonly at: Date;
  readonly nextCheckAt: Date;
}

export interface CheckSuccessParams {
  readonly exchangeId: string;
  readonly expectedStatus: ExchangeStatus;
  readonly at: Date;
  readonly nextCheckAt: Date;
  readonly providerStatus: string;
  readonly payinHash?: string;
  readonly payoutHash?: string;
  readonly refundHash?: string;
}

export interface ClaimDueParams {
  /** Обмены с nextCheckAt <= now считаются созревшими. */
  readonly now: Date;
  readonly limit: number;
  /** Статусы, которые нужно опрашивать у провайдера. Обмен без providerExchangeId не берётся. */
  readonly statuses: readonly ExchangeStatus[];
  /**
   * Провайдер текущего процесса. Обмены другого провайдера не захватываются:
   * их идентификаторы этому адаптеру не принадлежат.
   */
  readonly provider: ExchangeProviderKind;
  /** Новый nextCheckAt захваченных обменов (lease): до этого момента их не возьмёт другой worker. */
  readonly leaseUntil: Date;
}

export interface ExchangeRepository {
  /**
   * Создаёт черновик вместе с первой записью истории. Повторный вызов с тем же
   * idempotencyKey возвращает существующий обмен (created = false).
   */
  createDraft(draft: NewDraft): Promise<{ exchange: ExchangeRecord; created: boolean }>;

  findById(exchangeId: string): Promise<ExchangeRecord | null>;

  /**
   * Обмены пользователя, новые первыми.
   * offset пропускает более новые: так список листается дальше первой страницы.
   */
  listByUser(userId: string, limit: number, offset?: number): Promise<ExchangeRecord[]>;

  /** Сколько обменов есть у пользователя. Чужие строки не считаются. */
  countByUser(userId: string): Promise<number>;

  /** Compare-and-set переход статуса с записью истории. */
  transition(params: TransitionParams): Promise<ExchangeRecord>;

  /** Неудачная проверка у провайдера: счётчик +1, новый nextCheckAt, статус не меняется. */
  recordCheckFailure(params: CheckFailureParams): Promise<ExchangeRecord>;

  /** Успешная проверка без смены внутреннего статуса: счётчик сбрасывается. */
  recordCheckSuccess(params: CheckSuccessParams): Promise<ExchangeRecord>;

  /**
   * Атомарно захватывает созревшие обмены и сдвигает их nextCheckAt на leaseUntil.
   * Параллельные вызовы не получают один и тот же обмен. Если worker упал, lease
   * истекает, и обмен будет проверен снова. Возвращает идентификаторы обменов.
   */
  claimDueForProviderCheck(params: ClaimDueParams): Promise<string[]>;

  /**
   * То же для обменов, которых у провайдера ещё нет: DRAFT, QUOTED и
   * AWAITING_CONFIRMATION. Строка с providerExchangeId не берётся.
   * Срок уже лежит в nextCheckAt, отдельный статус для простоя не нужен.
   */
  claimDueBeforeProvider(params: ClaimDueParams): Promise<string[]>;
}
