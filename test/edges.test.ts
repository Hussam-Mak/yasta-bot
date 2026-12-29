import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { decrypt, encrypt } from '../src/crypto.ts';
import { PostUnavailable } from '../src/source.ts';
import { isXMedia } from '../src/x/source.ts';
import { findPostIds, noteFrom } from '../src/x/extract.ts';
import { parsePost, pickVariant } from '../src/x/posts.ts';
import { ADMIN, BOT_ID, chatUser, codeIn, startApp, until } from './fakes.ts';

const simple = (id: string) => ({ data: { id, author_id: '5', text: `Post ${id}` }, includes: { users: [{ id: '5', username: 'maker' }] } });
const rows = (t: any) => t.app.db.all('SELECT * FROM posts ORDER BY id');

async function withApp(overrides: Record<string, string>, work: (t: Awaited<ReturnType<typeof startApp>>) => Promise<void>) {
  const t = await startApp(overrides);
  try { await t.connectBot(); await work(t); } finally { t.close(); }
}

test('finds posts in every link style, and expands t.co only when needed', async () => {
  const base = { senderId: '1', text: '', urls: [], postIds: [] };
  const none = async () => undefined;
  assert.deepEqual(await findPostIds({ ...base, text: 'a https://twitter.com/a/status/1?s=20 https://x.com/i/web/status/2 https://mobile.x.com/b/status/1' }, none), ['1', '2']);
  assert.deepEqual(await findPostIds({ ...base, text: 'https://t.co/zz' }, async () => 'https://x.com/a/status/9'), ['9']);
  assert.deepEqual(await findPostIds({ ...base, text: 'https://notx.com/a/status/9', postIds: ['abc'] }, none), []);
  assert.equal(noteFrom('  use   this https://t.co/zz '), 'use this');
  assert.equal(noteFrom('https://t.co/zz'), null);
});

test('reads quoted posts, picks a sensible video size and notices missing media', () => {
  const post = parsePost({ data: { id: '1', author_id: 'a', text: 'look', referenced_posts: [{ id: '2', type: 'quoted' }], attachments: { media_keys: ['gone'] } },
    includes: { users: [{ id: 'a', username: 'ann' }, { id: 'b', username: 'bob' }], posts: [{ id: '2', author_id: 'b', text: 'original' }] } });
  assert.equal(post.quoted, '@bob: original');
  assert.equal(post.missingMedia, 1);
  assert.throws(() => parsePost({ errors: [{}] }), PostUnavailable);
  const v = (bit_rate: number) => ({ content_type: 'video/mp4', bit_rate, url: String(bit_rate) });
  assert.equal(pickVariant([v(5_000_000), v(300_000), v(900_000)]), '900000');
  assert.equal(pickVariant([v(300_000)]), '300000');
});

test('only downloads from X, and encryption detects tampering', () => {
  assert.ok(isXMedia('https://video.twimg.com/a.mp4'));
  for (const bad of ['http://video.twimg.com/a', 'https://twimg.com.evil.com/a', 'https://169.254.169.254/']) assert.equal(isXMedia(bad), false);
  const sealed = encrypt('k', 'secret');
  assert.equal(decrypt('k', sealed), 'secret');
  assert.throws(() => decrypt('other', sealed));
  assert.throws(() => loadConfig({}), /APP_SECRET/);
});

test('retries when X is busy, supports the old field names, and reports deleted posts', () => withApp({}, async (t) => {
  t.x.rejectPostDialect = true;
  t.x.posts.set('1', simple('1'));
  await t.dm('7', 'https://x.com/a/status/1 https://x.com/a/status/404');
  await until(() => rows(t)[0]?.status === 'ready' && rows(t)[1]?.status === 'failed', 'both posts');
  assert.match(rows(t)[1].problem, /deleted/);
  t.x.failPosts = 1;
  t.x.posts.set('2', simple('2'));
  await t.dm('7', 'https://x.com/a/status/2');
  await until(() => rows(t)[2]?.attempts === 1 && rows(t)[2].next_attempt_at < Date.now() + 60_000, 'a retry to be booked');
  t.app.db.run('UPDATE posts SET next_attempt_at = 0');
  t.app.worker.kick();
  await until(() => rows(t)[2].status === 'ready', 'the retry');
}));

