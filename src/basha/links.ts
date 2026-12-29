const POST_LINK = /https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/(?:posts|feed\/update|pulse|video\/(?:live|event)|embed\/feed\/update)\/[^\s<>"]+/gi;
const SHORT_LINK = /https?:\/\/lnkd\.in\/[^\s<>"]+/gi;
const LINKEDIN_LINK = /https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/\S*/i;
const ANY_LINK = /https?:\/\/\S+/gi;

export interface LinkedInPost { id: string; link: string; author?: string; title?: string }

const decode = (value: string): string => { try { return decodeURIComponent(value); } catch { return value; } };

/** Everything here comes from the address itself. LinkedIn does not allow bots to open posts, so none is ever opened. */
function parse(raw: string): LinkedInPost {
  const url = new URL(raw.replace(/[).,!?\]]+$/, ''));
  const path = decode(url.pathname).replace(/\/+$/, '');
  const link = `https://${url.hostname}${url.pathname}`; // without tracking details
  const activity = path.match(/(?:-|:)(activity|share|ugcPost)[-:](\d{10,25})/i);
  const id = activity ? `${activity[1]!.toLowerCase()}:${activity[2]}` : `${url.hostname}${path}`;
  const named = path.match(/^\/posts\/([^/_]+)_(.+?)-(?:activity|share|ugcPost)-\d+/i);
  const article = path.match(/^\/pulse\/([^/]+)/i);
  const title = (named?.[2] ?? article?.[1])?.replace(/-+/g, ' ').trim();
  return { id, link, ...(named && { author: named[1]! }), ...(title && { title: title.charAt(0).toUpperCase() + title.slice(1, 100) }) };
}

export function findPosts(text: string, urls: string[] = []): LinkedInPost[] {
  const found = [text, ...urls].flatMap((value) => [...(value.match(POST_LINK) ?? []), ...(value.match(SHORT_LINK) ?? [])]).map(parse);
  return [...new Map(found.map((post) => [post.id, post])).values()];
}

/** A LinkedIn address that isn't a post, such as a profile. */
export const isOtherLinkedIn = (text: string, urls: string[] = []): boolean => [text, ...urls].some((value) => LINKEDIN_LINK.test(value));

export const withoutLinks = (text: string): string => text.replace(ANY_LINK, ' ').replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
