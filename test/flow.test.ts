import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { connect, mcp } from './claude.ts';
import { BOT_ID, chatUser, codeIn, startApp, until, type TestApp } from './fakes.ts';

let t: TestApp;
before(async () => { t = await startApp(); });
after(() => t.close());

const videoPost = (id: string, base: string) => ({
  data: { id, author_id: '5', text: 'short…', note_post: { text: `The full long post ${id}` }, attachments: { media_keys: ['m1'] }, entities: { urls: [{ expanded_url: 'https://github.com/acme/tool' }] } },
  includes: { users: [{ id: '5', username: 'maker', name: 'Maker' }], media: [{ media_key: 'm1', type: 'video', duration_ms: 9000, variants: [{ content_type: 'video/mp4', bit_rate: 832000, url: `${base}/media/video.mp4` }] }] },
});

test('owner connects the bot: keys, webhook check and subscriptions', async () => {
  const { status, html } = await t.connectBot();
  assert.equal(status, 200, html);
  assert.match(html, /Encrypted chat is ready/);
  assert.doesNotMatch(html, /WARNING/);
  assert.deepEqual(t.x.subscriptions.map((s) => [s.event_type, s.webhook_id]), [['dm.received', '77'], ['chat.received', '77']]);
});

test('normal DM: share a video post, link Claude, read, tag, search, delete', async () => {
  t.x.posts.set('111', videoPost('111', t.fakeBase));
  await t.dm('42', 'try this for my site https://t.co/abc', ['https://x.com/maker/status/111']);
  const reply = await until(() => t.x.legacyReplies.find((r) => r.to === '42'), 'the welcome reply');
  assert.match(reply.text, /Saved ✓/);
  await until(() => t.app.library.list(1, { limit: 1 })[0]?.status === 'ready', 'the post to be read');

  const { tokens, exchange } = await connect(t, codeIn(reply.text));
  let { client, call } = await mcp(t, tokens.access_token);
  assert.equal((await client.listTools()).tools.length, 5);
  const { posts } = await call('list_saved_posts', { query: 'example-design' });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].note, 'try this for my site');
  const full = await call('get_saved_post', { id: posts[0].id });
  assert.equal(full.text, 'The full long post 111');
  assert.equal(full.author, '@maker');
  assert.equal(full.transcript, 'Check out these three websites.');
  assert.deepEqual(full.links, ['https://github.com/acme/tool']);
  assert.equal(t.x.geminiCalls[0].contents[0].parts[0].inlineData.data, Buffer.from('fake-video').toString('base64'));
  assert.deepEqual((await call('tag_post', { id: full.id, add: ['#Design'] })).tags, ['design']);
  assert.equal((await call('list_saved_posts', { tag: 'design' })).posts.length, 1);
  assert.equal((await call('list_saved_posts', { query: '100%' })).posts.length, 0);

  const renewed = await (await exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })).json() as any;
  assert.ok(renewed.access_token);
  assert.equal((await exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })).status, 400, 'an old refresh token stops working');
  await assert.rejects(call('list_tags'), 'reusing one cuts off the whole connection');
  await t.dm('42', 'connect');
  const again = await until(() => t.x.legacyReplies.filter((r) => r.to === '42')[1], 'a new code');
  ({ call } = await mcp(t, (await connect(t, codeIn(again.text))).tokens.access_token));

  await t.dm('43', 'https://x.com/maker/status/111');
  const other = await until(() => t.x.legacyReplies.find((r) => r.to === '43'), 'second person reply');
  const stranger = await mcp(t, (await connect(t, codeIn(other.text))).tokens.access_token);
  assert.match((await stranger.call('get_saved_post', { id: full.id })).error, /No saved post/);
  assert.match((await stranger.call('delete_saved_post', { id: full.id })).error, /No saved post/);
  assert.equal((await stranger.call('tag_post', { id: full.id, add: ['x'] })).error, 'No saved post with that id.');

  assert.deepEqual(await call('delete_saved_post', { id: full.id }), { deleted: full.id });
  await t.dm('42', 'Disconnect');
  await until(() => t.x.legacyReplies.some((r) => r.to === '42' && /Disconnected/.test(r.text)), 'disconnect');
  await assert.rejects(call('list_tags'));
});

