import { dirname, join } from 'node:path';
import { z } from 'zod';

const optional = z.string().trim().optional().transform((v) => v || undefined);
const Core = z.object({
  PUBLIC_URL: z.url().transform((u) => u.replace(/\/+$/, '')),
  PORT: z.coerce.number().int().default(8787),
  DB_PATH: z.string().default('data/inbox.db'),
  APP_SECRET: z.string().min(32, 'APP_SECRET must be at least 32 characters'),
  APP_NAME: z.string().default('Yasta Bot'),
  BOT_HANDLE: z.string().min(1).transform((h) => h.replace(/^@/, '')),
  GEMINI_API_KEY: optional,
  GEMINI_MODEL: z.string().default('gemini-3.8-flash'),
  /** Used when the main model is overloaded or slow. Leave empty for no backup. */
  GEMINI_FALLBACK_MODEL: z.string().trim().default('gemini-3.5-flash-lite'),
  GEMINI_BASE: z.url().default('https://generativelanguage.googleapis.com'),
  MONTHLY_SAVES_PER_USER: z.coerce.number().int().positive().default(100),
  MONTHLY_SAVES_TOTAL: z.coerce.number().int().positive().default(2000),
  DAILY_REPLIES_PER_USER: z.coerce.number().int().positive().default(15),
  DAILY_REPLIES_TOTAL: z.coerce.number().int().positive().default(300),
  /** Sites a sign-in may return to. Anything else could be someone posing as Claude. */
  ALLOWED_APPS: z.string().default('claude.ai,claude.com').transform((v) => v.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)),
});
const Yasta = Core.extend({
  ADMIN_SECRET: z.string().min(16, 'ADMIN_SECRET must be at least 16 characters'),
  X_CLIENT_ID: z.string().min(1),
  X_CLIENT_SECRET: z.string().min(1),
  X_BEARER_TOKEN: z.string().min(1),
  X_API_BASE: z.url().default('https://api.x.com'),
  ACK_EVERY_SAVE: z.stringbool().default(false),
});
const Basha = Core.extend({
  TELEGRAM_TOKEN: z.string().regex(/^\d+:[\w-]{30,}$/, 'should look like 123456789:ABC..., exactly as BotFather gave it'),
  TELEGRAM_API_BASE: z.url().default('https://api.telegram.org'),
});

/** What both bots need. */
export type CoreConfig = z.infer<typeof Core>;
export type Config = z.infer<typeof Yasta>;
export type BashaConfig = z.infer<typeof Basha>;

/** Reads settings once at startup and fails with a readable list of problems. */
function read<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv, prefix = ''): z.infer<T> {
  const parsed = schema.safeParse(env);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((i) => `  ${prefix}${i.path.join('.')}: ${i.message}`);
  throw new Error(`Missing or invalid settings in .env:\n${problems.join('\n')}`);
}

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => read(Yasta, env);

const PREFIX = 'BASHA_';
/** Messages on Telegram are free, so these only guard against abuse. */
/** The quick model goes first, because people wait for these. */
const BASHA_DEFAULTS = { APP_NAME: 'Basha', PORT: '8788', GEMINI_MODEL: 'gemini-3.5-flash-lite', GEMINI_FALLBACK_MODEL: 'gemini-3.8-flash', DAILY_REPLIES_PER_USER: '200', DAILY_REPLIES_TOTAL: '5000' };
const SHARED = ['APP_SECRET', 'GEMINI_API_KEY', 'GEMINI_BASE', 'ALLOWED_APPS'];

/** Basha's settings are the ones starting with BASHA_. Returns nothing until its Telegram token is set. */
export function loadBashaConfig(env: NodeJS.ProcessEnv = process.env): BashaConfig | undefined {
  if (!env[`${PREFIX}TELEGRAM_TOKEN`]?.trim()) return undefined;
  const pick = (keys: [string, string | undefined][]) => Object.fromEntries(keys.filter(([, value]) => value?.trim()).map(([key, value]) => [key, value!.trim()]));
  const own = Object.entries(env).filter(([key]) => key.startsWith(PREFIX)).map(([key, value]): [string, string | undefined] => [key.slice(PREFIX.length), value]);
  const DB_PATH = join(dirname(env['DB_PATH'] ?? 'data/inbox.db'), 'basha.db'); // on the same disk as Yasta's
  return read(Basha, { ...BASHA_DEFAULTS, DB_PATH, ...pick(SHARED.map((key) => [key, env[key]])), ...pick(own) }, PREFIX);
}
