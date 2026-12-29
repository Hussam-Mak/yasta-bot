import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createBasha } from '../src/basha/app.ts';
import { findPosts, isOtherLinkedIn, withoutLinks } from '../src/basha/links.ts';
import { attachmentIn } from '../src/basha/telegram.ts';
import { loadBashaConfig } from '../src/config.ts';
import { connect, mcp } from './claude.ts';
import { codeIn, listen, startFakes, until } from './fakes.ts';

const TOKEN = `123456789:${'A'.repeat(35)}`;
const LINK = 'https://www.linkedin.com/posts/sara-ali_three-tips-for-hiring-activity-7054425663348363266-iH3M';
const LONG = 'Hiring is broken. '.repeat(20);

/** Stands in for Telegram. */
async function startTelegram() {
  const state = { sent: [] as { chat_id: number; text: string }[], calls: new Map<string, any>(), downloads: [] as string[], username: 'basha_test_bot', refuseSends: false };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const send = (result: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(status === 200 ? { ok: true, result } : { ok: false, description: result })); };
    const file = req.url!.match(/^\/file\/bot[^/]+\/(.+)$/);
    if (file) { state.downloads.push(file[1]!); res.writeHead(200, { 'content-type': 'application/octet-stream' }); return void res.end(`bytes of ${file[1]}`); }
    const method = req.url!.split('/').at(-1)!;
    state.calls.set(method, body);
    if (!req.url!.startsWith(`/bot${TOKEN}/`)) return send('Unauthorized', 401);
    if (method === 'getMe') return send({ username: state.username });
    if (method === 'getFile') return body.file_id === 'gone' ? send('file is gone', 400) : send({ file_path: `photos/${body.file_id}` });
    if (method === 'sendMessage') {
      if (state.refuseSends) return send('bot was blocked by the user', 403);
      state.sent.push(body);
    }
    send(true);
  });
  const base = await listen(server);
  return { base, state, close: () => { server.closeAllConnections(); server.close(); } };
}

