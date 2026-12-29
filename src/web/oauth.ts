import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { Brand } from '../brand.ts';
import type { CoreConfig } from '../config.ts';
import { randomToken, sha256 } from '../crypto.ts';
import type { Db } from '../db.ts';
import type { Library } from '../library.ts';
import { linkPage } from './pages.ts';

export const SCOPE = 'saves';
const REQUEST_MS = 20 * 60_000;
const CODE_MS = 5 * 60_000;
const ACCESS_MS = 60 * 60_000;
const REFRESH_MS = 90 * 86_400_000;
const MAX_CODE_TRIES = 5;
const MAX_CLIENT_CHARS = 8_000;
const MAX_CLIENTS = 20_000;
const MAX_STATE_CHARS = 4_000;
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

interface StoredParams { state?: string; codeChallenge: string; redirectUri: string }
interface TokenRow { user_id: number; grant_id: string; client_id: string; resource: string | null; expires_at: number }
export type LinkResult = { redirect: string } | { page: string; status: number } | { expired: true };

/** Signs people in to the connector with a one-time code the bot sends them, so there are no passwords. */
export class LinkCodeProvider implements OAuthServerProvider {
  readonly config: CoreConfig; readonly brand: Brand; readonly db: Db; readonly library: Library;
  constructor(config: CoreConfig, brand: Brand, db: Db, library: Library) {
    this.config = config; this.brand = brand; this.db = db; this.library = library;
  }

  clientsStore = {
    getClient: (id: string): OAuthClientInformationFull | undefined => {
      const row = this.db.get<{ data: string }>('SELECT data FROM oauth_clients WHERE id = ?', id);
      return row && JSON.parse(row.data);
    },
    registerClient: (client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>): OAuthClientInformationFull => {
      if (!client.redirect_uris.every((uri) => this.#isAllowedApp(uri))) throw new InvalidClientMetadataError('This app is not on the allowed list');
      if (JSON.stringify(client).length > MAX_CLIENT_CHARS) throw new InvalidClientMetadataError('Client details are too long');
      if (this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM oauth_clients')!.n >= MAX_CLIENTS) throw new InvalidClientMetadataError('Too many registered apps, try again tomorrow');
      const full = { client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000), ...client } as OAuthClientInformationFull;
      this.db.run('INSERT INTO oauth_clients VALUES (?, ?, ?)', full.client_id, JSON.stringify(full), Date.now());
      return full;
    },
  };

  /** Loopback is safe because it only ever returns to the person's own computer. */
  #isAllowedApp(uri: string): boolean {
    const { protocol, hostname, username, port } = new URL(uri);
    if (username) return false;
    return (protocol === 'https:' && port === '' && this.config.ALLOWED_APPS.includes(hostname)) || (protocol === 'http:' && LOOPBACK.includes(hostname));
  }

  get resource(): string {
    return `${this.config.PUBLIC_URL}/mcp`;
  }
  #checkResource(resource?: URL): void {
    if (resource && resource.href.replace(/\/$/, '') !== this.resource) throw new InvalidTargetError('Unknown resource');
  }

  #page(requestId: string, client: OAuthClientInformationFull, params: StoredParams, error?: string): string {
    const target = new URL(params.redirectUri);
    return linkPage({ requestId, appName: this.config.APP_NAME, bot: this.config.BOT_HANDLE, chatApp: this.brand.chatApp, botUrl: this.brand.botUrl,
      client: client.client_name ?? 'An app', returnTo: target.host || target.protocol, ...(error && { error }) });
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.#checkResource(params.resource);
    if ((params.state?.length ?? 0) > MAX_STATE_CHARS) throw new InvalidRequestError('state is too long');
    const requestId = randomToken();
    const stored: StoredParams = { codeChallenge: params.codeChallenge, redirectUri: params.redirectUri, ...(params.state !== undefined && { state: params.state }) };
    this.db.run('INSERT INTO auth_requests (id_hash, client_id, params, expires_at) VALUES (?, ?, ?, ?)',
      sha256(requestId), client.client_id, JSON.stringify(stored), Date.now() + REQUEST_MS);
    res.type('html').send(this.#page(requestId, client, stored));
  }