test('encrypted DM: a shared post attachment is read, and the reply is sent encrypted', async () => {
  const user = await chatUser(t, '50');
  const change = await user.prepareConversationKeyChangeAsync({ memberIds: ['50', BOT_ID] });
  const sent = user.encryptMessage({ conversationId: change.conversationId, text: 'for later',
    conversationKey: change.conversationKey, conversationKeyVersion: change.conversationKeyVersion, attachments: [{ attachment_type: 'post', rest_id: '222' }] });
  t.x.posts.set('222', videoPost('222', t.fakeBase));
  // X delivers our own key-change event alongside the message; here the stored key plays that part.
  t.app.db.setSecret(`x.conversation.${change.restConversationId}`, { [change.conversationKeyVersion]: Buffer.from(change.conversationKey).toString('base64') });
  await t.deliver({ event_type: 'chat.received', payload: { sender_id: '50', conversation_id: change.restConversationId, encoded_event: sent.eventB64 } });
  const out = await until(() => t.x.chatSends.find((s) => s.conversation === change.restConversationId), 'an encrypted reply');
  assert.ok(out.body.encoded_message_create_event);
  assert.doesNotMatch(JSON.stringify(out.body), /Saved/);
  const row = t.app.db.get<any>("SELECT p.* FROM posts p JOIN users u ON u.id = p.user_id WHERE u.external_id = '50'");
  assert.equal(row.external_id, '222');
  assert.equal(row.note, 'for later');
});

test('encrypted DM without its key: the key is fetched from the chat history, or from the message request', async () => {
  const keys = new Map<string, Record<string, Uint8Array>>(); // only X's servers can build real key events, so unwrapping them is stood in for
  t.app.chat.unwrapKeys = async (events) => Object.assign({}, ...events.map((e) => keys.get(e)));
  for (const [id, source] of [['51', t.x.keyHistory], ['52', t.x.requestKeys]] as const) {
    const user = await chatUser(t, id);
    const change = await user.prepareConversationKeyChangeAsync({ memberIds: [id, BOT_ID] });
    const sent = user.encryptMessage({ conversationId: change.conversationId, text: 'connect',
      conversationKey: change.conversationKey, conversationKeyVersion: change.conversationKeyVersion });
    source.set(change.restConversationId, [`key-event-${id}`]);
    keys.set(`key-event-${id}`, { [change.conversationKeyVersion]: change.conversationKey });
    await t.deliver({ event_type: 'chat.received', payload: { sender_id: id, conversation_id: change.restConversationId, conversation_key_version: change.conversationKeyVersion, encoded_event: sent.eventB64 } });
    await until(() => t.x.chatSends.find((s) => s.conversation === change.restConversationId), `a reply to ${id}`);
  }
});

test('replying starts an encrypted chat when X requires it, and message requests can be accepted', async () => {
  t.x.rejectPlainChat = true;
  const user = await chatUser(t, '60');
  const change = await user.prepareConversationKeyChangeAsync({ memberIds: ['60', BOT_ID] });
  await t.app.chat.send('60', change.restConversationId, 'hello');
  assert.equal(t.x.keyChanges.length, 1);
  assert.ok(t.x.chatSends.at(-1)!.body.encoded_message_create_event);
  t.x.rejectPlainChat = false;
  await t.app.chat.accept('60');
  assert.deepEqual(t.x.accepted, ['60']);
});

test('encrypted DMs: groups and mismatched senders are ignored, and an X outage does not lose messages', async () => {
  const user = await chatUser(t, '70');
  const change = await user.prepareConversationKeyChangeAsync({ memberIds: ['70', BOT_ID] });
  t.app.db.setSecret(`x.conversation.${change.restConversationId}`, { [change.conversationKeyVersion]: Buffer.from(change.conversationKey).toString('base64') });
  const event = () => user.encryptMessage({ conversationId: change.conversationId, text: 'connect', conversationKey: change.conversationKey, conversationKeyVersion: change.conversationKeyVersion }).eventB64;
  const sentBefore = t.x.chatSends.length;
  await t.deliver({ event_type: 'chat.received', payload: { sender_id: '70', conversation_id: 'g123', encoded_event: event() } });
  await t.deliver({ event_type: 'chat.received', payload: { sender_id: '71', conversation_id: `71-${BOT_ID}`, encoded_event: event() } });
  await t.app.intake.drain();
  assert.equal(t.x.chatSends.length, sentBefore);
  t.x.failKeys = 1;
  await t.deliver({ event_type: 'chat.received', payload: { sender_id: '70', conversation_id: change.restConversationId, encoded_event: event() } });
  await t.app.intake.drain();
  assert.equal(t.x.chatSends.length, sentBefore);
  t.app.db.run('UPDATE events SET next_attempt_at = 0');
  await t.app.intake.drain();
  assert.equal(t.x.chatSends.length, sentBefore + 1);
});

test('only known apps can register, so nobody can pose as Claude', async () => {
  const register = async (uri: string) => (await fetch(`${t.url}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [uri] }) })).status;
  for (const bad of ['https://evil.example/cb', 'evilapp://claude.ai/cb', 'http://claude.ai/cb', 'https://claude.ai@evil.example/cb', 'https://claude.ai.evil.example/cb']) assert.equal(await register(bad), 400, bad);
  assert.equal(await register('https://claude.ai/api/mcp/auth_callback'), 201);
  assert.equal(await register('http://localhost:3118/callback'), 201);
});

test('forged webhook calls are refused', async () => {
  const res = await t.deliver({ event_type: 'dm.received', payload: {} }, 'wrong-secret');
  assert.equal(res.status, 401);
});
