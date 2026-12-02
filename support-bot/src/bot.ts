/**
 * Админ-бот поддержки. До пароля текст считается паролем, после — ID заявки или @username.
 * Сообщения в лог не пишутся: в них пароль, адреса и суммы.
 */
import { Bot, GrammyError, type Context, type InlineKeyboard } from 'grammy';
import { renderSupportCard, renderSupportList, supportListKeyboard } from './format.js';
import {
  findSupportExchange,
  parseSupportPage,
  type SupportListQuery,
  type SupportLookup,
} from './lookup.js';
import type { Logger } from './logger.js';
import { passwordMatches } from './password.js';

function errorForLog(error: unknown): { name: string; code?: string } {
  const name = error instanceof Error ? error.name : 'Error';
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return { name, code: error.code };
  }
  return { name };
}

const SESSION_TTL_MS = 30 * 60_000;
const LOCK_MS = 15 * 60_000;
const MAX_FAILURES = 5;

const ASK_PASSWORD = 'Enter the password.';
const WRONG_PASSWORD = 'Wrong password.';
const ASK_ID = 'Send the ID from the receipt, an @username, or a Telegram ID.';
const SESSION_EXPIRED = 'The session has expired. Enter the password.';
const SESSION_CLOSED = 'The session is closed. Enter the password.';
const NOT_FOUND = 'Order not found.';
const USER_NOT_FOUND = 'User not found.';
const INVALID_USERNAME = 'A Telegram name is written as @username, at least 5 characters.';
const NO_EXCHANGES = 'This user has no orders.';
const AMBIGUOUS = 'Send the full ID from the receipt.';
const LOOKUP_FAILED = 'Could not open the order. Try again.';

interface AdminSession {
  failures: number;
  lockedUntilMs: number | null;
  authenticatedUntilMs: number | null;
}

export interface CreateSupportBotOptions {
  readonly token: string;
  readonly password: string;
  readonly lookup: SupportLookup;
  readonly logger: Logger;
  readonly now?: () => number;
}

