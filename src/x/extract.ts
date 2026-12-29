const POST_URL = /https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:i\/(?:web\/)?|[A-Za-z0-9_]{1,15}\/)status\/(\d{1,19})[^\s]*/gi;
const SHORT_URL = /https?:\/\/t\.co\/[A-Za-z0-9]+/gi;
const ANY_URL = /https?:\/\/\S+/gi;

export interface IncomingMessage {
  senderId: string;
  text: string;
  /** URLs attached to the message outside its text (link entities, cards). */
  urls: string[];
  /** Post ids X gave us directly. */
  postIds: string[];
}

export const postIdsIn = (value: string): string[] => [...value.matchAll(POST_URL)].map((m) => m[1]!);

/** Every distinct post in a message. `expand` resolves t.co links when X did not. */
export async function findPostIds(message: IncomingMessage, expand: (url: string) => Promise<string | undefined>): Promise<string[]> {
  const direct = [...message.postIds.filter((id) => /^\d{1,19}$/.test(id)), ...[message.text, ...message.urls].flatMap(postIdsIn)];
  if (direct.length > 0) return [...new Set(direct)];
  const short = [...new Set([message.text, ...message.urls].flatMap((v) => v.match(SHORT_URL) ?? []))].slice(0, 5);
  const expanded = await Promise.all(short.map(expand));
  return [...new Set(expanded.flatMap((url) => (url ? postIdsIn(url) : [])))];
}

/** What the person typed, without the links. */
export function noteFrom(text: string): string | null {
  return text.replace(ANY_URL, ' ').replace(/\s+/g, ' ').trim().slice(0, 1000) || null;
}
