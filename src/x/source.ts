import type { Post } from '../library.ts';
import type { MediaItem, Source, SourcePost } from '../source.ts';
import type { XClient } from './client.ts';
import { fetchPost } from './posts.ts';

/** Only X's own media servers may be downloaded from. */
export const isXMedia = (url: string) => {
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' && hostname.endsWith('.twimg.com');
};

export class XSource implements Source {
  readonly site = 'X';
  readonly x: XClient; readonly allowMedia: (url: string) => boolean;
  constructor(x: XClient, allowMedia: (url: string) => boolean = isXMedia) {
    this.x = x;
    this.allowMedia = allowMedia;
  }
  open(post: Post): Promise<SourcePost> {
    return fetchPost(this.x, post.external_id);
  }
  async download(item: MediaItem): Promise<Response | string> {
    if (!this.allowMedia(item.url)) return `A ${item.type} was skipped because it is not hosted by X.`;
    return fetch(item.url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
  }
}
