import express, { type Express } from 'express';
import { Analyzer } from '../analyze.ts';
import type { Brand } from '../brand.ts';
import type { BashaConfig } from '../config.ts';
import { safeEqual } from '../crypto.ts';
import { Db } from '../db.ts';
import { Library } from '../library.ts';
import { LinkCodeProvider } from '../web/oauth.ts';
import { escapeHtml } from '../web/pages.ts';
import { createServer } from '../web/server.ts';
import { Worker } from '../worker.ts';
import { BashaIntake } from './intake.ts';
import { Pieces, SETTLE_MS, SharedSource } from './pieces.ts';
import { Telegram } from './telegram.ts';

const EXTRA_PROMPT = `Pictures are usually screenshots of the LinkedIn post, and videos are usually screen recordings of it. Copy the post's own text in full into on_screen, and say who wrote it in the summary.
Ignore the app's own buttons, menus, counts, comments and any other posts in view.`;

function bashaBrand(config: BashaConfig): Brand {
  const bot = escapeHtml(config.BOT_HANDLE);
  return {
    site: 'LinkedIn', chatApp: 'Telegram', botUrl: `https://t.me/${config.BOT_HANDLE}`,
    home: `<p>See a post on LinkedIn you want your AI to know about? Send it to <a href="https://t.me/${bot}">@${bot}</a> on Telegram, with a screenshot, its text or a screen recording. Claude can then read it.</p>
<p>Independent project. Not affiliated with LinkedIn, Telegram or Anthropic.</p>`,
    privacy: `<p>${escapeHtml(config.APP_NAME)} stores your Telegram user id, the links and text you send to @${bot}, and summaries and transcripts of the screenshots and recordings you send. The files themselves stay with Telegram. It never opens LinkedIn.</p>`,
  };
}

/** A separate bot with its own address and database. It shares only code with the X bot. */
export function createBasha(config: BashaConfig) {
  const brand = bashaBrand(config);
  const db = new Db(config.DB_PATH, config.APP_SECRET);
  const library = new Library(db, { perUser: config.MONTHLY_SAVES_PER_USER, total: config.MONTHLY_SAVES_TOTAL });
  const telegram = new Telegram(config);
  const pieces = new Pieces(db);
  const worker = new Worker({ library, source: new SharedSource(pieces, telegram), analyzer: new Analyzer(config, 'LinkedIn', EXTRA_PROMPT) });
  const intake = new BashaIntake({ config, db, library, telegram, pieces, onSaved: () => {
    worker.kick();
    setTimeout(() => worker.kick(), SETTLE_MS + 100).unref();
  } });
  const provider = new LinkCodeProvider(config, brand, db, library);
  const server = createServer({ config, brand, library, provider, isBotConnected: () => telegram.ready, routes: (web) => webhook(web, telegram, intake) });
  return { db, library, telegram, worker, intake, server };
}

function webhook(app: Express, telegram: Telegram, intake: BashaIntake): void {
  app.post('/webhooks/telegram', express.text({ type: () => true, limit: '1mb' }), (req, res) => {
    if (!safeEqual(req.get('x-telegram-bot-api-secret-token') ?? '', telegram.webhookSecret)) return void res.status(401).json({ error: 'bad secret' });
    if (!intake.accept(String(req.body))) console.warn('Basha: a message in an unknown form was skipped.');
    res.json({ ok: true });
  });
}