export function createSupportBot(options: CreateSupportBotOptions): Bot {
  const bot = new Bot(options.token);
  const now = options.now ?? Date.now;
  const sessions = new Map<number, AdminSession>();

  function sessionFor(userId: number): AdminSession {
    const existing = sessions.get(userId);
    if (existing) return existing;
    const created: AdminSession = { failures: 0, lockedUntilMs: null, authenticatedUntilMs: null };
    sessions.set(userId, created);
    return created;
  }

  function locked(session: AdminSession, at: number): boolean {
    return session.lockedUntilMs !== null && at < session.lockedUntilMs;
  }

  function authenticated(session: AdminSession, at: number): boolean {
    return session.authenticatedUntilMs !== null && at < session.authenticatedUntilMs;
  }

  function isMessageNotModified(error: unknown): boolean {
    return error instanceof GrammyError && error.description.includes('message is not modified');
  }

  async function show(ctx: Context, text: string, keyboard?: InlineKeyboard): Promise<void> {
    const editing = ctx.callbackQuery?.message !== undefined;
    const extra = {
      parse_mode: 'HTML' as const,
      ...(keyboard !== undefined
        ? { reply_markup: keyboard }
        : editing
          ? { reply_markup: { inline_keyboard: [] } }
          : {}),
    };
    if (editing) {
      try {
        await ctx.editMessageText(text, extra);
        return;
      } catch (error) {
        if (isMessageNotModified(error)) return;
      }
    }
    await ctx.reply(text, extra);
  }

  async function showUserList(ctx: Context, query: SupportListQuery, page: number): Promise<void> {
    const hits =
      query.kind === 'username'
        ? await options.lookup.findByUsername(query.value, page)
        : await options.lookup.findByTelegramId(query.value, page);
    if (hits.kind === 'none') {
      await show(ctx, USER_NOT_FOUND);
      return;
    }
    if (hits.kind === 'empty') {
      await show(ctx, NO_EXCHANGES);
      return;
    }
    const label = hits.exchanges[0]?.username ?? query.value;
    await show(
      ctx,
      renderSupportList(label, hits.exchanges, hits),
      supportListKeyboard(query, hits.page, hits.pageCount),
    );
  }

  function begin(ctx: Context): AdminSession | undefined {
    if (ctx.chat?.type !== 'private' || ctx.from === undefined || ctx.from.is_bot) return undefined;
    const session = sessionFor(ctx.from.id);
    if (locked(session, now())) return undefined;
    if (session.lockedUntilMs !== null) {
      session.lockedUntilMs = null;
      session.failures = 0;
    }
    return session;
  }

  bot.use(async (ctx, next) => {
    if (ctx.chat?.type !== 'private' || ctx.from === undefined || ctx.from.is_bot) return;
    await next();
  });

  bot.command('start', async (ctx) => {
    const session = begin(ctx);
    if (session === undefined) return;
    const at = now();
    if (authenticated(session, at)) {
      await show(ctx, ASK_ID);
      return;
    }
    if (session.authenticatedUntilMs !== null) {
      session.authenticatedUntilMs = null;
      await show(ctx, SESSION_EXPIRED);
      return;
    }
    await show(ctx, ASK_PASSWORD);
  });

  bot.command('logout', async (ctx) => {
    const session = begin(ctx);
    if (session === undefined) return;
    session.authenticatedUntilMs = null;
    await show(ctx, SESSION_CLOSED);
  });

  bot.on('message:text', async (ctx) => {
    const session = begin(ctx);
    if (session === undefined) return;
    const text = ctx.message.text.trim();
    if (text.length === 0) return;
    const at = now();

    if (session.authenticatedUntilMs !== null && !authenticated(session, at)) {
      session.authenticatedUntilMs = null;
      await show(ctx, SESSION_EXPIRED);
      return;
    }

    if (text.startsWith('/')) {
      await show(ctx, authenticated(session, at) ? ASK_ID : ASK_PASSWORD);
      return;
    }

    if (!authenticated(session, at)) {
      if (!passwordMatches(text, options.password)) {
        session.failures += 1;
        if (session.failures >= MAX_FAILURES) {
          session.lockedUntilMs = at + LOCK_MS;
          session.authenticatedUntilMs = null;
          return;
        }
        await show(ctx, WRONG_PASSWORD);
        return;
      }
      session.failures = 0;
      session.lockedUntilMs = null;
      session.authenticatedUntilMs = at + SESSION_TTL_MS;
      await show(ctx, ASK_ID);
      return;
    }

    try {
      const outcome = await findSupportExchange(options.lookup, text);
      if (outcome.kind === 'missing') {
        await show(ctx, NOT_FOUND);
        return;
      }
      if (outcome.kind === 'ambiguous') {
        await show(ctx, AMBIGUOUS);
        return;
      }
      if (outcome.kind === 'invalid-username') {
        await show(ctx, INVALID_USERNAME);
        return;
      }
      if (outcome.kind === 'user-missing') {
        await show(ctx, USER_NOT_FOUND);
        return;
      }
      if (outcome.kind === 'empty') {
        await show(ctx, NO_EXCHANGES);
        return;
      }
      if (outcome.kind === 'list') {
        await show(
          ctx,
          renderSupportList(outcome.username, outcome.exchanges, outcome),
          supportListKeyboard(outcome.query, outcome.page, outcome.pageCount),
        );
        return;
      }
      await show(ctx, renderSupportCard(outcome.exchange));
    } catch (error) {
      options.logger.error(errorForLog(error), 'Support lookup failed');
      await show(ctx, LOOKUP_FAILED);
    }
  });

  bot.on('callback_query:data', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {
      // Устаревшая кнопка: действие всё равно можно выполнить.
    });
    const session = begin(ctx);
    if (session === undefined) return;
    const at = now();
    if (session.authenticatedUntilMs !== null && !authenticated(session, at)) {
      session.authenticatedUntilMs = null;
      await show(ctx, SESSION_EXPIRED);
      return;
    }
    if (!authenticated(session, at)) {
      await show(ctx, ASK_PASSWORD);
      return;
    }
    const action = parseSupportPage(ctx.callbackQuery.data);
    if (action === undefined) {
      await show(ctx, ASK_ID);
      return;
    }
    try {
      await showUserList(ctx, action.query, action.page);
    } catch (error) {
      options.logger.error(errorForLog(error), 'Support lookup failed');
      await show(ctx, LOOKUP_FAILED);
    }
  });

  bot.catch((error) => {
    options.logger.error(errorForLog(error), 'Support bot update failed');
  });

  return bot;
}
