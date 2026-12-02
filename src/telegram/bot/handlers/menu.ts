import { storedUiLocale, type Locale } from '../../../domain/users/ui-locale.js';
import { botCopy } from '../../../i18n/bot/index.js';
import type { BotCopy } from '../../../i18n/bot/types.js';
import type { AgreementSection } from '../callback-data.js';
import type { BotContext, BotDependencies } from '../context.js';
import { clearCurrencyCommands } from '../currency-commands.js';
import { escapeHtml } from '../format.js';
import {
  agreementSectionKeyboard,
  agreementsKeyboard,
  backToMenuKeyboard,
  helpKeyboard,
  languageKeyboard,
  mainMenuKeyboard,
} from '../keyboards.js';
import { reply, show } from '../ui.js';

function copyOf(ctx: BotContext): BotCopy {
  return botCopy(storedUiLocale(ctx.appUser.languageCode));
}

export function createMenuHandlers(deps: BotDependencies) {
  const demo = deps.demo !== undefined;

  function menuText(copy: BotCopy, greeting?: string): string {
    const lines = [];
    if (demo) lines.push(copy.demoBanner, '');
    if (greeting) lines.push(greeting, '');
    lines.push(copy.menu.title, copy.menu.choose);
    return lines.join('\n');
  }

  function withDemo(copy: BotCopy, lines: readonly string[]): string {
    return demo ? [copy.demoBanner, '', ...lines].join('\n') : lines.join('\n');
  }

  async function settings(ctx: BotContext): Promise<void> {
    const copy = copyOf(ctx);
    await show(
      ctx,
      withDemo(copy, [copy.settings.title, copy.settings.body]),
      languageKeyboard(storedUiLocale(ctx.appUser.languageCode), copy.buttons),
    );
  }

  return {
    /** Команда /start: приветствие и главное меню. */
    async start(ctx: BotContext): Promise<void> {
      ctx.session.flow = undefined;
      await clearCurrencyCommands(ctx, deps.logger);
      const copy = copyOf(ctx);
      const name = ctx.appUser.firstName;
      const greeting = name ? copy.menu.helloNamed(escapeHtml(name)) : copy.menu.hello;
      await reply(ctx, menuText(copy, greeting), mainMenuKeyboard(deps.widgetButton, copy.buttons));
    },

    /** Главное меню; сбрасывает незавершённый диалог. */
    async menu(ctx: BotContext): Promise<void> {
      ctx.session.flow = undefined;
      await clearCurrencyCommands(ctx, deps.logger);
      const copy = copyOf(ctx);
      await show(ctx, menuText(copy), mainMenuKeyboard(deps.widgetButton, copy.buttons));
    },

    async support(ctx: BotContext): Promise<void> {
      const copy = copyOf(ctx);
      const lines = [copy.support.title, copy.support.body];
      const contact = deps.supportTelegram;
      if (contact !== undefined) {
        lines.push(
          '',
          `${copy.support.telegram} <a href="${contact.url}">${escapeHtml(contact.label)}</a>`,
        );
      }
      await show(ctx, withDemo(copy, lines), backToMenuKeyboard(copy.buttons));
    },

    async agreements(ctx: BotContext): Promise<void> {
      const copy = copyOf(ctx);
      await show(
        ctx,
        withDemo(copy, [copy.agreements.title, copy.agreements.intro, copy.agreements.reminder]),
        agreementsKeyboard(copy.buttons),
      );
    },

    async agreement(ctx: BotContext, section: AgreementSection): Promise<void> {
      const copy = copyOf(ctx);
      await show(
        ctx,
        withDemo(copy, copy.agreement[section]),
        agreementSectionKeyboard(copy.buttons),
      );
    },

    async help(ctx: BotContext): Promise<void> {
      const copy = copyOf(ctx);
      await show(ctx, withDemo(copy, copy.help), helpKeyboard(copy.buttons));
    },

    settings,

    async chooseLocale(ctx: BotContext, locale: Locale): Promise<void> {
      ctx.appUser = await deps.users.setUiLocale(ctx.appUser.id, locale);
      await settings(ctx);
    },

    /** Подсказка на сообщение, которое бот сейчас не ждёт. */
    async hint(ctx: BotContext): Promise<void> {
      const copy = copyOf(ctx);
      await reply(ctx, copy.menu.hint, mainMenuKeyboard(deps.widgetButton, copy.buttons));
    },
  };
}
