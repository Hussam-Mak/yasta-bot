import type { BashaConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { LINK_CODE_MINUTES, type Library, type SaveResult } from '../library.ts';
import { EventQueue } from '../queue.ts';
import { findPosts, isOtherLinkedIn, withoutLinks, type LinkedInPost } from './links.ts';
import type { NewPiece, Pieces } from './pieces.ts';
import { attachmentIn, MAX_FILE_BYTES, Update, type Telegram, type TelegramMessage } from './telegram.ts';

const PLATFORM = 'linkedin';
const FOLLOW_UP_MS = 30 * 60_000; // how long a screenshot or text still belongs to the last post
const NOTE_CHARS = 280; // longer text sent with a link is the post itself, not a note
const MIN_TEXT_CHARS = 40; // shorter text on its own is probably chat
const MAX_NOTE_CHARS = 1000;
const FULL = 'That post already has 10 pieces, which is the most I can read together.';
const HOW_TO_READ = "I can't open LinkedIn posts myself, so send me one of these next and I'll read it:\n• a screenshot (or several)\n• the post's text\n• a screen recording, if it's a video";

/** Turns Telegram messages into saved LinkedIn posts, and answers commands. */
export class BashaIntake {
  readonly config: BashaConfig; readonly db: Db; readonly library: Library; readonly telegram: Telegram; readonly pieces: Pieces;
  readonly onSaved: () => void;
  readonly queue: EventQueue;

  constructor(deps: { config: BashaConfig; db: Db; library: Library; telegram: Telegram; pieces: Pieces; onSaved: () => void }) {
    ({ config: this.config, db: this.db, library: this.library, telegram: this.telegram, pieces: this.pieces, onSaved: this.onSaved } = deps);
    this.queue = new EventQueue(this.db, (body) => this.#handle(body));
  }

  /** Returns false when the message isn't in a form this understands. */
  accept(rawBody: string): boolean {
    const parsed = Update.safeParse(JSON.parse(rawBody));
    if (!parsed.success) return false;
    const { update_id: id, message } = parsed.data;
    // One-to-one chats only: in a group, everyone would see the person's code.
    if (message?.from && !message.from.is_bot && message.chat.type === 'private') this.queue.add(String(id), JSON.stringify(parsed.data));
    return true;
  }

  async #handle(body: unknown): Promise<void> {
    const message = Update.parse(body).message!;
    const person = String(message.from!.id);
    const answer = this.#answer(person, message);
    console.log(`Basha: message handled, ${answer ? 'replying' : 'no reply needed'}.`);
    if (!answer) return;
    const spent = this.library.spend('reply', new Date().toISOString().slice(0, 10), `telegram:${person}`, { perUser: this.config.DAILY_REPLIES_PER_USER, total: this.config.DAILY_REPLIES_TOTAL });
    if (spent !== 'ok') return console.warn(`Basha: reply not sent, ${spent} reached for today.`);
    try {
      await this.telegram.send(message.chat.id, answer);
    } catch (error) {
      // Whatever was sent is already saved, and handling it again could reply twice.
      console.error('Basha could not reply:', (error as Error).message);
    }
  }

  #answer(person: string, message: TelegramMessage): string | undefined {
    const { id: userId, isNew } = this.library.ensureUser('telegram', person);
    const text = message.text ?? message.caption ?? '';
    const urls = [...(message.entities ?? []), ...(message.caption_entities ?? [])].flatMap((e) => (e.url ? [e.url] : []));
    const posts = findPosts(text, urls);
    const attachment = attachmentIn(message);
    if (posts.length === 0 && !attachment) {
      const command = this.#command(userId, isNew, text);
      if (command) return command;
    }
    const problem = attachment === 'unsupported' ? "I can't read that kind of file. Send a picture, a video, a voice note or a PDF."
      : attachment && attachment.bytes > MAX_FILE_BYTES ? "That file is over 20 MB, which is the most Telegram lets me open. Try a shorter recording or a screenshot." : undefined;
    const file = problem || attachment === 'unsupported' ? undefined : attachment;
    const words = withoutLinks(text);
    if (posts.length > 0) return this.#savePosts(userId, message, posts, words, file, problem);
    if (problem) return problem;
    return this.#addToPost(userId, isNew, message, words, file, isOtherLinkedIn(text, urls));
  }

  #savePosts(userId: number, message: TelegramMessage, posts: LinkedInPost[], words: string, file: NewPiece | undefined, problem: string | undefined): string {
    if (message.media_group_id) this.#seenAlbum(userId, `album:${message.media_group_id}`); // its other pictures need no reply
    const isPostText = words.length > NOTE_CHARS;
    const note = words && !isPostText ? words.slice(0, MAX_NOTE_CHARS) : null;
    const results = posts.map((post) => this.#save(userId, post, note));
    const refused = this.#refusal(results);
    if (refused) return refused;
    const target = this.library.findByExternalId(userId, PLATFORM, posts.at(-1)!.id)!;
    this.library.touch(target);
    const added = [...(isPostText ? [{ kind: 'text' as const, text: words }] : []), ...(file ? [file] : [])].map((piece) => this.pieces.add(target, piece));
    this.onSaved();
    const saved = results.includes('saved') ? 'Saved ✓' : 'You already saved that one ✓';
    const next = problem ?? (added.length === 0 ? HOW_TO_READ : added.some(Boolean) ? "I'm reading it now." : FULL);
    return this.#withConnect(userId, `${saved}\n\n${next}`);
  }

  /** A screenshot, recording or text on its own: it belongs to the post sent just before, or is a new save. */
  #addToPost(userId: number, isNew: boolean, message: TelegramMessage, words: string, file: NewPiece | undefined, otherLink: boolean): string | undefined {
    const album = message.media_group_id && `album:${message.media_group_id}`;
    const continuing = album ? this.library.findByExternalId(userId, PLATFORM, album) : undefined;
    const pieces: NewPiece[] = [...(file ? [file] : []), ...(words.length >= MIN_TEXT_CHARS || (file && words) ? [{ kind: 'text' as const, text: words }] : [])];
    if (pieces.length === 0) {
      if (otherLink) return "That's a LinkedIn link, but not to a post. Open the post, tap Send, then Share via, and pick Telegram.";
      return isNew ? this.#welcome(userId) : this.#help();
    }
    const recent = continuing ?? this.library.latestSince(userId, Date.now() - FOLLOW_UP_MS);
    let target = recent;
    if (target === undefined) {
      const externalId = album ?? `message:${message.message_id}`;
      const refused = this.#refusal([this.#save(userId, { id: externalId, link: '' }, null)]);
      if (refused) return refused;
      target = this.library.findByExternalId(userId, PLATFORM, externalId)!;
    }
    const added = pieces.map((piece) => this.pieces.add(target, piece));
    this.onSaved();
    if (!added.some(Boolean)) return FULL;
    if (album && added.some(Boolean) && this.#seenAlbum(userId, album)) return undefined; // one reply per album
    return this.#withConnect(userId, recent === undefined ? "Saved ✓ I'm reading it now. Next time send the LinkedIn link first, so Claude can link back to the post." : "Added to your last post ✓ I'm reading it now.");
  }

  /** True from the second picture of an album onwards. */
  #seenAlbum(userId: number, album: string): boolean {
    return this.db.run('INSERT OR IGNORE INTO events (id, body, received_at) VALUES (?, NULL, ?)', `${userId}:${album}`, Date.now()) === 0;
  }

  #save(userId: number, post: LinkedInPost, note: string | null): SaveResult {
    const result = this.library.save(userId, { platform: PLATFORM, externalId: post.id, link: post.link, note });
    if (result === 'saved') this.library.describe(userId, PLATFORM, post.id, { author: post.author ?? null, title: post.title ?? null });
    return result;
  }
  #refusal(results: SaveResult[]): string | undefined {
    if (results.includes('user_limit')) return `You've reached this month's limit of ${this.config.MONTHLY_SAVES_PER_USER} saves. It resets on the 1st.`;
    if (results.includes('total_limit')) return `${this.config.APP_NAME} is full for this month, so that wasn't saved. Please try again on the 1st.`;
    return undefined;
  }

  #command(userId: number, isNew: boolean, text: string): string | undefined {
    const words = text.trim().toLowerCase().replace(/^\//, '').replace(/@\w+$/, '').replace(/_/g, ' ').replace(/[.!]+$/, '');
    if (words === 'start' || words.startsWith('start ')) return this.#welcome(userId);
    switch (words) {
      case 'connect': case 'code': case 'link': return this.#connect(userId);
      case 'help': return isNew ? this.#welcome(userId) : this.#help();
      case 'disconnect':
        this.library.disconnect(userId);
        return 'Disconnected. Nothing can read your saves until you connect again. Your saves are kept.';
      case 'delete everything':
        this.library.deleteUser(userId);
        return 'Done. All your saves, tags and connections have been deleted.';
      default: return undefined;
    }
  }

  #withConnect(userId: number, answer: string): string {
    return this.library.isConnected(userId) ? answer : `${answer}\n\n${this.#connect(userId)}`;
  }
  /** Telegram copies anything in <code> when it is tapped. */
  #connect(userId: number): string {
    return `<b>To let Claude read your saves:</b>\n1. In Claude, open Settings &gt; Connectors and add a custom connector with this link (tap to copy):\n<code>${this.config.PUBLIC_URL}/mcp</code>\n`
      + `2. When it asks, enter this code:\n<code>${this.library.createLinkCode(userId)}</code>\n\n`
      + `The code works once and expires in ${LINK_CODE_MINUTES} minutes. Don't share it: whoever uses it can read your saves. Need a new one? Send /connect.`;
  }
  #welcome(userId: number): string {
    return this.#withConnect(userId, `Ahlan ya basha! Send me LinkedIn posts, then ask Claude about them later.\n\n${this.#steps()}`);
  }
  #help(): string {
    return `${this.#steps()}\n\n/connect - get a code for Claude\n/disconnect - stop Claude reading your saves\n/delete_everything - erase all your data\n\nPrivacy: ${this.config.PUBLIC_URL}/privacy`;
  }
  #steps(): string {
    return `<b>To save a post:</b>\n1. In the LinkedIn app, tap Send, then Share via, then Telegram, and pick me. Or paste the link here.\n2. ${HOW_TO_READ}`;
  }
}
