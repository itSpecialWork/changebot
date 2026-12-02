import { describe, expect, it } from 'vitest';
import { BotHarness } from './harness.js';

const USER = 501;

describe('язык чата', () => {
  it('по умолчанию английский, даже если Telegram прислал украинский', async () => {
    const bot = await BotHarness.create();
    await bot.sendText(USER, '/start', 'private', 'uk');

    expect(bot.lastText()).toContain('Crypto exchange');
    expect(bot.lastText()).not.toContain('Обмін');
    expect(bot.lastButtons()).not.toContain('m:set');
  });

  it('переключает язык из справки и сохраняет его на следующем сообщении', async () => {
    const bot = await BotHarness.create();
    await bot.sendText(USER, '/start', 'private', 'en');
    await bot.pressButton(USER, 'm:help');

    expect(bot.lastButtons()).toContain('m:set');
    await bot.pressButton(USER, 'm:set');
    expect(bot.lastButtons()).toContain('g:uk');
    expect(bot.lastButtons()).toContain('g:ro');
    expect(bot.lastButtons()).toContain('g:pl');
    expect(bot.lastButtons()).toContain('g:cs');
    expect(bot.lastButtons()).toContain('g:de');

    await bot.pressButton(USER, 'g:uk');
    expect(bot.lastText()).toContain('Налаштування');

    await bot.sendText(USER, '/menu', 'private', 'ru');
    expect(bot.lastText()).toContain('Обмін криптовалюти');
    expect(bot.lastText()).not.toContain('Crypto exchange');
  });
});
