import { PostUnavailable, type MediaItem, type SourcePost } from '../source.ts';
import { XApiError, type XClient } from './client.ts';

export interface XPost extends SourcePost { id: string; author: string }

const POST_FIELDS = ['created_at', 'entities', 'attachments', 'article', 'author_id'];
const COMMON = {
  'user.fields': 'name,username',
  'media.fields': 'type,url,preview_image_url,variants,alt_text,duration_ms',
};
/** X's docs are mid-rename from tweet to post, so both spellings are supported. */
const DIALECTS: Record<string, string>[] = [
  { 'post.fields': [...POST_FIELDS, 'note_post', 'referenced_posts'].join(','), expansions: 'author_id,attachments.media_keys,referenced_posts,referenced_posts.author_id,referenced_posts.attachments.media_keys' },
  { 'post.fields': [...POST_FIELDS, 'note_post', 'referenced_posts'].join(','), expansions: 'author_id,attachments.media_keys' },
  { 'tweet.fields': [...POST_FIELDS, 'note_tweet', 'referenced_tweets'].join(','), expansions: 'author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id' },
];
let preferred = 0; // whichever spelling last worked

export async function fetchPost(x: XClient, id: string): Promise<XPost> {
  const order = [preferred, ...DIALECTS.map((_, i) => i).filter((i) => i !== preferred)];
  let rejected: XApiError | undefined;
  for (const index of order) {
    const query = new URLSearchParams({ ...COMMON, ...DIALECTS[index]! });
    try {
      const raw = await x.request(`/2/tweets/${id}?${query}`, { what: 'open the post' });
      preferred = index;
      return parsePost(raw);
    } catch (error) {
      if (!(error instanceof XApiError)) throw error;
      if (error.status === 404) throw new PostUnavailable('This post was deleted or is private.');
      if (error.status !== 400) throw error;
      rejected = error;
    }
  }
  throw rejected!;
}

const fullText = (post: any): string => {
  const article = post.article && [post.article.title, post.article.plain_text ?? post.article.text].filter(Boolean).join('\n\n');
  return article || post.note_post?.text || post.note_tweet?.text || post.text || '';
};

function linksOf(post: any): string[] {
  const urls = [...(post.entities?.urls ?? []), ...((post.note_post ?? post.note_tweet)?.entities?.urls ?? [])];
  return [...new Set<string>(urls.map((u: any) => u.unwound_url ?? u.expanded_url).filter((u: unknown) => typeof u === 'string'
    && /^https?:/.test(u) && !/\/(?:photo|video)\/\d+$/.test(u)))];
}

/** Smallest version that is still sharp enough to read text in, to keep downloads and AI costs down. */
export function pickVariant(variants: any[]): string | undefined {
  const mp4 = variants.filter((v) => v.content_type === 'video/mp4' && v.url)
    .sort((a, b) => (a.bit_rate ?? a.bitrate ?? 0) - (b.bit_rate ?? b.bitrate ?? 0));
  return (mp4.find((v) => (v.bit_rate ?? v.bitrate ?? 0) >= 800_000) ?? mp4.at(-1))?.url;
}

function toMedia(m: any): MediaItem | undefined {
  const url = m.type === 'photo' ? m.url : pickVariant(m.variants ?? []);
  if (!url) return undefined;
  return { type: m.type === 'photo' ? 'photo' : 'video', url, ...(m.alt_text && { altText: m.alt_text }), ...(m.duration_ms && { durationMs: m.duration_ms }) };
}

export function parsePost(raw: any): XPost {
  const post = raw.data;
  if (!post) throw new PostUnavailable('This post was deleted, is private, or X would not share it.');
  const users = new Map<string, any>((raw.includes?.users ?? []).map((u: any) => [u.id, u]));
  const others = new Map<string, any>([...(raw.includes?.posts ?? []), ...(raw.includes?.tweets ?? [])].map((p: any) => [p.id, p]));
  const handle = (p: any) => `@${users.get(p.author_id)?.username ?? 'unknown'}`;
  const quotedId = (post.referenced_posts ?? post.referenced_tweets ?? []).find((r: any) => r.type === undefined || r.type === 'quoted')?.id;
  const quoted = others.get(quotedId);
  const wanted: string[] = [...(post.attachments?.media_keys ?? []), ...(quoted?.attachments?.media_keys ?? [])];
  const found = (raw.includes?.media ?? []).filter((m: any) => wanted.length === 0 || wanted.includes(m.media_key));
  const media = found.map(toMedia).filter((m: MediaItem | undefined) => m !== undefined);
  return {
    id: post.id, author: handle(post), text: fullText(post), links: [...new Set([...linksOf(post), ...(quoted ? linksOf(quoted) : [])])],
    media, missingMedia: Math.max(wanted.length, found.length) - media.length,
    ...(quoted && { quoted: `${handle(quoted)}: ${fullText(quoted)}` }),
  };
}