test('chat keys made elsewhere are replaced only when asked, then locked messages restart the chat once', () => withApp({}, async (t) => {
  const passcodeKeys = { ...t.x.publicKeys.get(BOT_ID)![0], public_key_version: '1800000000000' };
  t.x.publicKeys.get(BOT_ID)!.push(passcodeKeys);
  t.x.nextKeyVersion = '1900000000000';
  assert.match((await t.connectBot()).html, /WARNING: .*made elsewhere/);
  assert.equal(t.x.publicKeys.get(BOT_ID)!.length, 2);
  assert.match((await t.connectBot({ replace_chat_keys: 'yes' })).html, /Encrypted chat is ready/);
  assert.equal(t.x.publicKeys.get(BOT_ID)!.at(-1).public_key_version, '1900000000000');
  assert.match((await t.connectBot({ replace_chat_keys: 'yes' })).html, /Encrypted chat is ready/);
  assert.equal(t.x.publicKeys.get(BOT_ID)!.length, 3, 'keys that already work are kept');

  const user = await chatUser(t, '80');
  const change = await user.prepareConversationKeyChangeAsync({ memberIds: ['80', BOT_ID] });
  t.x.keyHistory.set(change.restConversationId, ['sealed-for-the-passcode-keys']);
  t.app.chat.unwrapKeys = async () => ({});
  const send = () => t.deliver({ event_type: 'chat.received', payload: { sender_id: '80', conversation_id: change.restConversationId, conversation_key_version: change.conversationKeyVersion, is_message_request: true,
    encoded_event: user.encryptMessage({ conversationId: change.conversationId, text: 'connect', conversationKey: change.conversationKey, conversationKeyVersion: change.conversationKeyVersion }).eventB64 } });
  await send();
  await until(() => t.x.chatSends.length === 1, 'a request to send it again');
  await send();
  await t.app.intake.drain();
  assert.deepEqual([t.x.chatSends.length, t.x.keyChanges.length, t.x.accepted], [1, 1, ['80']]);
}));

test('until Claude is connected, every save comes with a fresh code; afterwards saves are quiet', () => withApp({}, async (t) => {
  for (const id of ['1', '2', '3']) t.x.posts.set(id, simple(id));
  const share = async (id: string) => { await t.dm('7', `https://x.com/a/status/${id}`); await t.app.intake.drain(); };
  await share('1');
  await share('2');
  const texts = t.x.legacyReplies.map((r) => r.text);
  assert.equal(texts.length, 2);
  assert.notEqual(codeIn(texts[0]!), codeIn(texts[1]!));
  const userId = t.app.library.redeemLinkCode(codeIn(texts[1]!))!;
  t.app.db.run("INSERT INTO tokens (token_hash, kind, grant_id, client_id, user_id, resource, expires_at) VALUES ('h', 'refresh', 'g', 'c', ?, NULL, ?)", userId, Date.now() + 60_000);
  await share('3');
  assert.equal(t.x.legacyReplies.length, 2);
}));

