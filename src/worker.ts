import type { Analyzer, MediaFile } from './analyze.ts';
import type { Library, Post, PostContent } from './library.ts';
import { isPermanent, PostUnavailable, type MediaItem, type Source, type SourcePost } from './source.ts';

const MAX_ATTEMPTS = 4;
const LEASE_MS = 30 * 60_000; // includes waiting for the media turn
const CONCURRENCY = 2;
const POLL_MS = 15_000;
const MAX_POST_BYTES = 80 * 1024 * 1024; // all of a post's media together, held in memory
const MAX_VIDEO_MS = 15 * 60_000;
const MAX_MEDIA = 8;

let mediaTurn: Promise<unknown> = Promise.resolve();
/** All bots share one small server, so only one post's media is held in memory at a time. */
function takeMediaTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = mediaTurn.then(work);
  mediaTurn = mine.catch(() => undefined);
  return mine;
}

export class Worker {
  readonly library: Library; readonly source: Source; readonly analyzer: Analyzer;
  #active = 0;
  #timer: NodeJS.Timeout | undefined;

  constructor(deps: { library: Library; source: Source; analyzer: Analyzer }) {
    ({ library: this.library, source: this.source, analyzer: this.analyzer } = deps);
  }

  start(): void {
    this.#timer = setInterval(() => this.kick(), POLL_MS);
    this.kick();
  }
  stop(): void {
    clearInterval(this.#timer);
  }
  kick(): void {
    while (this.#active < CONCURRENCY) {
      const post = this.library.claimNext(LEASE_MS);
      if (!post) return;
      this.#active += 1;
      void this.#process(post).catch((error) => console.error(`Post ${post.id} hit an unexpected error:`, error))
        .finally(() => { this.#active -= 1; this.kick(); });
    }
  }

  async #process(post: Post): Promise<void> {
    await this.#readPost(post);
    if (this.source.finished?.(post)) this.kick();
  }

  async #readPost(post: Post): Promise<void> {
    if (post.attempts > MAX_ATTEMPTS) { // earlier tries ended in a crash, so stop trying
      return this.library.finish(post.id, { status: 'failed', problem: 'This post could not be processed. Only the link is saved.' });
    }
    let fetched: SourcePost | undefined;
    try {
      fetched = await this.source.open(post);
      const opened = fetched;
      this.library.finish(post.id, await (opened.media.length > 0 ? takeMediaTurn(() => this.#read(opened)) : this.#read(opened)));
    } catch (error) {
      const message = (error as Error).message;
      if (!isPermanent(error) && post.attempts < MAX_ATTEMPTS) {
        console.warn(`Post ${post.id} will be retried:`, message);
        this.library.retryLater(post.id, 20_000 * 3 ** (post.attempts - 1));
        return;
      }
      console.error(`Post ${post.id} failed:`, message);
      if (fetched && isPermanent(error)) this.source.rejected?.(post);
      this.library.finish(post.id, fetched
        ? { ...basics(fetched), status: 'partial', problem: 'The images or video could not be read, so only the post text is available.' }
        : { status: 'failed', problem: error instanceof PostUnavailable ? message : `${this.source.site} would not return this post. Only the link is saved.` });
    }
  }

  async #read(post: SourcePost): Promise<PostContent> {
    if (post.nothingToRead) return { ...basics(post), status: 'partial', problem: post.nothingToRead };
    if (!this.analyzer.enabled) {
      return { ...basics(post), status: post.media.length ? 'partial' : 'ready',
        ...(post.media.length && { problem: 'Images and video were not read because no Gemini key is set.' }) };
    }
    const problems = post.missingMedia > 0 ? [`${post.missingMedia} image(s) or video(s) were not available from ${this.source.site}.`] : [];
    if (post.media.length > MAX_MEDIA) problems.push(`Only the first ${MAX_MEDIA} images or videos were read.`);
    const files: MediaFile[] = [];
    let budget = MAX_POST_BYTES;
    for (const item of post.media.slice(0, MAX_MEDIA)) {
      const result = await this.#download(item, budget);
      if (typeof result === 'string') problems.push(result);
      else {
        files.push(result);
        budget -= result.bytes.length;
      }
    }
    const analysis = await this.analyzer.analyze(post, files);
    return { ...basics(post), ...analysis, status: problems.length ? 'partial' : 'ready', ...(problems.length && { problem: problems.join(' ') }) };
  }

  async #download(item: MediaItem, budget: number): Promise<MediaFile | string> {
    if ((item.durationMs ?? 0) > MAX_VIDEO_MS) return 'A video was skipped because it is longer than 15 minutes.';
    const res = await this.source.download(item);
    if (typeof res === 'string') return res;
    if (res.status === 403 || res.status === 404) return `A ${item.type} is no longer available.`;
    if (!res.ok || !res.body) throw new Error(`Downloading a ${item.type} failed (${res.status}).`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > budget) return `A ${item.type} was skipped because the post's media is over 80 MB.`;
      chunks.push(chunk);
    }
    const mimeType = item.mimeType ?? res.headers.get('content-type')?.split(';')[0] ?? (item.type === 'photo' ? 'image/jpeg' : 'video/mp4');
    return { mimeType, bytes: Buffer.concat(chunks) };
  }
}

function basics(post: SourcePost): Omit<PostContent, 'status'> {
  const text = post.quoted ? `${post.text}\n\nQuoting ${post.quoted}` : post.text;
  return {
    ...(post.author && { author: post.author }), ...(text && { text }),
    title: post.title ?? (post.text.replace(/\s+/g, ' ').slice(0, 100) || `Post by ${post.author}`),
    links: JSON.stringify(post.links), media: JSON.stringify(post.media.map((m) => ({ type: m.type, alt_text: m.altText }))),
  };
}
