import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MOCK_CURRENCIES,
  DEFAULT_MOCK_RATES,
  MockExchangeProvider,
} from '../../../src/integrations/mock/mock-exchange-provider.js';
import type { ProviderCurrency } from '../../../src/domain/exchanges/exchange-provider.js';
import { callbackData } from '../../../src/telegram/bot/callback-data.js';
import { EXCHANGE_PAGE_SIZE } from '../../../src/telegram/bot/keyboards.js';
import { BotHarness } from './harness.js';

const USER = 1001;
const OTHER_USER = 2002;
const ADDRESS = 'mock-payout-address-1';

let bot: BotHarness;

const SUPPORT = { url: 'https://t.me/support_desk', label: '@support_desk' };

beforeEach(async () => {
  bot = await BotHarness.create({ supportTelegram: SUPPORT });
});

/** Проходит диалог до карточки подтверждения (USDT trx → BTC, фиксированный курс, 100). */
async function reachConfirmation(userId = USER): Promise<string> {
  await bot.pressButton(userId, 'm:new');
  await bot.pressButton(userId, 'f:usdt:trx');
  await bot.pressButton(userId, 'u:a');
  await bot.pressButton(userId, 't:btc:btc');
  await bot.sendText(userId, '100');
  await bot.sendText(userId, ADDRESS);
  const confirm = bot.lastButtons().find((data) => data.startsWith('c:'));
  if (!confirm) throw new Error('Confirm button is missing');
  return confirm;
}

