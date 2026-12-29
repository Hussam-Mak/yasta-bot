import { randomUUID } from 'node:crypto';
import { createChat, type Event, type ServerChat } from '@xdevplatform/chat-xdk-server';
import { XApiError, type XClient } from './client.ts';
import type { IncomingMessage } from './extract.ts';

interface BotKeys { blob: string; version: string }
interface ConversationKeys { [version: string]: string }

const KEYS_SECRET = 'x.chat-keys';
const conversationSecret = (id: string) => `x.conversation.${id.replaceAll(':', '-')}`;
const restId = (id: unknown) => String(id).replaceAll(':', '-');
const latest = (versions: string[]) => versions.toSorted((a, b) => (BigInt(a) < BigInt(b) ? 1 : -1))[0];
const newest = (keys: ConversationKeys) => latest(Object.keys(keys));

/** The message was locked to chat keys this server never had, so it can't ever be read. */
export class LockedMessage extends Error {}

/** Reads and writes X's encrypted DMs. Keys are kept encrypted in the database so restarts don't lose them. */
export class EncryptedChat {
  readonly x: XClient;
  #session: Promise<ServerChat> | undefined;
  constructor(x: XClient) {
    this.x = x;
  }

  get ready(): boolean {
    return this.x.db.getSecret(KEYS_SECRET) !== undefined;
  }