  submitCode(requestId: string, code: string): LinkResult {
    const request = this.db.get<{ client_id: string; params: string; tries: number }>(
      'UPDATE auth_requests SET tries = tries + 1 WHERE id_hash = ? AND expires_at > ? RETURNING *', sha256(requestId), Date.now());
    const client = request && this.clientsStore.getClient(request.client_id);
    if (!request || !client || request.tries > MAX_CODE_TRIES) return { expired: true };
    const params = JSON.parse(request.params) as StoredParams;
    const userId = this.library.redeemLinkCode(code);
    if (userId === undefined) {
      return { status: 400, page: this.#page(requestId, client, params, `That code is wrong or expired. Send "connect" to @${this.config.BOT_HANDLE} for a new one.`) };
    }
    const authCode = randomToken();
    this.db.tx(() => {
      this.db.run('DELETE FROM auth_requests WHERE id_hash = ?', sha256(requestId));
      this.db.run('INSERT INTO auth_codes VALUES (?, ?, ?, ?, ?)', sha256(authCode), client.client_id, userId, request.params, Date.now() + CODE_MS);
    });
    const target = new URL(params.redirectUri);
    target.searchParams.set('code', authCode);
    if (params.state !== undefined) target.searchParams.set('state', params.state);
    return { redirect: target.href };
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = this.db.get<{ params: string }>('SELECT params FROM auth_codes WHERE code_hash = ? AND client_id = ? AND expires_at > ?', sha256(code), client.client_id, Date.now());
    if (!row) throw new InvalidGrantError('Invalid or expired code');
    return (JSON.parse(row.params) as StoredParams).codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    this.#checkResource(resource);
    const row = this.db.get<{ user_id: number; params: string }>(
      'DELETE FROM auth_codes WHERE code_hash = ? AND client_id = ? AND expires_at > ? RETURNING user_id, params', sha256(code), client.client_id, Date.now());
    if (!row) throw new InvalidGrantError('Invalid or expired code');
    if (redirectUri !== undefined && redirectUri !== (JSON.parse(row.params) as StoredParams).redirectUri) throw new InvalidGrantError('redirect_uri does not match');
    return this.#issue(client.client_id, row.user_id, randomUUID());
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    this.#checkResource(resource);
    const row = this.db.get<TokenRow & { used: number }>("UPDATE tokens SET used = used + 1 WHERE token_hash = ? AND kind = 'refresh' AND client_id = ? AND expires_at > ? RETURNING *",
      sha256(refreshToken), client.client_id, Date.now());
    if (!row) throw new InvalidGrantError('Invalid or expired refresh token');
    if (row.used > 1) { // a copied token: cut off both holders
      this.db.run('DELETE FROM tokens WHERE grant_id = ?', row.grant_id);
      throw new InvalidGrantError('This refresh token was already used. Please connect again.');
    }
    return this.#issue(row.client_id, row.user_id, row.grant_id);
  }

  #issue(clientId: string, userId: number, grantId: string): OAuthTokens {
    const access = randomToken();
    const refresh = randomToken();
    const add = (token: string, kind: string, ttl: number) => this.db.run('INSERT INTO tokens (token_hash, kind, grant_id, client_id, user_id, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      sha256(token), kind, grantId, clientId, userId, this.resource, Date.now() + ttl);
    this.db.tx(() => { add(access, 'access', ACCESS_MS); add(refresh, 'refresh', REFRESH_MS); });
    return { access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: ACCESS_MS / 1000, scope: SCOPE };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = this.db.get<TokenRow>("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'access' AND expires_at > ?", sha256(token), Date.now());
    if (!row || row.resource !== this.resource) throw new InvalidTokenError('Invalid or expired token');
    return { token, clientId: row.client_id, scopes: [SCOPE], expiresAt: Math.floor(row.expires_at / 1000), extra: { userId: row.user_id } };
  }

  async revokeToken(client: OAuthClientInformationFull, { token }: { token: string }): Promise<void> {
    this.db.run('DELETE FROM tokens WHERE client_id = ? AND grant_id = (SELECT grant_id FROM tokens WHERE token_hash = ?)', client.client_id, sha256(token));
  }
}
