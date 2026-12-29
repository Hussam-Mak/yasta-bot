import type { Config } from '../config.ts';
import { sha256 } from '../crypto.ts';
import type { Db } from '../db.ts';
import type { Library } from '../library.ts';
import { LINK_CODE_MINUTES } from '../library.ts';
import { EventQueue } from '../queue.ts';
import { LockedMessage, type EncryptedChat } from './chat.ts';
import type { XClient } from './client.ts';
import { findPostIds, noteFrom, type IncomingMessage } from './extract.ts';

const DUPLICATE_WINDOW_MS = 20_000; // X can deliver a message request through both of its DM systems
const PLATFORM = 'x';

type Reply = (text: string) => Promise<void>;

/** Turns DMs into saved posts, and answers commands. */
export class Intake {
  readonly config: Config; readonly db: Db; readonly library: Library; readonly x: XClient; readonly chat: EncryptedChat;
  readonly onSaved: () => void;
  readonly #recent = new Map<string, number>();
  readonly queue: EventQueue;

  constructor(deps: { config: Config; db: Db; library: Library; x: XClient; chat: EncryptedChat; onSaved: () => void }) {
    ({ config: this.config, db: this.db, library: this.library, x: this.x, chat: this.chat, onSaved: this.onSaved } = deps);
    this.queue = new EventQueue(this.db, (body) => this.#handle(body.data));
  }

  /** Stores the event before answering X, so a crash can't lose a message. */
  accept(rawBody: string): void {
    const data = JSON.parse(rawBody)?.data;
    if (data?.event_type !== 'dm.received' && data?.event_type !== 'chat.received') return;
    this.queue.add(String(data.event_uuid ?? sha256(rawBody)), rawBody);
  }
  drain(): Promise<void> {
    return this.queue.drain();
  }

  async #handle(data: any): Promise<void> {
    const payload = data.payload ?? {};
    if (data.event_type === 'chat.received') {
      const senderId = String(payload.sender_id);
      const members = String(payload.conversation_id).split(/[-:]/);
      // One-to-one chats only: in a group, everyone would see the person's code.
      if (members.length !== 2 || !members.includes(senderId) || !members.includes(this.x.bot!.userId)) return;
      const message = await this.chat.read(payload).catch((error) => {
        if (error instanceof LockedMessage) return this.#restartChat(senderId, payload);
        throw error;
      });
      if (!message || message.senderId !== senderId) return console.log('DM ignored: not a text message or shared post.');
      return this.#respond(message, async (text) => {
        if (payload.is_message_request) await this.chat.accept(senderId);
        await this.chat.send(senderId, String(payload.conversation_id), text);
      });
    }
    for (const event of payload.direct_message_events ?? []) {
      if (event.type !== 'message_create') continue;
      const { sender_id: senderId, message_data: body = {} } = event.message_create ?? {};
      await this.#respond({
        senderId: String(senderId), text: body.text ?? '',
        urls: (body.entities?.urls ?? []).map((u: any) => u.expanded_url ?? u.url).filter(Boolean),
        postIds: (event.referenced_posts ?? event.referenced_tweets ?? body.referenced_posts ?? body.referenced_tweets ?? []).map((r: any) => String(r.id)),
      }, async (text) => {
        await this.x.request(`/2/dm_conversations/with/${senderId}/messages`, { method: 'POST', what: 'reply', body: { text } });
      });
    }
  }

  /** The message can't be read, but the next one can be once the chat has a new key. */
  async #restartChat(senderId: string, payload: any): Promise<undefined> {
    if (this.chat.hasKeyAfter(payload.conversation_id, String(payload.conversation_key_version)) || !this.#maySpendReply(senderId)) return;
    if (payload.is_message_request) await this.chat.accept(senderId);
    await this.chat.restart(senderId, payload.conversation_id);
    await this.chat.send(senderId, String(payload.conversation_id), "Sorry, I couldn't open that message. Please send it again and I'll save it.");
  }

  #maySpendReply(senderId: string): boolean {
    const spent = this.library.spend('reply', new Date().toISOString().slice(0, 10), `${PLATFORM}:${senderId}`,
      { perUser: this.config.DAILY_REPLIES_PER_USER, total: this.config.DAILY_REPLIES_TOTAL });
    if (spent !== 'ok') console.warn(`Reply not sent: ${spent} reached for today.`);
    return spent === 'ok';
  }

  #seenJustNow(message: IncomingMessage, postIds: string[]): boolean {
    const now = Date.now();
    for (const [key, at] of this.#recent) if (now - at > DUPLICATE_WINDOW_MS) this.#recent.delete(key);
    const key = sha256(JSON.stringify([message.senderId, noteFrom(message.text), postIds]));
    if (this.#recent.has(key)) return true;
    this.#recent.set(key, now);
    return false;
  }

  async #respond(message: IncomingMessage, reply: Reply): Promise<void> {
    if (!/^\d{1,19}$/.test(message.senderId) || message.senderId === this.x.bot?.userId) return;
    const postIds = await findPostIds(message, (url) => this.x.expandShortUrl(url));
    if (this.#seenJustNow(message, postIds)) return console.log('DM ignored: same message as a moment ago.');
    const answer = this.#answer(message, postIds);
    console.log(`DM handled: ${postIds.length} post(s), ${answer ? 'replying' : 'no reply needed'}.`);
    if (!answer) return;
    if (!this.#maySpendReply(message.senderId)) return;
    try {
      await reply(answer);
      console.log('DM reply accepted by X.');
    } catch (error) {
      // The post is already saved, and retrying the whole message could send several replies.
      console.error('Could not reply to a DM:', (error as Error).message);
    }
  }

  #answer(message: IncomingMessage, postIds: string[]): string | undefined {
    const { id: userId, isNew } = this.library.ensureUser(PLATFORM, message.senderId);
    if (postIds.length > 0) return this.#save(userId, isNew, postIds, noteFrom(message.text));
    switch (message.text.trim().toLowerCase().replace(/[.!]+$/, '')) {
      case 'connect': case 'code': case 'link': return this.#connectText(userId);
      case 'disconnect':
        this.library.disconnect(userId);
        return 'Disconnected. Nothing can read your saves until you connect again. Your saves are kept.';
      case 'delete everything':
        this.library.deleteUser(userId);
        return 'Done. All your saves, tags and connections have been deleted.';
      default: return isNew ? `Hey! Share any X post to me and Claude will be able to read it.\n\n${this.#connectText(userId)}` : this.#helpText();
    }
  }

  #save(userId: number, isNew: boolean, postIds: string[], note: string | null): string | undefined {
    const results = postIds.map((externalId) => this.library.save(userId, {
      platform: PLATFORM, externalId, link: `https://x.com/i/status/${externalId}`, note }));
    if (results.includes('saved')) this.onSaved();
    if (results.includes('user_limit')) return `You've reached this month's limit of ${this.config.MONTHLY_SAVES_PER_USER} saves. It resets on the 1st.`;
    if (results.includes('total_limit')) return `${this.config.APP_NAME} is full for this month, so that post wasn't saved. Please try again on the 1st.`;
    const done = results.includes('saved') ? 'Saved ✓' : 'You already saved that one ✓';
    if (isNew || !this.library.isConnected(userId)) return `${done}\n\n${this.#connectText(userId)}`;
    return this.config.ACK_EVERY_SAVE ? done : undefined; // every reply costs money
  }

  #connectText(userId: number): string {
    return `To let Claude read what you send me:\n1. In Claude, open Settings > Connectors and add a custom connector with this link:\n\n${this.config.PUBLIC_URL}/mcp\n\n`
      + `Check that it starts with https:// after you paste it, because X can leave that part out. If it's missing, type it in front.\n`
      + `2. When it asks, enter this code: ${this.library.createLinkCode(userId)}\n\n`
      + `The code works once and expires in ${LINK_CODE_MINUTES} minutes. Don't share it: whoever uses it can read your saves. Need a new one? Send "connect".`;
  }

  #helpText(): string {
    return 'Share an X post to me to save it. Add a note in the same message if you like.\n\n'
      + '"connect" - get a code for Claude\n"disconnect" - stop Claude reading your saves\n"delete everything" - erase all your data\n\n'
      + `Privacy: ${this.config.PUBLIC_URL}/privacy`;
  }
}