  #publicKeys = async (userIds: string[]) => {
    const entries = await Promise.all(userIds.map(async (id) =>
      [id, (await this.x.request(`/2/users/${id}/public_keys`, { what: 'read chat keys' })).data ?? []] as const));
    return Object.fromEntries(entries);
  };

  async #registeredVersions(): Promise<string[]> {
    const me = this.x.bot!.userId;
    return (await this.#publicKeys([me]))[me]!.map((k: any) => String(k.public_key_version));
  }

  /** Registers keys for the bot. Keys made elsewhere (such as with a passcode in X's app) are replaced only when the owner asks. */
  async setUp({ replace = false } = {}): Promise<'ready' | 'already' | 'keys_elsewhere'> {
    const me = this.x.bot!.userId;
    const registered = await this.#registeredVersions();
    const mine = this.x.db.getSecret<BotKeys>(KEYS_SECRET);
    if (mine && latest(registered) === mine.version) return 'already';
    if (registered.length > 0 && !replace) return 'keys_elsewhere';
    if (mine) this.x.db.setSecret(`${KEYS_SECRET}.${mine.version}`, mine);
    const chat = await createChat();
    const pk = chat.generateKeypairs().publicKey;
    const blob = chat.exportKeys();
    const pending: BotKeys = { blob: Buffer.from(blob).toString('base64'), version: '' };
    blob.fill(0);
    chat.free();
    const res = await this.x.request(`/2/users/${me}/public_keys`, {
      method: 'POST', what: 'register chat keys',
      body: { public_key: {
        identity_public_key_signature: pk.identityPublicKeySignature, public_key: pk.publicKey,
        public_key_fingerprint: pk.publicKeyFingerprint, registration_method: pk.registrationMethod,
        signing_public_key: pk.signingPublicKey, signing_public_key_signature: pk.signingPublicKeySignature } },
    });
    this.x.db.setSecret(KEYS_SECRET, { ...pending, version: String(res.data.public_key_version) } satisfies BotKeys);
    this.#session = undefined;
    return 'ready';
  }

  #open(): Promise<ServerChat> {
    this.#session ??= (async () => {
      const keys = this.x.db.getSecret<BotKeys>(KEYS_SECRET);
      if (!keys) throw new Error('Encrypted chat is not set up for this bot.');
      const chat = await createChat({ resolvePublicKeys: this.#publicKeys });
      const blob = new Uint8Array(Buffer.from(keys.blob, 'base64'));
      chat.importKeys({ keys: blob, signingKeyVersion: keys.version });
      blob.fill(0);
      chat.setIdentity({ userId: this.x.bot!.userId, signingKeyVersion: keys.version });
      return chat;
    })().catch((error) => { this.#session = undefined; throw error; });
    return this.#session;
  }

  #storedKeys(conversationId: string): ConversationKeys {
    return this.x.db.getSecret<ConversationKeys>(conversationSecret(conversationId)) ?? {};
  }
  #storeKeys(conversationId: string, keys: { [version: string]: Uint8Array }): void {
    const added = Object.fromEntries(Object.entries(keys).map(([v, k]) => [v, Buffer.from(k).toString('base64')]));
    this.x.db.setSecret(conversationSecret(conversationId), { ...this.#storedKeys(conversationId), ...added });
  }

  /** Opens the conversation keys that were sealed for this bot. */
  async unwrapKeys(events: string[]): Promise<{ [version: string]: Uint8Array }> {
    const result = await (await this.#open()).decryptEventsAsync({ events });
    const sealed = Object.keys(result.undecryptableKeyChanges ?? {}).length;
    const unverified = Object.keys(result.unverifiedKeyChanges ?? {}).length;
    if (sealed || unverified) console.warn(`Of ${events.length} chat key event(s), ${sealed} were not sealed for this bot's keys and ${unverified} had an unverified signature.`);
    return result.conversationKeys.keys;
  }

  /** X only sometimes sends a conversation's key along with a message, so look it up when it is missing. */
  async #fetchKeys(conversationId: string, version: string): Promise<void> {
    const sources: [string, (raw: any) => string[]][] = [
      [`/2/chat/conversations/${conversationId}/events?max_results=100`, (raw) => raw.meta?.conversation_key_events ?? []],
      ...['you_may_know', 'low_quality'].map((inbox): [string, (raw: any) => string[]] => [`/2/chat/message_requests?max_results=50&inbox_type=${inbox}`,
        (raw) => (raw.data ?? []).filter((r: any) => restId(r.conversation_id) === conversationId).flatMap((r: any) => r.conversation_key_events ?? [])]),
    ];
    const tried: string[] = [];
    let found = 0;
    for (const [path, keyEvents] of sources) {
      try {
        const events = keyEvents(await this.x.request(path, { what: 'look up chat keys' }));
        tried.push(`${path.split('?')[0]}: ${events.length} key event(s)`);
        found += events.length;
        if (events.length > 0) this.#storeKeys(conversationId, await this.unwrapKeys(events));
      } catch (error) {
        tried.push(`${path.split('?')[0]}: ${(error as Error).message}`);
      }
      if (this.#storedKeys(conversationId)[version]) return;
    }
    const mine = this.x.db.getSecret<BotKeys>(KEYS_SECRET)?.version;
    const listed = await this.#registeredVersions();
    if (found > 0 && mine === latest(listed)) throw new LockedMessage(`This chat was locked to older bot keys (needs ${version}).`);
    throw new Error(`No key for this chat yet (needs ${version}). ${tried.join('; ')}. The bot's own key is ${mine}; X lists ${listed.join(', ') || 'none'}.`);
  }

  /** Returns the message, or undefined for events that aren't messages. */
  async read(payload: any): Promise<IncomingMessage | undefined> {
    const chat = await this.#open();
    const conversationId = restId(payload.conversation_id);
    chat.addPublicKeys(await this.#publicKeys([String(payload.sender_id)]));
    if (payload.conversation_key_change_event) {
      this.#storeKeys(conversationId, await this.unwrapKeys([payload.conversation_key_change_event]));
    }
    const version = payload.conversation_key_version && String(payload.conversation_key_version);
    if (version && !this.#storedKeys(conversationId)[version]) await this.#fetchKeys(conversationId, version);
    const conversationKeys = Object.fromEntries(Object.entries(this.#storedKeys(conversationId))
      .map(([version, key]) => [version, new Uint8Array(Buffer.from(key, 'base64'))]));
    return toMessage(chat.decryptEvent({ eventB64: payload.encoded_event, conversationKeys }));
  }

  async accept(senderId: string): Promise<void> {
    try {
      await this.x.request(`/2/chat/message_requests/${senderId}/accept`, { method: 'POST', what: 'accept the message request' });
    } catch (error) {
      if (!(error instanceof XApiError && error.status === 404)) throw error; // 404: already accepted
    }
  }

  async send(peerId: string, conversationId: string, text: string): Promise<void> {
    const rest = restId(conversationId);
    const stored = this.#storedKeys(rest);
    if (!newest(stored)) {
      try {
        await this.x.request(`/2/chat/conversations/${rest}/messages`, {
          method: 'POST', what: 'reply', body: { message_id: randomUUID(), content: { message: { text } } } });
        return;
      } catch (error) {
        if (!(error instanceof XApiError && error.permanent)) throw error;
        await this.#startEncryption(peerId, rest); // the person's chat only takes encrypted messages
      }
    }
    const keys = this.#storedKeys(rest);
    const version = newest(keys)!;
    const chat = await this.#open();
    const message = chat.encryptMessage({
      conversationId: rest.replace('-', ':'), text,
      conversationKey: new Uint8Array(Buffer.from(keys[version]!, 'base64')), conversationKeyVersion: version,
    });
    await this.x.request(`/2/chat/conversations/${message.restConversationId}/messages`, { method: 'POST', what: 'reply', body: message.requestBody });
  }

  /** True once this server holds a newer key for the chat than the one a locked message used. */
  hasKeyAfter(conversationId: string, lockedVersion: string): boolean {
    const current = newest(this.#storedKeys(restId(conversationId)));
    return current !== undefined && BigInt(current) > BigInt(lockedVersion);
  }
  /** Gives the chat a new key this server holds. */
  async restart(peerId: string, conversationId: string): Promise<void> {
    await this.#startEncryption(peerId, restId(conversationId));
  }

  async #startEncryption(peerId: string, rest: string): Promise<void> {
    const chat = await this.#open();
    const change = await chat.prepareConversationKeyChangeAsync({ memberIds: [peerId, this.x.bot!.userId] });
    await this.x.request(`/2/chat/conversations/${change.restConversationId}/keys`, { method: 'POST', what: 'start an encrypted chat', body: change.requestBody });
    this.#storeKeys(rest, { [change.conversationKeyVersion]: change.conversationKey });
  }
}

export function toMessage(event: Event): IncomingMessage | undefined {
  if (event.type !== 'message' || event.content?.contentType !== 'text' || !event.senderId) return undefined;
  const attachments = [...(event.attachments ?? []), ...((event.content.attachments ?? []) as any[])];
  return {
    senderId: event.senderId,
    text: event.content.text ?? '',
    urls: attachments.flatMap((a) => [a.url, a.postUrl]).filter((u) => typeof u === 'string'),
    postIds: attachments.map((a) => a.restId).filter((id) => typeof id === 'string' && id !== ''),
  };
}
