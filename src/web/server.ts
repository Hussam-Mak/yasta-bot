import express, { type Express, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Brand } from '../brand.ts';
import type { CoreConfig } from '../config.ts';
import type { Library } from '../library.ts';
import { createMcpServer } from './mcp.ts';
import { SCOPE, type LinkCodeProvider } from './oauth.ts';
import { escapeHtml, page } from './pages.ts';

interface Deps {
  config: CoreConfig; brand: Brand; library: Library; provider: LinkCodeProvider;
  isBotConnected: () => boolean;
  /** The pages and webhooks only this bot has. */
  routes: (app: Express) => void;
}
export const text = (value: unknown) => (typeof value === 'string' ? value : '');
export const tries = (limit: number) => rateLimit({ windowMs: 15 * 60_000, limit, standardHeaders: true, legacyHeaders: false });

export function createServer({ config, brand, library, provider, isBotConnected, routes }: Deps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // hosts put exactly one proxy in front
  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
      ...(config.PUBLIC_URL.startsWith('https:') && { 'Strict-Transport-Security': 'max-age=31536000' }),
    });
    next();
  });

  app.get('/health', (_req, res) => { res.json({ ok: true, bot_connected: isBotConnected() }); });

  routes(app);
  app.use(mcpAuthRouter({ provider, issuerUrl: new URL(config.PUBLIC_URL), resourceServerUrl: new URL(provider.resource), scopesSupported: [SCOPE], resourceName: config.APP_NAME,
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 } })); // or connections would break after 30 days

  app.post('/link', tries(30), express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    const result = provider.submitCode(text(req.body?.request), text(req.body?.code));
    if ('redirect' in result) return void res.redirect(302, result.redirect);
    if ('page' in result) return void res.status(result.status).type('html').send(result.page);
    res.status(400).type('html').send(page('Please start again', '<p>This sign-in expired or had too many wrong codes. Go back to Claude and connect again.</p>'));
  });

  const auth = requireBearerAuth({ verifier: provider, requiredScopes: [SCOPE], resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(provider.resource)) });
  app.post('/mcp', auth, express.json({ limit: '1mb' }), async (req: Request, res: Response) => {
    const server = createMcpServer(library, Number(req.auth!.extra!['userId']), config.APP_NAME, brand.site);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true }); // no sessions: any request can be served after a restart
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport as Parameters<typeof server.connect>[0]);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', auth, (_req, res) => { res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }); });

  app.get('/', (_req, res) => { res.type('html').send(page(config.APP_NAME, `${brand.home}<p><a href="/privacy">Privacy</a></p>`)); });
  app.get('/privacy', (_req, res) => { res.type('html').send(page('Privacy', privacyText(config, brand))); });

  app.use((error: Error & { status?: number }, _req: Request, res: Response, next: (e: Error) => void) => {
    if (res.headersSent) return next(error);
    if (!error.status || error.status >= 500) console.error('Request failed:', error);
    res.status(error.status ?? 500).type('html').send(page('Something went wrong', '<p>Please try again.</p>'));
  });
  return app;
}

const privacyText = (config: CoreConfig, brand: Brand) => `${brand.privacy}
<p>${config.GEMINI_API_KEY ? 'Posts and their images and videos are sent to Google Gemini to be read. ' : ''}Apps you connect, such as Claude, can read, tag and delete your saves.</p>
<p>Send <strong>disconnect</strong> to stop access, or <strong>delete everything</strong> to erase your data. A scrambled usage count is kept for about two months to prevent abuse.</p>`;
