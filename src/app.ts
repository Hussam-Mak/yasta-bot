import { Analyzer } from './analyze.ts';
import type { Config } from './config.ts';
import { Db } from './db.ts';
import { Library } from './library.ts';
import { LinkCodeProvider } from './web/oauth.ts';
import { createServer } from './web/server.ts';
import { Worker } from './worker.ts';
import { EncryptedChat } from './x/chat.ts';
import { XClient } from './x/client.ts';
import { Intake } from './x/intake.ts';
import { BotSetup } from './x/setup.ts';
import { XSource } from './x/source.ts';
import { xBrand, xRoutes } from './x/web.ts';

/** Wires everything together. Tests pass allowMedia so videos can come from a local fake X. */
export function createApp(config: Config, options: { allowMedia?: (url: string) => boolean } = {}) {
  const brand = xBrand(config);
  const db = new Db(config.DB_PATH, config.APP_SECRET);
  const library = new Library(db, { perUser: config.MONTHLY_SAVES_PER_USER, total: config.MONTHLY_SAVES_TOTAL });
  const x = new XClient(config, db);
  const chat = new EncryptedChat(x);
  const worker = new Worker({ library, source: new XSource(x, options.allowMedia), analyzer: new Analyzer(config, 'X') });
  const intake = new Intake({ config, db, library, x, chat, onSaved: () => worker.kick() });
  const provider = new LinkCodeProvider(config, brand, db, library);
  const setup = new BotSetup(config, x, chat);
  const server = createServer({ config, brand, library, provider, isBotConnected: () => x.bot !== undefined, routes: (web) => xRoutes(web, config, intake, setup) });
  return { db, setup, library, x, chat, worker, intake, provider, server };
}
