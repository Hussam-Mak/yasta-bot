import type { Config } from '../config.ts';
import type { Db } from '../db.ts';

const TOKEN_SECRET = 'x.tokens';
const REFRESH_EARLY_MS = 120_000;
const TIMEOUT_MS = 30_000;

export interface XTokens { access: string; refresh: string; expiresAt: number; userId: string; username: string }

export class XApiError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(what: string, status: number, body: string) {
    super(`X refused to ${what} (${status}): ${body.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && ![401, 402, 408, 429].includes(this.status);
  }
}

export interface XRequest { method?: string; body?: unknown; what: string; appOnly?: boolean }

/** Calls X as the bot account and keeps its sign-in fresh. */
export class XClient {
  readonly config: Config;
  readonly db: Db;
  #refreshing: Promise<XTokens> | undefined;

  constructor(config: Config, db: Db) {
    this.config = config;
    this.db = db;
  }

  get bot(): XTokens | undefined {
    return this.db.getSecret<XTokens>(TOKEN_SECRET);
  }

  async tokenRequest(form: Record<string, string>): Promise<{ access_token: string; refresh_token?: string; expires_in?: number }> {
    const basic = Buffer.from(`${this.config.X_CLIENT_ID}:${this.config.X_CLIENT_SECRET}`).toString('base64');
    const res = await fetch(`${this.config.X_API_BASE}/2/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...form, client_id: this.config.X_CLIENT_ID }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) throw new XApiError('sign the bot in', res.status, text);
    return JSON.parse(text);
  }

  saveTokens(raw: { access_token: string; refresh_token?: string; expires_in?: number }, who: { userId: string; username: string }, oldRefresh = ''): XTokens {
    const tokens: XTokens = {
      access: raw.access_token, refresh: raw.refresh_token ?? oldRefresh,
      expiresAt: Date.now() + (raw.expires_in ?? 7200) * 1000, ...who,
    };
    this.db.setSecret(TOKEN_SECRET, tokens);
    return tokens;
  }

  async #accessToken(force = false): Promise<string> {
    const tokens = this.bot;
    if (!tokens) throw new Error('The bot is not connected to X yet. Open /admin to connect it.');
    if (!force && tokens.expiresAt - REFRESH_EARLY_MS > Date.now()) return tokens.access;
    // One refresh at a time: X may replace the refresh token each time it is used.
    this.#refreshing ??= this.tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh })
      .then((raw) => this.saveTokens(raw, { userId: tokens.userId, username: tokens.username }, tokens.refresh))
      .finally(() => { this.#refreshing = undefined; });
    return (await this.#refreshing).access;
  }

  async request<T = any>(path: string, { method = 'GET', body, what, appOnly = false }: XRequest): Promise<T> {
    const send = async (token: string) => fetch(`${this.config.X_API_BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let res = await send(appOnly ? this.config.X_BEARER_TOKEN : await this.#accessToken());
    if (res.status === 401 && !appOnly) res = await send(await this.#accessToken(true));
    const text = await res.text();
    if (!res.ok) throw new XApiError(what, res.status, text);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Follows one t.co redirect without loading the destination. */
  async expandShortUrl(url: string): Promise<string | undefined> {
    if (new URL(url).hostname !== 't.co') return undefined;
    try {
      const res = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      return res.headers.get('location') ?? undefined;
    } catch (error) {
      console.warn('Could not expand a t.co link:', (error as Error).message);
      return undefined;
    }
  }
}
