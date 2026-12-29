import { existsSync } from 'node:fs';
import type { Express } from 'express';
import { createApp } from './app.ts';
import { createBasha } from './basha/app.ts';
import { loadBashaConfig, loadConfig, type CoreConfig } from './config.ts';
import type { Db } from './db.ts';
import type { Library } from './library.ts';
import type { EventQueue } from './queue.ts';
import type { Worker } from './worker.ts';

const HOUR_MS = 3_600_000;
const RETRY_SETUP_MS = 60_000;
if (existsSync('.env')) process.loadEnvFile('.env');

interface Bot { db: Db; library: Library; worker: Worker; intake: { queue: EventQueue }; server: Express }

/** Starts one bot. Returns how to stop it. */
function start(bot: Bot, config: CoreConfig, onListening: () => void): (done: () => void) => void {
  const sweepAndReport = () => {
    bot.db.sweep();
    const t = bot.library.totals();
    console.log(`${config.APP_NAME} usage: ${t.people} people have messaged the bot (${t.newThisWeek} new this week), ${t.connected} connected to Claude, ${t.saves} posts saved, ${t.repliedTo} people replied to in two months.`);
  };
  sweepAndReport();
  const sweeper = setInterval(sweepAndReport, HOUR_MS);
  bot.worker.start();
  bot.intake.queue.start();
  const http = bot.server.listen(config.PORT, () => {
    console.log(`${config.APP_NAME} is running on port ${config.PORT} (${config.PUBLIC_URL})`);
    if (!config.GEMINI_API_KEY) console.warn('GEMINI_API_KEY is not set, so images and video will not be read.');
    onListening();
  });
  http.on('error', (error) => console.error(`${config.APP_NAME} could not listen:`, error.message));
  return (done) => {
    clearInterval(sweeper);
    bot.worker.stop();
    bot.intake.queue.stop();
    http.close(done);
  };
}

async function startYasta() {
  const config = loadConfig();
  const app = createApp(config);
  if (process.env['REPLACE_CHAT_KEYS'] === 'yes' && app.x.bot) { // same as the box on /admin; remove the setting afterwards
    console.log("Bot's chat keys:", await app.chat.setUp({ replace: true }).catch((error) => `could not be replaced: ${error.message}`));
  }
  return start(app, config, () => {
    app.setup.restoreDelivery().then((lines) => lines.forEach((line) => console.log(line)), (error) => console.error('Message delivery could not be checked:', error.message));
    if (!app.x.bot) console.log(`Next: open ${config.PUBLIC_URL}/admin to connect @${config.BOT_HANDLE}.`);
  });
}

/** A problem with Basha must never stop Yasta, so it is only reported. */
function startBasha() {
  try {
    const config = loadBashaConfig();
    if (!config) return undefined;
    const basha = createBasha(config);
    const setUp = () => {
      basha.telegram.setUp().then((line) => console.log(line), (error) => {
        console.error('Basha could not connect to Telegram:', error.message);
        setTimeout(setUp, RETRY_SETUP_MS).unref();
      });
    };
    return start(basha, config, setUp);
  } catch (error) {
    console.error('Basha did not start:', (error as Error).message);
    return undefined;
  }
}

try {
  const running = [await startYasta(), startBasha()].filter((stop) => stop !== undefined);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      setTimeout(() => process.exit(0), 10_000).unref();
      void Promise.all(running.map((stop) => new Promise<void>((resolve) => stop(resolve)))).then(() => process.exit(0));
    });
  }
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
