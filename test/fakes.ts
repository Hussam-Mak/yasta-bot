import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { createChat, type ServerChat } from '@xdevplatform/chat-xdk-server';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { hmacBase64 } from '../src/crypto.ts';

export const BOT_ID = '9000';
export const ADMIN = 'admin-secret-for-tests';
const CLIENT_SECRET = 'x-client-secret';

export const listen = (server: Server, port = 0) => new Promise<string>((resolve) => server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}
export async function until<T>(check: () => T | undefined | false, what: string, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const snakeKeys = (pk: any, version: string) => ({
  public_key_version: version, public_key: pk.publicKey, signing_public_key: pk.signingPublicKey, identity_public_key_signature: pk.identityPublicKeySignature });

/** Stands in for api.x.com and Gemini. Records what the app sends. */
export async function startFakes() {
  const state = {
    posts: new Map<string, any>(), publicKeys: new Map<string, any[]>(), legacyReplies: [] as { to: string; text: string }[],
    chatSends: [] as { conversation: string; body: any }[], keyChanges: [] as any[], nextKeyVersion: '1700000000000', keyHistory: new Map<string, string[]>(), requestKeys: new Map<string, string[]>(), accepted: [] as string[], subscriptions: [] as any[], webhooks: [] as any[],
    geminiCalls: [] as any[], uploads: 0, deletedUploads: 0, refreshes: 0, failPosts: 0, failKeys: 0, rejectPlainChat: false, rejectPostDialect: false, geminiStatus: 200, geminiModels: [] as string[], geminiBusy: '', username: 'testbot', video: Buffer.from('fake-video'),
  };
  let base = '';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const raw = await readBody(req);
    const body = () => JSON.parse(raw.toString());
    const send = (value: unknown, status = 200, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
    const path = url.pathname;
    let m: RegExpMatchArray | null;
    if (path === '/2/oauth2/token') {
      const form = new URLSearchParams(raw.toString());
      if (form.get('grant_type') === 'refresh_token') state.refreshes += 1;
      return send({ access_token: `access-${state.refreshes}`, refresh_token: `refresh-${state.refreshes}`, expires_in: 7200 });
    }
    if (path === '/2/users/me') return send({ data: { id: BOT_ID, username: state.username } });
    if ((m = path.match(/^\/2\/users\/(\d+)\/public_keys$/))) {
      if (state.failKeys > 0) { state.failKeys -= 1; return send({ title: 'slow down' }, 429); }
      if (req.method === 'GET') return send({ data: state.publicKeys.get(m[1]!) ?? [] });
      state.publicKeys.set(m[1]!, [...(state.publicKeys.get(m[1]!) ?? []), { ...body().public_key, public_key_version: state.nextKeyVersion }]);
      return send({ data: { public_key_version: state.nextKeyVersion } });
    }
    if (path === '/2/webhooks') {
      if (req.method === 'GET') return send({ data: state.webhooks });
      const check = await (await fetch(`${body().url}?crc_token=${'a'.repeat(48)}&nonce=n`)).json() as any;
      if (check.response_token !== `sha256=${hmacBase64(CLIENT_SECRET, 'a'.repeat(48))}`) return send({ title: 'CrcValidationFailed' }, 400);
      state.webhooks.push({ id: '77', url: body().url, valid: true });
      return send({ data: state.webhooks[0] });
    }
    if (path === '/2/activity/subscriptions') {
      if (req.method === 'POST') state.subscriptions.push(body());
      return send({ data: state.subscriptions });
    }
    if ((m = path.match(/^\/2\/tweets\/(\d+)$/))) {
      if (state.failPosts > 0) { state.failPosts -= 1; return send({ title: 'busy' }, 503); }
      if (state.rejectPostDialect && url.searchParams.has('post.fields')) return send({ title: 'Invalid Request' }, 400);
      return send(state.posts.get(m[1]!) ?? { errors: [{ title: 'Not Found Error' }] });
    }
    if ((m = path.match(/^\/2\/dm_conversations\/with\/(\d+)\/messages$/))) { state.legacyReplies.push({ to: m[1]!, text: body().text }); return send({ data: {} }, 201); }
    if ((m = path.match(/^\/2\/chat\/message_requests\/(\d+)\/accept$/))) { state.accepted.push(m[1]!); return send({ data: { accepted: true } }); }
    if ((m = path.match(/^\/2\/chat\/conversations\/([\d-]+)\/events$/))) return send({ data: [], meta: { conversation_key_events: state.keyHistory.get(m[1]!) ?? [] } });
    if (path === '/2/chat/message_requests') return send({ data: [...state.requestKeys].map(([conversation_id, conversation_key_events]) => ({ conversation_id, conversation_key_events })) });
    if ((m = path.match(/^\/2\/chat\/conversations\/([\d-]+)\/keys$/))) { state.keyChanges.push(body()); return send({ data: {} }); }
    if ((m = path.match(/^\/2\/chat\/conversations\/([\d-]+)\/messages$/))) {
      if (state.rejectPlainChat && body().content) return send({ type: 'encryption-required' }, 400);
      state.chatSends.push({ conversation: m[1]!, body: body() });
      return send({ data: {} }, 201);
    }
    if (path === '/media/video.mp4') { res.writeHead(200, { 'content-type': 'video/mp4' }); return void res.end(state.video); }
    if (path === '/upload/v1beta/files') return send({}, 200, { 'x-goog-upload-url': `${base}/upload-target` });
    if (path === '/upload-target') { state.uploads += 1; return send({ file: { name: 'files/abc', uri: `${base}/files/abc`, state: 'ACTIVE' } }); }
    if (path === '/v1beta/files/abc' && req.method === 'DELETE') { state.deletedUploads += 1; return send({}); }
    if (path.includes(':generateContent')) {
      const model = /models\/([^:]+):/.exec(path)![1]!;
      state.geminiModels.push(model);
      state.geminiCalls.push(body());
      if (model === state.geminiBusy) return send({ error: 'high demand' }, 503);
      if (state.geminiStatus !== 200) return send({ error: 'nope' }, state.geminiStatus);
      return send({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
        title: 'Three front-end sites', summary: 'A video showing three design sites.', transcript: 'Check out these three websites.', on_screen: 'https://example-design.dev' }) }] } }] });
    }
    send({ title: `fake X has no ${req.method} ${path}` }, 404);
  });
  base = await listen(server);
  return { base, state, close: () => { server.closeAllConnections(); server.close(); } };
}

