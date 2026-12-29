import type { Post } from './library.ts';

export interface MediaItem { type: 'photo' | 'video' | 'audio' | 'document'; url: string; mimeType?: string; altText?: string; durationMs?: number }
export interface SourcePost {
  author?: string; title?: string; text: string; quoted?: string; links: string[]; media: MediaItem[]; missingMedia: number;
  /** Set when there is nothing to read, to tell the person why. */
  nothingToRead?: string;
}

/** Where saved posts come from. The worker reads them the same way whatever the site. */
export interface Source {
  readonly site: string;
  open(post: Post): Promise<SourcePost>;
  /** The file, or a sentence saying why it was skipped. */
  download(item: MediaItem): Promise<Response | string>;
  /** Called when what was sent can never be read, so it isn't tried again. */
  rejected?(post: Post): void;
  /** Called once a post has been read. Returns true if more arrived meanwhile and it was queued again. */
  finished?(post: Post): boolean;
}

/** The post is deleted, private or otherwise unreadable, so retrying is pointless. */
export class PostUnavailable extends Error {
  readonly permanent = true;
}

export const isPermanent = (error: unknown): boolean => error instanceof Error && 'permanent' in error && error.permanent === true;
