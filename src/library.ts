import type { Db } from './db.ts';
import { newLinkCode, normalizeCode, sha256 } from './crypto.ts';

export const LINK_CODE_MINUTES = 15;

export interface Post {
  id: number; user_id: number; platform: string; external_id: string; link: string; note: string | null;
  author: string | null; title: string | null; text: string | null; summary: string | null;
  transcript: string | null; on_screen: string | null; links: string; media: string;
  status: 'pending' | 'ready' | 'partial' | 'failed'; problem: string | null; attempts: number; saved_at: number;
}
export type PostContent = Partial<Pick<Post, 'author' | 'title' | 'text' | 'summary' | 'transcript' | 'on_screen' | 'links' | 'media' | 'problem'>>
  & Pick<Post, 'status'>;
export type SaveResult = 'saved' | 'duplicate' | 'user_limit' | 'total_limit';

const monthOf = (now: number) => new Date(now).toISOString().slice(0, 7);
const escapeLike = (word: string) => word.replace(/[\\%_]/g, (c) => `\\${c}`);
export const normalizeTag = (tag: string) => tag.trim().toLowerCase().replace(/^#/, '');

/** Everything a person has saved. Every read takes a userId so one person can never see another's posts. */
export class Library {
  readonly db: Db;
  readonly limits: { perUser: number; total: number };
  constructor(db: Db, limits: { perUser: number; total: number }) {
    this.db = db;
    this.limits = limits;
  }

  ensureUser(platform: string, externalId: string): { id: number; isNew: boolean } {
    const added = this.db.run('INSERT OR IGNORE INTO users (platform, external_id, created_at) VALUES (?, ?, ?)', platform, externalId, Date.now());
    const row = this.db.get<{ id: number }>('SELECT id FROM users WHERE platform = ? AND external_id = ?', platform, externalId)!;
    return { id: row.id, isNew: added > 0 };
  }
  deleteUser(userId: number): void {
    this.db.run('DELETE FROM users WHERE id = ?', userId); // posts, tags, codes and tokens cascade
  }

  /** Cuts off every connected app. Saves are kept. */
  disconnect(userId: number): void {
    for (const table of ['tokens', 'auth_codes', 'link_codes']) this.db.run(`DELETE FROM ${table} WHERE user_id = ?`, userId);
  }

  /** Whether an app such as Claude can currently read this person's saves. */
  isConnected(userId: number): boolean {
    return this.db.get('SELECT 1 FROM tokens WHERE user_id = ? AND expires_at > ? LIMIT 1', userId, Date.now()) !== undefined;
  }

  /** Totals only, never who. "repliedTo" covers about two months and also counts people who later erased their data. */
  totals(now = Date.now()): { people: number; newThisWeek: number; connected: number; saves: number; repliedTo: number } {
    const row = this.db.get<{ people: number; newThisWeek: number; connected: number; saves: number; repliedTo: number }>(`SELECT
      (SELECT COUNT(*) FROM users) AS people,
      (SELECT COUNT(*) FROM users WHERE created_at > ?) AS newThisWeek,
      (SELECT COUNT(DISTINCT user_id) FROM tokens WHERE expires_at > ?) AS connected,
      (SELECT COUNT(*) FROM posts) AS saves,
      (SELECT COUNT(DISTINCT person) FROM usage WHERE kind = 'reply') AS repliedTo`, now - 7 * 86_400_000, now)!;
    return { ...row };
  }

  createLinkCode(userId: number): string {
    const code = newLinkCode();
    this.db.tx(() => {
      this.db.run('DELETE FROM link_codes WHERE user_id = ?', userId);
      this.db.run('INSERT INTO link_codes VALUES (?, ?, ?)', sha256(normalizeCode(code)), userId, Date.now() + LINK_CODE_MINUTES * 60_000);
    });
    return code;
  }
  /** Single use: the code is deleted as it is read. */
  redeemLinkCode(code: string): number | undefined {
    return this.db.get<{ user_id: number }>(
      'DELETE FROM link_codes WHERE code_hash = ? AND expires_at > ? RETURNING user_id', sha256(normalizeCode(code)), Date.now())?.user_id;
  }

  save(userId: number, post: { platform: string; externalId: string; link: string; note: string | null }): SaveResult {
    return this.db.tx(() => {
      const existing = this.db.get<{ id: number }>('SELECT id FROM posts WHERE user_id = ? AND platform = ? AND external_id = ?',
        userId, post.platform, post.externalId);
      if (existing) {
        if (post.note) this.db.run('UPDATE posts SET note = ? WHERE id = ?', post.note, existing.id);
        return 'duplicate';
      }
      const user = this.db.get<{ external_id: string }>('SELECT external_id FROM users WHERE id = ?', userId)!;
      const spent = this.spend('save', monthOf(Date.now()), `${post.platform}:${user.external_id}`, this.limits);
      if (spent !== 'ok') return spent;
      this.db.run('INSERT INTO posts (user_id, platform, external_id, link, note, saved_at) VALUES (?, ?, ?, ?, ?, ?)',
        userId, post.platform, post.externalId, post.link, post.note, Date.now());
      return 'saved';
    });
  }

  findByExternalId(userId: number, platform: string, externalId: string): number | undefined {
    return this.db.get<{ id: number }>('SELECT id FROM posts WHERE user_id = ? AND platform = ? AND external_id = ?', userId, platform, externalId)?.id;
  }
  /** Makes a post the latest one again, so what is sent next belongs to it. */
  touch(id: number): void {
    this.db.run('UPDATE posts SET saved_at = ? WHERE id = ?', Date.now(), id);
  }
  /** The person's latest post, if it was saved after `since`. */
  latestSince(userId: number, since: number): number | undefined {
    return this.db.get<{ id: number }>('SELECT id FROM posts WHERE user_id = ? AND saved_at >= ? ORDER BY saved_at DESC, id DESC LIMIT 1', userId, since)?.id;
  }
  describe(userId: number, platform: string, externalId: string, details: { author: string | null; title: string | null }): void {
    this.db.run('UPDATE posts SET author = ?, title = ? WHERE user_id = ? AND platform = ? AND external_id = ?', details.author, details.title, userId, platform, externalId);
  }

  /** Counts one paid action. Keyed by a hash of the person, so deleting an account can't reset its limits. */
  spend(kind: 'save' | 'reply', period: string, person: string, limits: { perUser: number; total: number }): 'ok' | 'user_limit' | 'total_limit' {
    const key = sha256(person);
    const used = this.db.get<{ mine: number; total: number }>(
      'SELECT COALESCE(SUM(CASE WHEN person = ? THEN n END), 0) AS mine, COALESCE(SUM(n), 0) AS total FROM usage WHERE kind = ? AND period = ?', key, kind, period)!;
    if (used.mine >= limits.perUser) return 'user_limit';
    if (used.total >= limits.total) return 'total_limit';
    this.db.run('INSERT INTO usage VALUES (?, ?, ?, 1, ?) ON CONFLICT DO UPDATE SET n = n + 1, updated_at = excluded.updated_at', key, kind, period, Date.now());
    return 'ok';
  }

  list(userId: number, options: { query?: string; tag?: string; limit: number; cursor?: number }): Post[] {
    const where = ['p.user_id = ?'];
    const args: (string | number)[] = [userId];
    if (options.cursor) { where.push('p.id < ?'); args.push(options.cursor); }
    if (options.tag) {
      where.push('EXISTS (SELECT 1 FROM post_tags t WHERE t.post_id = p.id AND t.tag = ?)');
      args.push(normalizeTag(options.tag));
    }
    for (const word of options.query?.split(/\s+/).filter(Boolean).slice(0, 10) ?? []) {
      where.push(`(coalesce(p.title,'') || ' ' || coalesce(p.note,'') || ' ' || coalesce(p.author,'') || ' ' || coalesce(p.text,'') || ' ' ||
        coalesce(p.summary,'') || ' ' || coalesce(p.transcript,'') || ' ' || coalesce(p.on_screen,'') || ' ' || p.links) LIKE ? ESCAPE '\\'`);
      args.push(`%${escapeLike(word)}%`);
    }
    return this.db.all<Post>(`SELECT p.* FROM posts p WHERE ${where.join(' AND ')} ORDER BY p.id DESC LIMIT ?`, ...args, options.limit);
  }
  get(userId: number, id: number): Post | undefined {
    return this.db.get<Post>('SELECT * FROM posts WHERE user_id = ? AND id = ?', userId, id);
  }
  delete(userId: number, id: number): boolean {
    return this.db.run('DELETE FROM posts WHERE user_id = ? AND id = ?', userId, id) > 0;
  }

  tags(postId: number): string[] {
    return this.db.all<{ tag: string }>('SELECT tag FROM post_tags WHERE post_id = ? ORDER BY tag', postId).map((r) => r.tag);
  }
  setTags(userId: number, id: number, add: string[], remove: string[]): string[] | undefined {
    if (!this.get(userId, id)) return undefined;
    this.db.tx(() => {
      for (const tag of add.map(normalizeTag).filter(Boolean)) this.db.run('INSERT OR IGNORE INTO post_tags VALUES (?, ?)', id, tag);
      for (const tag of remove.map(normalizeTag)) this.db.run('DELETE FROM post_tags WHERE post_id = ? AND tag = ?', id, tag);
    });
    return this.tags(id);
  }
  allTags(userId: number): { tag: string; posts: number }[] {
    return this.db.all('SELECT t.tag, COUNT(*) AS posts FROM post_tags t JOIN posts p ON p.id = t.post_id WHERE p.user_id = ? GROUP BY t.tag ORDER BY posts DESC, t.tag', userId);
  }

  /** Takes the next waiting post. The lease means a crash mid-way only delays the retry. */
  claimNext(leaseMs: number, now = Date.now()): Post | undefined {
    return this.db.get<Post>(`UPDATE posts SET attempts = attempts + 1, next_attempt_at = ? WHERE id =
      (SELECT id FROM posts WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT 1) RETURNING *`, now + leaseMs, now);
  }
  retryLater(id: number, delayMs: number): void {
    this.db.run('UPDATE posts SET next_attempt_at = ? WHERE id = ?', Date.now() + delayMs, id);
  }
  finish(id: number, c: PostContent): void {
    this.db.run(`UPDATE posts SET status = ?, problem = ?, author = coalesce(?, author), title = coalesce(?, title), text = coalesce(?, text),
      summary = coalesce(?, summary), transcript = coalesce(?, transcript), on_screen = coalesce(?, on_screen), links = coalesce(?, links), media = coalesce(?, media) WHERE id = ?`,
      c.status, c.problem ?? null, c.author ?? null, c.title ?? null, c.text ?? null, c.summary ?? null, c.transcript ?? null,
      c.on_screen ?? null, c.links ?? null, c.media ?? null, id);
  }
}
