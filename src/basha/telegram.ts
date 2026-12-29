import { z } from 'zod';
import type { BashaConfig } from '../config.ts';
import { hmacBase64 } from '../crypto.ts';

/** The most a bot may download, set by Telegram. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

const File = z.object({ file_id: z.string(), file_size: z.number().optional(), mime_type: z.string().optional(), duration: z.number().optional() });
const Entity = z.object({ url: z.string().optional() });
const Message = z.object({
  message_id: z.number(), from: z.object({ id: z.number(), is_bot: z.boolean() }).optional(), chat: z.object({ id: z.number(), type: z.string() }),
  text: z.string().optional(), caption: z.string().optional(), entities: z.array(Entity).optional(), caption_entities: z.array(Entity).optional(),
  media_group_id: z.string().optional(),
  photo: z.array(File).optional(), video: File.optional(), animation: File.optional(), video_note: File.optional(), voice: File.optional(), audio: File.optional(), document: File.optional(),
});
export const Update = z.object({ update_id: z.number(), message: Message.optional() });
export type TelegramMessage = z.infer<typeof Message>;

export interface Attachment { kind: 'photo' | 'video' | 'audio' | 'document'; fileId: string; mimeType: string; bytes: number; durationMs?: number }

const DOCUMENT_KINDS: [RegExp, Attachment['kind']][] = [[/^image\/(?:png|jpeg|webp|heic|heif)$/, 'photo'], [/^video\//, 'video'], [/^audio\//, 'audio'], [/^application\/pdf$/, 'document']];

/** The file in a message, or "unsupported" when it is a kind that can't be read. */
export function attachmentIn(m: TelegramMessage): Attachment | 'unsupported' | undefined {
  const make = (kind: Attachment['kind'], file: z.infer<typeof File>, mimeType: string): Attachment =>
    ({ kind, fileId: file.file_id, mimeType: file.mime_type ?? mimeType, bytes: file.file_size ?? 0, ...(file.duration && { durationMs: file.duration * 1000 }) });
  if (m.photo?.length) return make('photo', m.photo.at(-1)!, 'image/jpeg'); // sizes run from small to large
  const video = m.video ?? m.animation ?? m.video_note;
  if (video) return make('video', video, 'video/mp4');
  const sound = m.voice ?? m.audio;
  if (sound) return make('audio', sound, 'audio/ogg');
  if (!m.document) return undefined;
  const kind = DOCUMENT_KINDS.find(([type]) => type.test(m.document!.mime_type ?? ''))?.[1];
  return kind ? make(kind, m.document, '') : 'unsupported';
}

export class TelegramError extends Error {
  readonly permanent: boolean;
  constructor(message: string, permanent: boolean) {
    super(message);
    this.permanent = permanent;
  }
}

export class Telegram {
  readonly config: BashaConfig;
  /** Telegram sends this back with every message, which proves the message is from Telegram. */
  readonly webhookSecret: string;
  ready = false;
  constructor(config: BashaConfig) {
    this.config = config;
    this.webhookSecret = hmacBase64(config.APP_SECRET, `basha-webhook:${config.TELEGRAM_TOKEN}`).replace(/[^A-Za-z0-9]/g, '');
  }

  /** The token is part of the address, so addresses must never appear in errors or logs. */
  async #call<T>(method: string, body: object): Promise<T> {
    const res = await fetch(`${this.config.TELEGRAM_API_BASE}/bot${this.config.TELEGRAM_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    const answer = await res.json().catch(() => ({})) as { ok?: boolean; result?: T; description?: string };
    if (!answer.ok) throw new TelegramError(`Telegram refused ${method} (${res.status}): ${answer.description ?? 'no reason given'}`, [400, 403, 404].includes(res.status));
    return answer.result as T;
  }

  /** `html` must already be escaped. */
  async send(chatId: number, html: string): Promise<void> {
    await this.#call('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
  }

  async download(fileId: string): Promise<Response> {
    const file = await this.#call<{ file_path?: string }>('getFile', { file_id: fileId });
    if (!file.file_path) throw new TelegramError('Telegram did not return the file.', false);
    return fetch(`${this.config.TELEGRAM_API_BASE}/file/bot${this.config.TELEGRAM_TOKEN}/${file.file_path}`, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
  }

  /** Points Telegram at this server and sets the bot's menu. Safe to repeat on every start. */
  async setUp(): Promise<string> {
    const me = await this.#call<{ username: string }>('getMe', {});
    if (me.username.toLowerCase() !== this.config.BOT_HANDLE.toLowerCase()) {
      throw new TelegramError(`The token belongs to @${me.username}, but BASHA_BOT_HANDLE is @${this.config.BOT_HANDLE}.`, true);
    }
    await this.#call('setMyCommands', { commands: [
      { command: 'connect', description: 'Get a code for Claude' }, { command: 'help', description: 'How to save a post' },
      { command: 'disconnect', description: 'Stop Claude reading your saves' }, { command: 'delete_everything', description: 'Erase all your data' }] });
    await this.#call('setMyDescription', { description: 'Send me LinkedIn posts and ask Claude about them later. Share a post from LinkedIn, then add a screenshot, its text or a screen recording so I can read it.' });
    // One at a time keeps the pictures of an album, and the link before them, in order.
    await this.#call('setWebhook', { url: `${this.config.PUBLIC_URL}/webhooks/telegram`, secret_token: this.webhookSecret, allowed_updates: ['message'], max_connections: 1 });
    this.ready = true;
    return `@${me.username} is receiving messages.`;
  }
}
