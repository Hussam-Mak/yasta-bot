import express, { type Express } from 'express';
import type { Brand } from '../brand.ts';
import type { Config } from '../config.ts';
import { hmacBase64, safeEqual } from '../crypto.ts';
import { escapeHtml, page } from '../web/pages.ts';
import { text, tries } from '../web/server.ts';
import type { Intake } from './intake.ts';
import type { BotSetup } from './setup.ts';

export function xBrand(config: Config): Brand {
  const bot = escapeHtml(config.BOT_HANDLE);
  return {
    site: 'X', chatApp: 'X', botUrl: `https://x.com/${config.BOT_HANDLE}`,
    home: `<p>See a post on X you want your AI to know about? Share it to <a href="https://x.com/${bot}">@${bot}</a>. Claude can then read it, including what videos say and show.</p>
<p>Send <strong>connect</strong> to @${bot} to start.</p>`,
    privacy: `<p>${escapeHtml(config.APP_NAME)} stores your X user id, the posts you send to @${bot}, the notes you add, and summaries and transcripts of those posts.</p>`,
  };
}

export function xRoutes(app: Express, config: Config, intake: Intake, setup: BotSetup): void {
  xWebhook(app, config, intake);
  adminPages(app, config, setup);
}

function xWebhook(app: Express, config: Config, intake: Intake): void {
  app.get('/webhooks/x', (req, res) => {
    const token = text(req.query['crc_token']);
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return void res.status(400).json({ error: 'bad crc_token' });
    res.json({ response_token: `sha256=${hmacBase64(config.X_CLIENT_SECRET, token)}` });
  });
  app.post('/webhooks/x', express.raw({ type: () => true, limit: '1mb' }), (req, res) => {
    const signature = req.get('x-twitter-webhooks-signature-oauth2') ?? '';
    if (!Buffer.isBuffer(req.body) || !safeEqual(signature, `sha256=${hmacBase64(config.X_CLIENT_SECRET, req.body)}`)) {
      return void res.status(401).json({ error: 'bad signature' });
    }
    intake.accept(req.body.toString('utf8'));
    res.json({ ok: true });
  });
}

function adminPages(app: Express, config: Config, setup: BotSetup): void {
  app.get('/admin', (_req, res) => {
    const bot = escapeHtml(config.BOT_HANDLE);
    res.type('html').send(page('Connect the bot', `<p>First sign in to X as <strong>@${bot}</strong> in this browser. Then enter the ADMIN_SECRET from your settings.</p>
<p>In the X developer app, the callback address must be exactly <code>${escapeHtml(setup.redirectUri)}</code></p>
<form method="post" action="/admin"><label for="secret">Admin secret</label><input id="secret" name="secret" type="password" required autocomplete="current-password">
<p><label><input type="checkbox" name="replace_chat_keys" value="yes"> Replace the bot's encrypted chat keys. Tick this only if a passcode was set for @${bot} in X. That passcode will stop working and the bot's encrypted chats will no longer open in X's own app.</label></p><button>Connect @${bot}</button></form>`));
  });
  app.post('/admin', tries(10), express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    if (!safeEqual(text(req.body?.secret), config.ADMIN_SECRET)) return void res.status(403).type('html').send(page('Wrong secret', '<p><a href="/admin">Try again</a></p>'));
    res.redirect(302, setup.loginUrl(req.body.replace_chat_keys === 'yes'));
  });
  app.get('/admin/callback', tries(20), async (req, res) => {
    try {
      if (req.query['error']) throw new Error(`X said: ${text(req.query['error'])}`);
      const lines = await setup.finish(text(req.query['state']), text(req.query['code']));
      res.type('html').send(page('Bot connected', `<ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`));
    } catch (error) {
      console.error('Bot setup failed:', error);
      res.status(400).type('html').send(page('The bot is not fully connected', `<p class="error">${escapeHtml((error as Error).message)}</p><p><a href="/admin">Try again</a></p>`));
    }
  });
}
