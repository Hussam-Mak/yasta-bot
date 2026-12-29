import { createHash } from 'node:crypto';
import type { Config } from '../config.ts';
import { randomToken } from '../crypto.ts';
import type { EncryptedChat } from './chat.ts';
import type { XClient } from './client.ts';

const SCOPES = 'tweet.read users.read dm.read dm.write media offline.access';
const PENDING = 'x.pending-login';
const LOGIN_MS = 15 * 60_000;
const EVENTS = ['dm.received', 'chat.received'];

/** Connects the bot account: sign-in, encrypted-chat keys, and live message delivery. */
export class BotSetup {
  readonly config: Config; readonly x: XClient; readonly chat: EncryptedChat;
  constructor(config: Config, x: XClient, chat: EncryptedChat) {
    this.config = config; this.x = x; this.chat = chat;
  }
  get redirectUri(): string {
    return `${this.config.PUBLIC_URL}/admin/callback`;
  }

  loginUrl(replaceChatKeys = false): string {
    const [state, verifier] = [randomToken(), randomToken()];
    this.x.db.setSecret(PENDING, { state, verifier, replaceChatKeys, expiresAt: Date.now() + LOGIN_MS });
    return `https://x.com/i/oauth2/authorize?${new URLSearchParams({
      response_type: 'code', client_id: this.config.X_CLIENT_ID, redirect_uri: this.redirectUri, scope: SCOPES, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })}`;
  }

  /** Returns a line per step. Each step is safe to repeat. */
  async finish(state: string, code: string): Promise<string[]> {
    const pending = this.x.db.getSecret<{ state: string; verifier: string; replaceChatKeys?: boolean; expiresAt: number }>(PENDING);
    if (!pending || pending.state !== state || pending.expiresAt < Date.now()) throw new Error('This sign-in link is old. Start again from /admin.');
    this.x.db.deleteSecret(PENDING);
    const raw = await this.x.tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: this.redirectUri, code_verifier: pending.verifier });
    const res = await fetch(`${this.config.X_API_BASE}/2/users/me`, { headers: { authorization: `Bearer ${raw.access_token}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`X would not say which account signed in (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const me = ((await res.json()) as any).data;
    if (me.username.toLowerCase() !== this.config.BOT_HANDLE.toLowerCase()) {
      throw new Error(`You signed in as @${me.username}, but the bot is @${this.config.BOT_HANDLE}. Switch accounts on X and try again.`);
    }
    this.x.saveTokens(raw, { userId: me.id, username: me.username });
    return [`Signed in as @${me.username}.`, await this.#chatKeys(pending.replaceChatKeys), ...(await this.#delivery(me.id))];
  }

  /** Puts back anything X needs to deliver messages here, such as after the server's address changes. */
  async restoreDelivery(): Promise<string[]> {
    return this.x.bot ? this.#delivery(this.x.bot.userId) : [];
  }

  async #chatKeys(replace = false): Promise<string> {
    try {
      const result = await this.chat.setUp({ replace });
      if (result === 'keys_elsewhere') return 'WARNING: this account already has encrypted-chat keys made elsewhere, such as by setting a passcode in X, so encrypted DMs cannot be read. Go back to /admin and tick the box to replace them.';
      return 'Encrypted chat is ready.';
    } catch (error) {
      return `WARNING: encrypted chat could not be set up. ${(error as Error).message}`;
    }
  }

  async #delivery(userId: string): Promise<string[]> {
    const url = `${this.config.PUBLIC_URL}/webhooks/x`;
    const hooks = (await this.x.request('/2/webhooks', { what: 'list webhooks', appOnly: true })).data ?? [];
    let hook = hooks.find((h: any) => h.url === url);
    if (hook && !hook.valid) await this.x.request(`/2/webhooks/${hook.id}`, { method: 'PUT', what: 're-check the webhook', appOnly: true });
    if (!hook) {
      const created = await this.x.request('/2/webhooks', { method: 'POST', body: { url }, what: 'create the webhook', appOnly: true });
      hook = created.data ?? created;
    }
    const existing = await this.x.request('/2/activity/subscriptions', { what: 'list subscriptions', appOnly: true })
      .then((r) => r.data ?? [], (error) => { console.warn('Could not list subscriptions, so creating them again:', error.message); return []; });
    const lines = ['Message delivery address is registered.'];
    for (const event_type of EVENTS) {
      const active = existing.some((s: any) => s.event_type === event_type && s.filter?.user_id === userId && String(s.webhook_id) === String(hook.id));
      try {
        if (!active) await this.x.request('/2/activity/subscriptions', { method: 'POST', what: `subscribe to ${event_type}`, body: { event_type, filter: { user_id: userId }, webhook_id: String(hook.id) } });
        lines.push(`Receiving ${event_type}.`);
      } catch (error) {
        lines.push(`WARNING: ${(error as Error).message}`);
      }
    }
    return lines;
  }
}