async function withBasha(work: (t: Awaited<ReturnType<typeof start>>) => Promise<void>, overrides: Record<string, string> = {}) {
  const t = await start(overrides);
  try { await work(t); } finally { t.close(); }
}
async function start(overrides: Record<string, string>) {
  const [telegram, gemini] = await Promise.all([startTelegram(), startFakes()]);
  const probe = createServer();
  const url = await listen(probe);
  await new Promise((r) => probe.close(r));
  const config = loadBashaConfig({ APP_SECRET: 's'.repeat(32), GEMINI_API_KEY: 'g-key', GEMINI_BASE: gemini.base, BASHA_PUBLIC_URL: url, BASHA_DB_PATH: ':memory:',
    BASHA_BOT_HANDLE: '@basha_test_bot', BASHA_TELEGRAM_TOKEN: TOKEN, BASHA_TELEGRAM_API_BASE: telegram.base, ...overrides })!;
  const app = createBasha(config);
  const http = createServer(app.server);
  await listen(http, Number(new URL(url).port));
  let next = 1;
  const deliver = (body: object, secret = app.telegram.webhookSecret) => fetch(`${url}/webhooks/telegram`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-telegram-bot-api-secret-token': secret } });
  /** Sends a message and returns the bot's reply, if any. */
  const say = async (from: number, message: object | string, chat: object = { id: from, type: 'private' }): Promise<string | undefined> => {
    const before = telegram.state.sent.length;
    const id = next++;
    const res = await deliver({ update_id: id, message: { message_id: id, from: { id: from, is_bot: false }, chat, ...(typeof message === 'string' ? { text: message } : message) } });
    assert.equal(res.status, 200);
    await app.intake.queue.drain();
    return telegram.state.sent.slice(before).at(-1)?.text;
  };
  /** Skips the short wait before a post is read. */
  const read = async (id: number) => {
    app.db.run("UPDATE posts SET next_attempt_at = 0 WHERE status = 'pending' AND attempts = 0");
    app.worker.kick();
    return until(() => { const p = app.db.get<any>('SELECT * FROM posts WHERE id = ?', id); return p?.status !== 'pending' && p; }, 'the post to be read');
  };
  const close = () => { app.worker.stop(); http.closeAllConnections(); http.close(); telegram.close(); gemini.close(); };
  return { app, url, config, telegram: telegram.state, gemini: gemini.state, deliver, say, read, close };
}
const photo = (id: string, extra: object = {}) => ({ photo: [{ file_id: 'small' }, { file_id: id, file_size: 1000 }], ...extra });

test('recognises LinkedIn post links in every style, and drops tracking', () => {
  const [post] = findPosts(`Look: ${LINK}?utm_source=share&rcm=SECRET.`);
  assert.deepEqual(post, { id: 'activity:7054425663348363266', link: LINK, author: 'sara-ali', title: 'Three tips for hiring' });
  const same = findPosts('https://www.linkedin.com/feed/update/urn:li:activity:7054425663348363266/ https://linkedin.com/feed/update/urn%3Ali%3Aactivity%3A7054425663348363266?x=1', [LINK]);
  assert.deepEqual(same.map((p) => p.id), ['activity:7054425663348363266'], 'one post, however it was linked');
  assert.equal(findPosts('https://www.linkedin.com/pulse/why-i-quit-sara/')[0]!.title, 'Why i quit sara');
  assert.equal(findPosts('(https://lnkd.in/p/dAbC123)')[0]!.link, 'https://lnkd.in/p/dAbC123');
  assert.deepEqual(findPosts('https://evil-linkedin.com/posts/a_b-activity-7054425663348363266-x https://www.linkedin.com/in/sara'), []);
  assert.ok(isOtherLinkedIn('https://www.linkedin.com/in/sara'));
  assert.equal(withoutLinks(`a  b ${LINK}\n c`), 'a b\nc');
  assert.ok(findPosts('https://www.linkedin.com/posts/%E0%A4%A-activity-7054425663348363266-x').length === 1, 'a broken address does not crash');
});

test('reads pictures, videos, sound and PDFs, and refuses other files', () => {
  const base = { message_id: 1, chat: { id: 1, type: 'private' } };
  const file = (mime_type?: string) => ({ file_id: 'f', ...(mime_type && { mime_type }) });
  const kind = (m: object) => { const a = attachmentIn({ ...base, ...m }); return typeof a === 'object' ? `${a.kind} ${a.mimeType}` : a; };
  assert.equal(kind({ photo: [file(), file()] }), 'photo image/jpeg');
  assert.equal(kind({ video: { ...file('video/quicktime'), duration: 5 } }), 'video video/quicktime');
  assert.equal(kind({ voice: file() }), 'audio audio/ogg');
  assert.equal(kind({ document: file('application/pdf') }), 'document application/pdf');
  assert.equal(kind({ document: file('image/png') }), 'photo image/png');
  assert.equal(kind({ document: file('application/zip') }), 'unsupported');
  assert.equal(kind({ text: 'hi' }), undefined);
});

test('link, then a screenshot, then Claude reads it; nobody else can', () => withBasha(async (t) => {
  assert.equal(await t.app.telegram.setUp(), '@basha_test_bot is receiving messages.');
  const hook = t.telegram.calls.get('setWebhook');
  assert.deepEqual([hook.url, hook.secret_token, hook.max_connections], [`${t.url}/webhooks/telegram`, t.app.telegram.webhookSecret, 1]);
  assert.match(t.app.telegram.webhookSecret, /^[A-Za-z0-9]{30,}$/);

  assert.match((await t.say(7, '/start'))!, /Ahlan ya basha/);
  const saved = (await t.say(7, `for my interviews ${LINK}?utm_source=x`))!;
  assert.match(saved, /Saved ✓[\s\S]*screenshot/);
  assert.match(saved, new RegExp(`<code>${t.url}/mcp</code>`));
  const linkOnly = await t.read(1);
  assert.deepEqual([linkOnly.status, linkOnly.title, linkOnly.author, linkOnly.note], ['partial', 'Three tips for hiring', 'sara-ali', 'for my interviews']);
  assert.match(linkOnly.problem, /doesn't let bots open posts/);
  assert.equal(t.gemini.geminiCalls.length, 0, 'nothing to read costs nothing');

  const added = (await t.say(7, photo('shot1')))!;
  assert.match(added, /Added to your last post/);
  const full = await t.read(1);
  assert.deepEqual([full.status, full.problem, full.on_screen, full.link], ['ready', null, 'https://example-design.dev', LINK]);
  const parts = t.gemini.geminiCalls[0].contents[0].parts;
  assert.deepEqual([parts[0].inlineData.mimeType, Buffer.from(parts[0].inlineData.data, 'base64').toString()], ['image/jpeg', 'bytes of photos/shot1']);
  assert.match(t.gemini.geminiCalls[0].systemInstruction.parts[0].text, /saved LinkedIn post[\s\S]*screenshots of the LinkedIn post/);

  const signIn = await connect(t, codeIn(added));
  const { client, call } = await mcp(t, signIn.tokens.access_token);
  assert.match(client.getInstructions()!, /LinkedIn posts/);
  const { posts } = await call('list_saved_posts');
  assert.deepEqual([posts.length, posts[0].link, posts[0].summary], [1, LINK, 'A video showing three design sites.']);
  assert.doesNotMatch((await t.say(7, LINK))!, /<code>/, 'no more codes once connected');

  const other = (await t.say(8, '/connect'))!;
  const stranger = await mcp(t, (await connect(t, codeIn(other))).tokens.access_token);
  assert.equal((await stranger.call('list_saved_posts')).posts.length, 0);
  assert.match((await stranger.call('get_saved_post', { id: 1 })).error, /No saved post/);

  assert.match((await t.say(7, '/disconnect'))!, /Disconnected/);
  await assert.rejects(call('list_tags'));
  assert.match((await t.say(7, '/delete_everything@basha_test_bot'))!, /have been deleted/);
  assert.equal(t.app.db.get<any>('SELECT (SELECT COUNT(*) FROM posts) + (SELECT COUNT(*) FROM pieces) AS n').n, 0);
}));

test('text sent with or after a link becomes the post; albums are read together with one reply', () => withBasha(async (t) => {
  await t.say(7, `${LONG}\n${LINK}`);
  const post = await t.read(1);
  assert.equal(post.text, LONG.trim());
  assert.equal(post.note, null);

  assert.match((await t.say(9, photo('a1', { media_group_id: 'g1', caption: `my note ${LINK}` })))!, /reading it now/);
  assert.equal(await t.say(9, photo('a2', { media_group_id: 'g1' })), undefined);
  await t.read(2);
  assert.deepEqual(t.telegram.downloads.slice(-2), ['photos/a1', 'photos/a2']);

  assert.match((await t.say(10, photo('b1', { media_group_id: 'g2' })))!, /send the LinkedIn link first/);
  assert.equal(await t.say(10, photo('b2', { media_group_id: 'g2' })), undefined);
  assert.equal(t.app.db.get<any>('SELECT COUNT(*) AS n FROM posts p JOIN users u ON u.id = p.user_id WHERE u.external_id = \'10\'').n, 1);

  // Sharing an older post again makes it the one a screenshot belongs to.
  const second = 'https://www.linkedin.com/feed/update/urn:li:activity:7054425663348363299';
  await t.say(7, second);
  t.app.db.run('UPDATE posts SET saved_at = saved_at - 1000');
  assert.match((await t.say(7, LINK))!, /already saved/);
  await t.say(7, photo('late'));
  assert.equal(t.app.db.get<any>("SELECT post_id FROM pieces WHERE file_id = 'late'").post_id, 1);
}));

test('something sent while a post is being read is read too', () => withBasha(async (t) => {
  await t.say(7, LINK);
  await t.say(7, photo('first'));
  const post = t.app.library.claimNext(60_000, Date.now() + 10_000)!;
  t.app.worker.source.open(post);
  await t.say(7, photo('second'));
  assert.equal(t.app.db.get<any>('SELECT attempts FROM posts WHERE id = 1').attempts, 1, 'not started twice');
  t.app.library.finish(1, { status: 'ready' });
  assert.equal(t.app.worker.source.finished!(post), true);
  await t.read(1);
  assert.deepEqual(t.telegram.downloads, ['photos/first', 'photos/second']);
  assert.equal(t.app.worker.source.finished!(post), false);
}));

test('explains what it cannot use, and keeps the link when a file fails', () => withBasha(async (t) => {
  assert.match((await t.say(7, 'hello'))!, /Ahlan/);
  assert.match((await t.say(7, 'thanks'))!, /To save a post/);
  assert.match((await t.say(7, 'https://www.linkedin.com/in/sara'))!, /not to a post/);
  assert.match((await t.say(7, { document: { file_id: 'z', mime_type: 'application/zip' } }))!, /can't read that kind/);
  assert.match((await t.say(7, { video: { file_id: 'big', file_size: 21 * 1024 * 1024 } }))!, /over 20 MB/);
  assert.match((await t.say(7, { video: { file_id: 'big', file_size: 21 * 1024 * 1024 }, caption: LINK }))!, /Saved ✓[\s\S]*over 20 MB/);
  await t.read(1);
  await t.say(7, photo('gone'));
  const post = await t.read(1);
  assert.deepEqual([post.status, post.link], ['partial', LINK]);
  for (let i = 0; i < 9; i += 1) await t.say(7, photo(`p${i}`));
  assert.match((await t.say(7, photo('p9')))!, /Added/, 'the file that failed no longer counts');
  assert.match((await t.say(7, photo('p10')))!, /already has 10/);
  assert.match((await t.say(7, photo('p11', { caption: LINK })))!, /already has 10/);
}));

test('a file that cannot be read never loses what was read before', () => withBasha(async (t) => {
  await t.say(7, LINK);
  await t.say(7, photo('good'));
  assert.equal((await t.read(1)).summary, 'A video showing three design sites.');
  t.gemini.geminiStatus = 400;
  await t.say(7, photo('bad'));
  const after = await t.read(1);
  assert.deepEqual([after.status, after.summary], ['partial', 'A video showing three design sites.']);
  t.gemini.geminiStatus = 200;
  await t.say(7, photo('better'));
  assert.equal((await t.read(1)).status, 'ready');
  assert.deepEqual(t.telegram.downloads.slice(-2), ['photos/good', 'photos/better'], 'the bad file is not tried again');
}));

test('ignores groups, bots, repeats and forged calls, and survives being blocked', () => withBasha(async (t) => {
  assert.equal(await t.say(7, LINK, { id: -5, type: 'group' }), undefined);
  const message = { message_id: 1, from: { id: 7, is_bot: false }, chat: { id: 7, type: 'private' }, text: '/connect' };
  assert.equal((await t.deliver({ update_id: 900, message }, 'wrong')).status, 401);
  assert.equal((await t.deliver({ update_id: 'odd' })).status, 200);
  await t.deliver({ update_id: 901, message: { ...message, from: { id: 5, is_bot: true } } });
  await t.app.intake.queue.drain();
  assert.equal(t.telegram.sent.length, 0);
  for (let i = 0; i < 2; i += 1) await t.deliver({ update_id: 902, message });
  await t.app.intake.queue.drain();
  assert.equal(t.telegram.sent.length, 1);
  t.telegram.refuseSends = true;
  assert.equal(await t.say(7, LINK), undefined);
  assert.equal(t.app.library.totals().saves, 1);
}));

test('keeps to its limits', () => withBasha(async (t) => {
  await t.say(7, LINK);
  assert.match((await t.say(7, 'https://lnkd.in/p/other'))!, /this month's limit of 1/);
  assert.match((await t.say(8, photo('x')))!, /full for this month/);
  assert.equal(await t.say(7, '/help'), undefined, 'over the daily replies');
}, { BASHA_MONTHLY_SAVES_PER_USER: '1', BASHA_MONTHLY_SAVES_TOTAL: '1', BASHA_DAILY_REPLIES_PER_USER: '2' }));

test('stays off without a token, checks its settings, and never shows the token', () => withBasha(async (t) => {
  assert.equal(loadBashaConfig({}), undefined);
  assert.throws(() => loadBashaConfig({ BASHA_TELEGRAM_TOKEN: 'secret-but-wrong' }), (e: Error) => /BASHA_TELEGRAM_TOKEN/.test(e.message) && !/secret-but-wrong/.test(e.message));
  assert.equal(t.config.PORT, 8788);
  const live = loadBashaConfig({ DB_PATH: '/data/inbox.db', APP_SECRET: 's'.repeat(32), BASHA_PUBLIC_URL: 'https://b.example', BASHA_BOT_HANDLE: 'b_bot', BASHA_TELEGRAM_TOKEN: TOKEN })!;
  assert.match(live.DB_PATH, /^[\\/]data[\\/]basha\.db$/, 'kept on the disk that survives updates');
  t.telegram.username = 'someone_else_bot';
  await assert.rejects(t.app.telegram.setUp(), /belongs to @someone_else_bot/);
  assert.deepEqual(await (await fetch(`${t.url}/health`)).json(), { ok: true, bot_connected: false });
  const [home, privacy] = await Promise.all(['/', '/privacy'].map(async (path) => (await fetch(t.url + path)).text()));
  assert.match(home!, /t\.me\/basha_test_bot/);
  assert.match(privacy!, /never opens LinkedIn/);
  assert.equal((await fetch(`${t.url}/admin`)).status, 404);
  t.telegram.refuseSends = true;
  await assert.rejects(t.app.telegram.send(1, 'x'), (e: Error) => /blocked/.test(e.message) && !e.message.includes(TOKEN));
}));