describe('бот: меню', () => {
  it('/start показывает меню с тестовым баннером и регистрирует пользователя', async () => {
    await bot.sendText(USER, '/start');

    expect(bot.lastText()).toContain('Test mode');
    expect(bot.lastButtons()).toEqual(
      expect.arrayContaining(['m:new', 'm:list', 'm:help', 'm:sup', 'm:agr']),
    );
    expect(bot.userRepository.users.has(String(USER))).toBe(true);
  });

  it('игнорирует сообщения из групповых чатов', async () => {
    await bot.sendText(USER, '/start', 'group');

    expect(bot.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
    expect(bot.userRepository.users.size).toBe(0);
  });

  it('на неожиданный текст отвечает подсказкой с меню', async () => {
    await bot.sendText(USER, 'привет');

    expect(bot.lastText()).toContain('did not understand');
    expect(bot.lastButtons()).toContain('m:new');
  });

  it('неизвестная кнопка возвращает в меню', async () => {
    await bot.pressButton(USER, 'garbage');

    expect(bot.lastButtons()).toContain('m:new');
  });

  it('пустой список обменов', async () => {
    await bot.pressButton(USER, 'm:list');

    expect(bot.lastText()).toContain('no exchanges yet');
  });

  it('справка описывает монету, сеть, меню «/» и автоматический курс', async () => {
    await bot.pressButton(USER, 'm:help');

    const text = bot.lastText();
    expect(text).toContain('coin and network');
    expect(text).toContain('/usdt_trc20');
    expect(text).toContain('the rate is fixed');
    expect(text).toContain('Send is the amount you give');
    expect(text).toContain('Receive is the amount that should arrive');
    expect(text).not.toContain('которую получит адресат');
    expect(text).not.toContain('Выберите тип курса');
    expect(text).toContain('/start, /menu, /exchanges, /help');
  });

  it('поддержка показывает Telegram из настроек и не показывает почту', async () => {
    await bot.pressButton(USER, 'm:sup');

    const text = bot.lastText();
    expect(text).toContain('Support');
    expect(text).toContain('write in Telegram');
    expect(text).toContain(SUPPORT.url);
    expect(text).toContain(SUPPORT.label);
    expect(text).not.toContain('Почта');
    expect(text).not.toContain('mailto:');
    expect(text).not.toContain('support@example.com');
    expect(bot.lastButtons()).toEqual(['m:menu']);
  });

  it('соглашения открывают три коротких раздела', async () => {
    await bot.pressButton(USER, 'm:agr');

    expect(bot.lastText()).toContain('Agreements');
    expect(bot.lastButtons()).toEqual(['m:use', 'm:rsk', 'm:dat', 'm:menu']);

    await bot.pressButton(USER, 'm:use');
    expect(bot.lastText()).toContain('Exchange terms');
    expect(bot.lastText()).toContain('seed phrases');
    expect(bot.lastText()).toContain(
      'The same coin on the same network and the same coin on another network both go through a normal exchange.',
    );
    expect(bot.lastText()).toContain('Send is the amount you need to transfer.');
    expect(bot.lastText()).not.toContain('без конвертации');
    expect(bot.lastButtons()).toEqual(['m:agr', 'm:menu']);

    await bot.pressButton(USER, 'm:rsk');
    expect(bot.lastText()).toContain('Risks');
    expect(bot.lastText()).toContain('Support');

    await bot.pressButton(USER, 'm:dat');
    expect(bot.lastText()).toContain('Data we store');
    expect(bot.lastText()).toContain('seed phrases');
    expect(bot.lastText()).toContain('send a support message yourself in Telegram');
    expect(bot.lastText()).not.toContain('почту');
  });
});

describe('бот: создание обмена', () => {
  it('ведёт от выбора валют до карточки подтверждения', async () => {
    const confirm = await reachConfirmation();

    const text = bot.lastText();
    expect(text).toContain('Waiting for your confirmation');
    expect(text).toContain('100 USDT (trx)');
    expect(text).toContain('0.0016 BTC');
    expect(text).toContain('Rate: fixed');
    expect(text).toContain(ADDRESS);
    expect(confirm).toMatch(/^c:[0-9a-f-]{36}$/);
    expect(bot.exchangeRepository.rows.size).toBe(1);
  });

  it('подтверждение создаёт обмен и показывает инструкцию по оплате', async () => {
    const confirm = await reachConfirmation();

    await bot.pressButton(USER, confirm);

    const text = bot.lastText();
    expect(text).toContain('Receipt');
    expect(text).toContain('Pending');
    expect(text).toContain(ADDRESS);
    expect(text).toContain(`ID: <code>${confirm.slice(2)}</code>`);
    expect(text).toContain('mock-payin-address-');
    expect(text).toContain('Test mode');
    const exchange = [...bot.exchangeRepository.rows.values()][0];
    expect(exchange?.status).toBe('WAITING_DEPOSIT');
  });

  it('повторное нажатие «Подтвердить» не создаёт второй обмен у провайдера', async () => {
    const confirm = await reachConfirmation();
    await bot.pressButton(USER, confirm);

    await bot.pressButton(USER, confirm);

    expect(bot.lastText()).toContain('already processed');
    expect([...bot.exchangeRepository.rows.values()][0]?.status).toBe('WAITING_DEPOSIT');
  });

  it('отмена закрывает обмен до создания у провайдера', async () => {
    const confirm = await reachConfirmation();
    const exchangeId = confirm.slice(2);

    await bot.pressButton(USER, `x:${exchangeId}`);

    expect(bot.lastText()).toContain('Exchange cancelled');
    expect(bot.exchangeRepository.rows.get(exchangeId)?.status).toBe('EXPIRED');
    // Подтвердить отменённый обмен нельзя.
    await bot.pressButton(USER, confirm);
    expect(bot.exchangeRepository.rows.get(exchangeId)?.status).toBe('EXPIRED');
  });

  it('без поддержки фиксированного курса сразу берёт плавающий и не принимает старую кнопку', async () => {
    await bot.pressButton(USER, 'm:new');
    await bot.pressButton(USER, 'f:usdt:trx');
    await bot.pressButton(USER, 'u:a');
    await bot.pressButton(USER, 't:xrp:xrp');
    expect(bot.lastText()).toContain('Enter the amount');
    expect(bot.lastButtons()).not.toContain('r:F');
    expect(bot.lastButtons()).not.toContain('r:X');

    await bot.pressButton(USER, 'r:X');
    expect(bot.lastText()).toContain('out of date');
  });

  it('для валюты с необязательным memo ставит «Пропустить» рядом с отменой', async () => {
    await bot.pressButton(USER, 'm:new');
    await bot.pressButton(USER, 'f:usdt:trx');
    await bot.sendText(USER, 'xlm');
    await bot.pressButton(USER, 't:xlm:xlm');
    await bot.sendText(USER, '10');
    await bot.sendText(USER, ADDRESS);

    expect(bot.lastText()).toContain('press Skip');
    const markup = bot.last().payload.reply_markup as {
      inline_keyboard: { callback_data?: string }[][];
    };
    expect(markup.inline_keyboard.map((row) => row.map((button) => button.callback_data))).toEqual([
      ['s:skip', 'm:menu'],
    ]);

    await bot.pressButton(USER, 's:skip');

    const exchange = [...bot.exchangeRepository.rows.values()][0];
    expect(exchange?.payoutExtraId).toBeNull();
    expect(exchange?.toCurrency).toBe('xlm');
  });

  it('для валюты с обязательным memo запрашивает его', async () => {
    await bot.pressButton(USER, 'm:new');
    await bot.pressButton(USER, 'f:usdt:trx');
    await bot.pressButton(USER, 'u:a');
    await bot.pressButton(USER, 't:xrp:xrp');
    await bot.sendText(USER, '10');
    await bot.sendText(USER, ADDRESS);
    expect(bot.lastText()).toContain('needs a Memo/Tag');
    expect(bot.lastButtons()).not.toContain('s:skip');

    await bot.sendText(USER, '12345');

    const exchange = [...bot.exchangeRepository.rows.values()][0];
    expect(exchange?.payoutExtraId).toBe('12345');
    expect(exchange?.rateType).toBe('FLOATING');
    expect(bot.lastText()).toContain('Rate: floating');
    expect(bot.lastText()).toContain('Memo/Tag: <code>12345</code>');
  });

  it('просит ввести сумму заново при мусоре и выходе за лимиты', async () => {
    await bot.pressButton(USER, 'm:new');
    await bot.pressButton(USER, 'f:usdt:trx');
    await bot.pressButton(USER, 'u:a');
    await bot.pressButton(USER, 't:btc:btc');
    expect(bot.lastText()).toContain('Minimum: <b>0.0001</b>');
    expect(bot.lastText()).not.toContain('100</code>');

    await bot.sendText(USER, 'много');
    expect(bot.lastText()).toContain('This is not an amount');

    await bot.sendText(USER, '0.000001');
    expect(bot.lastText()).toContain('below the minimum');

    await bot.sendText(USER, '5000000');
    expect(bot.lastText()).toContain('above the maximum');
    expect(bot.exchangeRepository.rows.size).toBe(0);
  });

  it('отклоняет некорректный адрес и не создаёт обмен', async () => {
    await bot.pressButton(USER, 'm:new');
    await bot.pressButton(USER, 'f:usdt:trx');
    await bot.pressButton(USER, 'u:a');
    await bot.pressButton(USER, 't:btc:btc');
    await bot.sendText(USER, '100');

    await bot.sendText(USER, '<script>alert(1)</script>');

    expect(bot.lastText()).toContain('looks invalid');
    expect(bot.exchangeRepository.rows.size).toBe(0);
  });

  it('живой режим не принимает мусор вместо адреса SOL и пропускает похожую форму', async () => {
    const sol: ProviderCurrency = {
      ticker: 'sol',
      network: 'sol',
      name: 'Solana',
      extraId: 'none',
      supportsFixedRate: true,
      featured: false,
    };
    const live = await BotHarness.create({
      demo: false,
      provider: new MockExchangeProvider({
        currencies: [...DEFAULT_MOCK_CURRENCIES, sol],
        rates: { ...DEFAULT_MOCK_RATES, 'usdt:trx>sol:sol': '0.006' },
      }),
    });

    await live.pressButton(USER, 'm:new');
    await live.pressButton(USER, 'f:usdt:trx');
    await live.pressButton(USER, 't:sol:sol');
    await live.sendText(USER, '20');
    await live.sendText(USER, 'jhghghhghgfgdgdgdg');

    expect(live.lastText()).toContain('does not look like a');
    expect(live.lastText()).toContain('SOL');
    expect(live.exchangeRepository.rows.size).toBe(0);

    await live.sendText(USER, 'So11111111111111111111111111111111111111112');
    expect(live.lastText()).toContain('Where the funds will arrive');
    expect(live.lastText()).toContain('Do not send anything here yet.');
    expect(live.lastText()).toContain('So11111111111111111111111111111111111111112');
    expect(live.exchangeRepository.rows.size).toBe(1);
  });

  it('неподдерживаемая пара сообщается на шаге суммы, черновик не создаётся', async () => {
    await bot.pressButton(USER, 'm:new');
    await bot.pressButton(USER, 'u:a');
    await bot.pressButton(USER, 'f:btc:btc');
    await bot.pressButton(USER, 'u:a');
    await bot.pressButton(USER, 't:xrp:xrp');

    expect(bot.lastText()).toContain('unavailable');
    expect(bot.exchangeRepository.rows.size).toBe(0);
  });

  it('кнопка «Отмена» сбрасывает диалог', async () => {
    await bot.pressButton(USER, 'm:new');
    await bot.pressButton(USER, 'f:usdt:trx');

    await bot.pressButton(USER, 'm:menu');
    await bot.pressButton(USER, 't:btc:btc');

    expect(bot.lastText()).toContain('out of date');
  });

  it('на подтверждении просроченной котировки просит начать новый обмен и не создаёт его у провайдера', async () => {
    const create = vi.spyOn(bot.provider, 'createExchange');
    const confirm = await reachConfirmation();
    const exchangeId = confirm.slice(2);
    const exchange = bot.exchangeRepository.rows.get(exchangeId);
    if (!exchange) throw new Error('Exchange is missing');
    bot.exchangeRepository.rows.set(exchangeId, {
      ...exchange,
      quoteExpiresAt: new Date(0),
    });

    await bot.pressButton(USER, confirm);

    expect(bot.lastText()).toContain('The quote has expired. Start a new exchange.');
    expect(bot.exchangeRepository.rows.get(exchangeId)?.status).toBe('EXPIRED');
    expect(bot.exchangeRepository.rows.get(exchangeId)?.providerExchangeId).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });
});

describe('бот: мои обмены', () => {
  async function reachAddress(): Promise<void> {
    await bot.pressButton(USER, 'm:new');
    await bot.pressButton(USER, 'f:usdt:trx');
    await bot.pressButton(USER, 'u:a');
    await bot.pressButton(USER, 't:btc:btc');
    await bot.sendText(USER, '100');
  }

  it('показывает список и карточку, чужой обмен недоступен', async () => {
    const confirm = await reachConfirmation();
    const exchangeId = confirm.slice(2);

    await bot.pressButton(USER, 'm:list');
    expect(bot.lastButtons()).toContain(`o:${exchangeId}`);
    expect(bot.lastButtons()).not.toContain(callbackData.listPage(1));
    expect(bot.lastText()).not.toContain('Page ');

    await bot.pressButton(USER, `o:${exchangeId}`);
    expect(bot.lastText()).toContain('USDT → BTC');

    await bot.pressButton(OTHER_USER, `o:${exchangeId}`);
    expect(bot.lastText()).toContain('Exchange not found');
    await bot.pressButton(OTHER_USER, `c:${exchangeId}`);
    expect([...bot.exchangeRepository.rows.values()][0]?.status).toBe('AWAITING_CONFIRMATION');
  });

  it('на шаге адреса открывает список и предупреждает, что обмен ещё не создан', async () => {
    const confirm = await reachConfirmation();
    const exchangeId = confirm.slice(2);
    await reachAddress();

    await bot.pressButton(USER, 'm:list');

    expect(bot.lastText()).toContain('Waiting for the address. The exchange is not created yet.');
    expect(bot.lastText()).toContain('Your exchanges');
    expect(bot.lastButtons()).toEqual(expect.arrayContaining([`o:${exchangeId}`, 'm:go', 'm:xa']));
    expect(bot.exchangeRepository.rows.size).toBe(1);
  });

  it('«Продолжить» возвращает к вводу адреса и не создаёт обмен', async () => {
    await reachAddress();
    await bot.pressButton(USER, 'm:list');

    await bot.pressButton(USER, 'm:go');

    expect(bot.lastText()).toContain('wallet address that should receive');
    expect(bot.exchangeRepository.rows.size).toBe(0);

    await bot.sendText(USER, ADDRESS);
    expect(bot.exchangeRepository.rows.size).toBe(1);
  });

  it('«Отмена» снимает ожидание адреса, список остаётся', async () => {
    await reachAddress();
    await bot.pressButton(USER, 'm:list');

    await bot.pressButton(USER, 'm:xa');

    expect(bot.lastText()).toContain('no exchanges yet');
    expect(bot.lastText()).not.toContain('Waiting for the address');
    await bot.sendText(USER, ADDRESS);
    expect(bot.lastText()).toContain('did not understand');
    expect(bot.exchangeRepository.rows.size).toBe(0);
  });

  it('листает обмены дальше первой страницы и возвращает к новым', async () => {
    await bot.sendText(USER, '/start');
    const userId = bot.userRepository.users.get(String(USER))?.id;
    if (userId === undefined) throw new Error('user missing');
    const ids: string[] = [];
    for (let index = 0; index < EXCHANGE_PAGE_SIZE + 1; index += 1) {
      const created = await bot.exchangeRepository.createDraft({
        userId,
        provider: 'MOCK',
        idempotencyKey: `list-page-${String(index)}`,
        fromCurrency: 'usdt',
        fromNetwork: 'trx',
        toCurrency: 'btc',
        toNetwork: 'btc',
        expectedFromAmount: String(index + 1),
        payoutAddress: 'mock-payout-address-1',
        payoutExtraId: null,
        refundAddress: null,
        refundExtraId: null,
        rateType: 'FIXED',
        nextCheckAt: new Date('2026-12-01T00:00:00.000Z'),
      });
      const row = bot.exchangeRepository.rows.get(created.exchange.id);
      if (row === undefined) throw new Error('draft missing');
      bot.exchangeRepository.rows.set(row.id, {
        ...row,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      });
      ids.push(created.exchange.id);
    }
    const stranger = await bot.exchangeRepository.createDraft({
      userId: 'stranger',
      provider: 'MOCK',
      idempotencyKey: 'list-page-stranger',
      fromCurrency: 'usdt',
      fromNetwork: 'trx',
      toCurrency: 'btc',
      toNetwork: 'btc',
      expectedFromAmount: '9',
      payoutAddress: 'mock-payout-address-1',
      payoutExtraId: null,
      refundAddress: null,
      refundExtraId: null,
      rateType: 'FIXED',
      nextCheckAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    const oldest = ids[0];
    const newest = ids.at(-1);
    if (oldest === undefined || newest === undefined) throw new Error('seed failed');

    await bot.pressButton(USER, 'm:list');

    expect(bot.lastText()).toContain('Page 1 of 2.');
    expect(bot.lastButtons()).toContain(`o:${newest}`);
    expect(bot.lastButtons()).not.toContain(`o:${oldest}`);
    expect(bot.lastButtons()).not.toContain(`o:${stranger.exchange.id}`);
    expect(bot.lastButtons()).toContain(callbackData.listPage(1));
    expect(bot.lastButtons()).not.toContain(callbackData.listPage(0));

    await bot.pressButton(USER, callbackData.listPage(1));

    expect(bot.lastText()).toContain('Page 2 of 2.');
    expect(bot.lastButtons()).toContain(`o:${oldest}`);
    expect(bot.lastButtons()).not.toContain(`o:${newest}`);
    expect(bot.lastButtons()).toContain(callbackData.listPage(0));
    expect(bot.lastButtons()).not.toContain(callbackData.listPage(1));

    await bot.pressButton(USER, callbackData.listPage(9));

    expect(bot.lastText()).toContain('Page 2 of 2.');
    expect(bot.lastButtons()).toContain(`o:${oldest}`);

    await bot.pressButton(USER, `o:${oldest}`);
    expect(bot.lastText()).toContain('USDT → BTC');

    await bot.pressButton(USER, 'm:list');
    expect(bot.lastButtons()).toContain(`o:${newest}`);
    expect(bot.lastText()).toContain('Page 1 of 2.');
  });
});

describe('бот: поиск валюты', () => {
  it('на шаге выбора ищет по тикеру и не сбрасывает диалог при пустом результате', async () => {
    await bot.pressButton(USER, 'm:new');
    await bot.sendText(USER, 'zzz');

    expect(bot.lastText()).toContain('Nothing found');
    expect(bot.lastButtons()).toContain('m:menu');
    expect(bot.lastButtons()).not.toContain('f:btc:btc');

    await bot.sendText(USER, 'btc');

    expect(bot.lastText()).toContain('Matches for');
    expect(bot.lastButtons()).toContain('f:btc');
    expect(bot.lastButtons()).not.toContain('f:btc:btc');
    expect(bot.lastButtons()).not.toContain('f:eth');
  });

  it('базовая пара выбирает сеть сразу, а USDT из всех валют открывает сети', async () => {
    await bot.pressButton(USER, 'm:new');
    expect(bot.lastButtons()).toContain('f:usdt:trx');
    expect(bot.lastButtons()).toContain('f:btc:btc');
    expect(bot.lastButtons()).not.toContain('f:usdt');
    expect(bot.lastText()).not.toContain('Choose the network');

    await bot.pressButton(USER, 'u:h');
    expect(bot.lastText()).toContain('Popular coins');
    expect(bot.lastButtons()).toContain('f:usdt');
    expect(bot.lastButtons()).toContain('f:btc');
    expect(bot.lastButtons()).not.toContain('f:usdt:trx');

    await bot.pressButton(USER, 'f:btc');
    expect(bot.lastText()).toContain('Which coin do you want to receive');
    expect(bot.lastText()).not.toContain('Choose the network');
  });

  it('TRX не спрашивает сеть, а USDT из всех валют открывает её', async () => {
    const extra: ProviderCurrency[] = [
      {
        ticker: 'trx',
        network: 'trx',
        name: 'TRON',
        extraId: 'none',
        supportsFixedRate: true,
        featured: false,
      },
      {
        ticker: 'sol',
        network: 'sol',
        name: 'Solana',
        extraId: 'none',
        supportsFixedRate: true,
        featured: false,
      },
      {
        ticker: 'usdt',
        network: 'bsc',
        name: 'Tether (BEP20)',
        extraId: 'none',
        supportsFixedRate: true,
        featured: false,
      },
    ];
    const catalog = await BotHarness.create({
      provider: new MockExchangeProvider({ currencies: [...DEFAULT_MOCK_CURRENCIES, ...extra] }),
    });

    await catalog.pressButton(USER, 'm:new');
    expect(catalog.lastButtons()).toEqual(
      expect.arrayContaining(['f:usdt:trx', 'f:usdt:bsc', 'f:btc:btc', 'f:trx:trx', 'f:sol:sol']),
    );

    await catalog.pressButton(USER, 'f:trx:trx');
    expect(catalog.lastText()).toContain('Which coin do you want to receive');
    expect(catalog.lastText()).not.toContain('Choose the network');

    await catalog.pressButton(USER, 'm:new');
    await catalog.pressButton(USER, 'u:h');
    expect(catalog.lastButtons()).toContain('f:trx');
    expect(catalog.lastButtons()).toContain('f:usdt');
    expect(catalog.lastButtons()).not.toContain('f:trx:trx');

    await catalog.pressButton(USER, 'f:trx');
    expect(catalog.lastText()).not.toContain('Choose the network');

    await catalog.pressButton(USER, 'm:new');
    await catalog.pressButton(USER, 'u:h');
    await catalog.pressButton(USER, 'f:usdt');
    expect(catalog.lastText()).toContain('Choose the network');
    expect(catalog.lastButtons()).toEqual(
      expect.arrayContaining(['f:usdt:trx', 'f:usdt:bsc', 'u:b']),
    );
  });

  it('команда /btc выбирает монету так же, как кнопка', async () => {
    await bot.pressButton(USER, 'm:new');
    expect(bot.lastText()).toContain('<b>Send</b>');
    expect(bot.lastText()).toContain('<b>💸 What are you sending?</b>');
    expect(bot.lastText()).toContain('You will send this coin to the exchange.');

    const menu = bot.calls.find((call) => call.method === 'setMyCommands');
    const commands = menu?.payload.commands as { command: string }[] | undefined;
    expect(commands?.map((command) => command.command)).toContain('btc');
    expect(commands?.map((command) => command.command)).toContain('xlm');

    await bot.sendText(USER, '/btc');

    const text = bot.lastText();
    const notice = bot
      .messages()
      .map((call) => String(call.payload.text))
      .find((line) => line.includes('You chose'));
    expect(notice).toContain('✅ You chose <b>BTC</b>.');
    expect(notice).toContain('the next coin');
    expect(text).toContain('<blockquote>You send\n<b>BTC</b></blockquote>');
    expect(text).toContain('<b>🪙 Which coin do you want to receive?</b>');
    expect(text).toContain('The exchange will arrive in this coin.');
    expect(text).toContain('Basic pairs are the buttons below.');
    expect(text).toContain('Press “/” and type a ticker — suggestions will appear.');
    expect(text).toContain('Other coins are under All coins.');
    expect(bot.lastButtons()).toContain('t:usdt:trx');
    expect(bot.lastButtons()).not.toContain('t:eth');
  });

  it('сбрасывает меню «/» на отмене, /start и после выбора пары', async () => {
    const resets = (): number =>
      bot.calls.filter((call) => call.method === 'deleteMyCommands').length;

    await bot.pressButton(USER, 'm:new');
    expect(bot.calls.some((call) => call.method === 'setMyCommands')).toBe(true);
    expect(resets()).toBe(0);

    await bot.sendText(USER, '/btc');
    expect(bot.lastText()).toContain('Which coin do you want to receive');
    expect(resets()).toBe(0);

    await bot.pressButton(USER, 'm:menu');
    expect(resets()).toBe(1);
    expect(bot.calls.find((call) => call.method === 'deleteMyCommands')?.payload).toEqual({
      scope: { type: 'chat', chat_id: USER },
    });

    await bot.pressButton(USER, 'm:new');
    await bot.sendText(USER, '/start');
    expect(resets()).toBe(2);
    expect(bot.lastButtons()).toContain('m:new');

    await bot.pressButton(USER, 'm:new');
    const beforePair = resets();
    await bot.pressButton(USER, 'f:usdt:trx');
    expect(resets()).toBe(beforePair);
    await bot.pressButton(USER, 'u:a');
    await bot.pressButton(USER, 't:btc:btc');
    expect(resets()).toBe(beforePair + 1);
    expect(bot.lastText()).toContain('Enter the amount');

    await bot.sendText(USER, '/btc');
    expect(bot.lastText()).toContain('did not understand');
    expect(bot.lastText()).not.toContain('Which coin do you want to receive');
  });
});

describe('бот: тестовый режим', () => {
  it('кнопка «следующий статус» двигает обмен через ExchangeService', async () => {
    const confirm = await reachConfirmation();
    await bot.pressButton(USER, confirm);
    const exchangeId = confirm.slice(2);
    expect(bot.lastButtons()).toContain(`d:${exchangeId}`);

    await bot.pressButton(USER, `d:${exchangeId}`);

    expect(bot.exchangeRepository.rows.get(exchangeId)?.status).toBe('CONFIRMING');
    expect(bot.lastText()).toContain('Pending');
    expect(bot.lastText()).not.toContain('Successful');
  });

  it('проходит весь путь до завершения', async () => {
    const confirm = await reachConfirmation();
    await bot.pressButton(USER, confirm);
    const exchangeId = confirm.slice(2);

    for (let i = 0; i < 4; i += 1) {
      await bot.pressButton(USER, `d:${exchangeId}`);
    }

    expect(bot.exchangeRepository.rows.get(exchangeId)?.status).toBe('FINISHED');
    expect(bot.lastText()).toContain('Received');
    expect(bot.lastText()).toContain('Successful');
    expect(bot.lastText()).not.toContain('Pending');
    expect(bot.lastButtons()).not.toContain(`d:${exchangeId}`);
  });
});