export async function startApp(overrides: Record<string, string> = {}) {
  const fakes = await startFakes();
  const probe = createServer();
  const url = await listen(probe);
  await new Promise((r) => probe.close(r));
  const config = loadConfig({
    PUBLIC_URL: url, DB_PATH: ':memory:', APP_SECRET: 's'.repeat(32), ADMIN_SECRET: ADMIN, BOT_HANDLE: '@testbot',
    X_CLIENT_ID: 'cid', X_CLIENT_SECRET: CLIENT_SECRET, X_BEARER_TOKEN: 'app-bearer', X_API_BASE: fakes.base,
    GEMINI_API_KEY: 'g-key', GEMINI_BASE: fakes.base, ...overrides,
  });
  const app = createApp(config, { allowMedia: (u) => u.startsWith(fakes.base) });
  const http = createServer(app.server);
  await listen(http, Number(new URL(url).port));

  const deliver = (event: object, secret = CLIENT_SECRET) => {
    const raw = JSON.stringify({ data: { event_uuid: randomUUID(), ...event } });
    return fetch(`${url}/webhooks/x`, { method: 'POST', body: raw, headers: { 'x-twitter-webhooks-signature-oauth2': `sha256=${hmacBase64(secret, raw)}` } });
  };
  const dm = (from: string, text: string, urls: string[] = []) => deliver({ event_type: 'dm.received', payload: { direct_message_events: [{
    type: 'message_create', id: randomUUID(), message_create: { sender_id: from, message_data: { text, entities: { urls: urls.map((expanded_url) => ({ expanded_url })) } } } }] } });
  /** Goes through the real admin pages, as the owner would. */
  const connectBot = async (extra: Record<string, string> = {}) => {
    const login = await fetch(`${url}/admin`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ secret: ADMIN, ...extra }) });
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const res = await fetch(`${url}/admin/callback?state=${state}&code=abc`);
    return { status: res.status, html: await res.text() };
  };
  const close = () => { app.worker.stop(); http.closeAllConnections(); http.close(); fakes.close(); };
  return { url, config, app, x: fakes.state, fakeBase: fakes.base, deliver, dm, connectBot, close };
}
export type TestApp = Awaited<ReturnType<typeof startApp>>;

export const codeIn = (text: string) => text.match(/[A-Z0-9]{4}-[A-Z0-9]{4}/)![0];

/** A person with their own real X Chat keys. */
export async function chatUser(t: TestApp, userId: string): Promise<ServerChat> {
  const version = '1600000000000';
  const chat = await createChat({ resolvePublicKeys: (ids) => Object.fromEntries(ids.map((id) => [id, t.x.publicKeys.get(id) ?? []])) });
  t.x.publicKeys.set(userId, [snakeKeys(chat.generateKeypairs().publicKey, version)]);
  chat.setIdentity({ userId, signingKeyVersion: version });
  return chat;
}