test('the setup message gives the Claude link on its own line and warns that X hides the https:// part', () => withApp({}, async (t) => {
  await t.dm('8', 'connect');
  await t.app.intake.drain();
  const reply = t.x.legacyReplies.at(-1)!.text;
  assert.ok(reply.split('\n').includes(`${t.url}/mcp`), 'the link stands alone, so it copies cleanly');
  assert.match(reply, /starts with https:\/\//);
}));

test('counts the people who messaged the bot, without saying who they are', () => withApp({}, async (t) => {
  assert.deepEqual(t.app.library.totals(), { people: 0, newThisWeek: 0, connected: 0, saves: 0, repliedTo: 0 });
  t.x.posts.set('1', simple('1'));
  for (const [from, words] of [['701', 'hello'], ['701', 'connect'], ['702', 'https://x.com/a/status/1'], ['703', 'hi']] as const) await t.dm(from, words);
  await t.app.intake.drain();
  t.app.db.run('UPDATE users SET created_at = 0 WHERE external_id = ?', '703');
  const code = codeIn(t.x.legacyReplies.find((r) => /Saved/.test(r.text))!.text);
  const connect = "INSERT INTO tokens (token_hash, kind, grant_id, client_id, user_id, resource, expires_at) VALUES (?, 'refresh', 'g', 'c', ?, NULL, ?)";
  const userId = t.app.library.redeemLinkCode(code)!;
  for (const hash of ['h1', 'h2']) t.app.db.run(connect, hash, userId, Date.now() + 60_000);
  assert.deepEqual(t.app.library.totals(), { people: 3, newThisWeek: 2, connected: 1, saves: 1, repliedTo: 3 });
  await t.dm('701', 'delete everything');
  await t.app.intake.drain();
  assert.equal(t.app.library.totals().people, 2);
  assert.equal(t.app.library.totals().repliedTo, 3);
}));

test('restores message delivery on its own when X has lost it, and does nothing before the bot is connected', () => withApp({}, async (t) => {
  t.x.subscriptions.length = 0;
  t.x.webhooks.length = 0;
  assert.match((await t.app.setup.restoreDelivery()).join(' '), /registered.*dm\.received.*chat\.received/);
  assert.deepEqual([t.x.webhooks.length, t.x.subscriptions.length], [1, 2]);
  t.app.db.deleteSecret('x.tokens');
  assert.deepEqual(await t.app.setup.restoreDelivery(), []);
}));

test('uses the backup model when the main one is overloaded, but not when the request itself is bad', () => withApp({ GEMINI_MODEL: 'main', GEMINI_FALLBACK_MODEL: 'backup' }, async (t) => {
  t.x.geminiBusy = 'main';
  t.x.posts.set('1', simple('1'));
  await t.dm('7', 'https://x.com/a/status/1');
  await until(() => rows(t)[0]?.status === 'ready', 'the backup model');
  assert.deepEqual(t.x.geminiModels, ['main', 'backup']);
  assert.equal(rows(t)[0].attempts, 1);
  t.x.geminiBusy = '';
  t.x.geminiStatus = 400;
  t.x.posts.set('2', simple('2'));
  await t.dm('7', 'https://x.com/a/status/2');
  await until(() => rows(t)[1]?.status === 'partial', 'the refusal');
  assert.deepEqual(t.x.geminiModels, ['main', 'backup', 'main']);
}));

test('keeps the text when the video cannot be read, and uploads big videos', () => withApp({}, async (t) => {
  t.x.video = Buffer.alloc(16 * 1024 * 1024);
  const post = (id: string) => ({ ...simple(id), includes: { users: [], media: [{ media_key: 'm', type: 'video', variants: [{ content_type: 'video/mp4', bit_rate: 1, url: `${t.fakeBase}/media/video.mp4` }] }] } });
  t.x.posts.set('1', post('1'));
  await t.dm('7', 'https://x.com/a/status/1');
  await until(() => rows(t)[0]?.status === 'ready', 'the big video');
  assert.deepEqual([t.x.uploads, t.x.deletedUploads], [1, 1]);
  t.x.geminiStatus = 400;
  t.x.posts.set('2', post('2'));
  await t.dm('7', 'https://x.com/a/status/2');
  await until(() => rows(t)[1]?.status === 'partial', 'the fallback');
  assert.equal(rows(t)[1].text, 'Post 2');
}));

test('enforces limits, ignores repeats and erases everything on request', () => withApp({ MONTHLY_SAVES_PER_USER: '1', GEMINI_API_KEY: '' }, async (t) => {
  t.x.posts.set('1', simple('1'));
  await t.dm('7', 'https://x.com/a/status/1');
  await until(() => rows(t)[0]?.status === 'ready', 'text-only save');
  await t.dm('7', 'https://x.com/a/status/1');
  await t.dm('7', 'https://x.com/a/status/2');
  await until(() => t.x.legacyReplies.some((r) => /limit of 1/.test(r.text)), 'the limit message');
  assert.equal(rows(t).length, 1);
  await t.dm('7', 'hello?');
  await until(() => t.x.legacyReplies.some((r) => /disconnect/.test(r.text)), 'help');
  await t.dm('7', 'delete everything');
  await until(() => rows(t).length === 0, 'erasure');
  await t.dm('7', 'https://x.com/a/status/3');
  await t.app.intake.drain();
  assert.equal(rows(t).length, 0, 'deleting an account does not reset its limit');
  assert.equal(t.app.db.get<any>('SELECT COUNT(*) AS n FROM events WHERE body IS NOT NULL')!.n, 0, 'message contents are not kept');
}));

test('stops paying for replies once someone hits the daily cap', () => withApp({ DAILY_REPLIES_PER_USER: '2' }, async (t) => {
  for (const word of ['one', 'two', 'three', 'four']) await t.dm('7', word);
  await until(() => t.app.db.get<any>('SELECT COUNT(*) AS n FROM events WHERE body IS NULL')!.n === 4, 'all messages');
  assert.equal(t.x.legacyReplies.length, 2);
}));

test('gives up on a post that keeps crashing the server', () => withApp({}, async (t) => {
  const { id } = t.app.library.ensureUser('x', '7');
  t.app.library.save(id, { platform: 'x', externalId: '1', link: 'l', note: null });
  t.app.db.run('UPDATE posts SET attempts = 4');
  t.app.worker.kick();
  await until(() => rows(t)[0].status === 'failed', 'giving up');
  t.app.db.sweep();
}));

test('admin and sign-in pages refuse bad input', async () => {
  const t = await startApp();
  try {
    assert.equal((await fetch(`${t.url}/admin`, { method: 'POST', body: new URLSearchParams({ secret: 'no' }) })).status, 403);
    assert.equal((await fetch(`${t.url}/admin/callback?state=x&code=y`)).status, 400);
    assert.equal((await fetch(`${t.url}/link`, { method: 'POST', body: new URLSearchParams({ request: 'x', code: 'y' }) })).status, 400);
    const mcp = await fetch(`${t.url}/mcp`, { method: 'POST' });
    assert.equal(mcp.status, 401);
    assert.match(mcp.headers.get('www-authenticate')!, /resource_metadata/);
    t.x.username = 'someoneelse';
    assert.match((await t.connectBot()).html, /You signed in as @someoneelse/);
    assert.equal(t.app.x.bot, undefined);
    assert.equal((await fetch(`${t.url}/privacy`)).status, 200);
    assert.ok(ADMIN);
  } finally { t.close(); }
});
