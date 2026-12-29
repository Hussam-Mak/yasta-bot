import type { Db } from './db.ts';
import { isPermanent } from './source.ts';

const RETRY_MINUTES = [0.1, 1, 5, 15, 30, 60, 120, 240, 480]; // about 16 hours in all, to outlast an outage
const POLL_MS = 10_000;

/** Incoming messages, stored before they are handled so a crash can't lose one. Handled one at a time, in order. */
export class EventQueue {
  readonly db: Db;
  readonly handle: (body: any) => Promise<void>;
  #draining: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(db: Db, handle: (body: any) => Promise<void>) {
    this.db = db;
    this.handle = handle;
  }

  add(id: string, rawBody: string): void {
    this.db.run('INSERT OR IGNORE INTO events (id, body, received_at) VALUES (?, ?, ?)', id, rawBody, Date.now());
    void this.drain();
  }
  start(): void {
    this.#timer = setInterval(() => void this.drain(), POLL_MS);
    void this.drain();
  }
  stop(): void {
    clearInterval(this.#timer);
  }
  drain(): Promise<void> {
    this.#draining ??= this.#work().catch((error) => console.error('The DM queue stopped early:', error)).finally(() => { this.#draining = undefined; });
    return this.#draining;
  }

  async #work(): Promise<void> {
    for (;;) {
      const event = this.db.get<{ id: string; body: string; attempts: number }>(
        'UPDATE events SET attempts = attempts + 1 WHERE id = (SELECT id FROM events WHERE body IS NOT NULL AND next_attempt_at <= ? ORDER BY received_at, rowid LIMIT 1) RETURNING id, body, attempts', Date.now());
      if (!event) return;
      try {
        await this.handle(JSON.parse(event.body));
      } catch (error) {
        console.error(`DM event ${event.id} failed (try ${event.attempts}):`, (error as Error).message);
        const wait = RETRY_MINUTES[event.attempts - 1];
        if (!isPermanent(error) && wait !== undefined) {
          this.db.run('UPDATE events SET next_attempt_at = ? WHERE id = ?', Date.now() + wait * 60_000, event.id);
          continue;
        }
      }
      this.db.run('UPDATE events SET body = NULL WHERE id = ?', event.id); // keep only the id, for de-duplication
    }
  }
}
