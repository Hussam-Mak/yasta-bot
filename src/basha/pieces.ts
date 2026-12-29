import type { Db } from '../db.ts';
import type { Post } from '../library.ts';
import type { MediaItem, Source, SourcePost } from '../source.ts';
import type { Attachment, Telegram } from './telegram.ts';

const MAX_PIECES = 10;
/** Waits a moment, so an album or a quick follow-up is read together. */
export const SETTLE_MS = 3000;
export const LINK_ONLY = "LinkedIn doesn't let bots open posts, so only the link is saved. To make it readable, send Basha a screenshot, the post's text or a screen recording.";

interface Piece { id: number; kind: Attachment['kind'] | 'text'; file_id: string | null; mime_type: string | null; duration_ms: number | null; text: string | null }
export type NewPiece = Attachment | { kind: 'text'; text: string };

/** What people send about each post: its text, screenshots, recordings. Files stay with Telegram; only their ids are kept. */
export class Pieces {
  readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  add(postId: number, piece: NewPiece): boolean {
    return this.db.tx(() => {
      if (this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM pieces WHERE post_id = ?', postId)!.n >= MAX_PIECES) return false;
      if (piece.kind === 'text') this.db.run("INSERT INTO pieces (post_id, kind, text) VALUES (?, 'text', ?)", postId, piece.text);
      else this.db.run('INSERT INTO pieces (post_id, kind, file_id, mime_type, duration_ms) VALUES (?, ?, ?, ?, ?)', postId, piece.kind, piece.fileId, piece.mimeType, piece.durationMs ?? null);
      // A post being read right now is queued again when that finishes.
      this.db.run("UPDATE posts SET status = 'pending', attempts = 0, next_attempt_at = ? WHERE id = ? AND NOT (status = 'pending' AND attempts > 0)", Date.now() + SETTLE_MS, postId);
      return true;
    });
  }

  /** Reads everything sent for a post and marks what is new as being read. */
  take(postId: number): Piece[] {
    return this.db.tx(() => {
      const pieces = this.db.all<Piece>('SELECT * FROM pieces WHERE post_id = ? ORDER BY id', postId);
      this.db.run("UPDATE pieces SET state = 'reading' WHERE post_id = ? AND state = 'new'", postId);
      return pieces;
    });
  }

  /** Forgets the files that just failed, so they can't spoil the next try. */
  dropUnreadable(postId: number): void {
    this.db.run("DELETE FROM pieces WHERE post_id = ? AND state = 'reading' AND kind <> 'text'", postId);
  }

  requeueIfMoreArrived(postId: number): boolean {
    this.db.run("UPDATE pieces SET state = 'read' WHERE post_id = ? AND state = 'reading'", postId);
    return this.db.run(`UPDATE posts SET status = 'pending', attempts = 0, next_attempt_at = 0 WHERE id = ? AND status <> 'pending'
      AND EXISTS (SELECT 1 FROM pieces WHERE post_id = posts.id AND state = 'new')`, postId) > 0;
  }
}

export class SharedSource implements Source {
  readonly site = 'LinkedIn';
  readonly pieces: Pieces; readonly telegram: Telegram;
  constructor(pieces: Pieces, telegram: Telegram) {
    this.pieces = pieces;
    this.telegram = telegram;
  }

  async open(post: Post): Promise<SourcePost> {
    const pieces = this.pieces.take(post.id);
    const text = pieces.flatMap((p) => (p.text ? [p.text] : [])).join('\n\n');
    const media = pieces.flatMap((p): MediaItem[] => (p.kind === 'text' || !p.file_id ? [] : [{
      type: p.kind, url: p.file_id, ...(p.mime_type && { mimeType: p.mime_type }), ...(p.duration_ms && { durationMs: p.duration_ms }) }]));
    return { text, links: [], media, missingMedia: 0, ...(post.author && { author: post.author }),
      title: post.title ?? (text.replace(/\s+/g, ' ').slice(0, 100) || 'LinkedIn post'), ...(pieces.length === 0 && { nothingToRead: LINK_ONLY }) };
  }
  download(item: MediaItem): Promise<Response> {
    return this.telegram.download(item.url);
  }
  rejected(post: Post): void {
    this.pieces.dropUnreadable(post.id);
  }
  finished(post: Post): boolean {
    return this.pieces.requeueIfMoreArrived(post.id);
  }
}
