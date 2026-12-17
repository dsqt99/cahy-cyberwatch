// TikTok sources can be a profile, a hashtag or a keyword search. The crawler (cahy_agent /webhook/tiktok_get_posts)
// accepts all three as tiktok.com links, so the source form turns "@kenh", "#hashtag" or free text into those links.

export type TikTokSourceKind = "profile" | "hashtag" | "search";

export interface TikTokSourceInput {
  kind: TikTokSourceKind;
  link: string;
  /** Suggested display name when the admin left "Tên nguồn" empty. */
  name: string;
  /** Matching name in the `types` table. */
  typeName: string;
}

const TYPE_NAME: Record<TikTokSourceKind, string> = {
  profile: "trang cá nhân",
  hashtag: "hashtag",
  search: "từ khóa",
};

const hashtag = (tag: string): TikTokSourceInput | null => {
  const t = tag.trim().replace(/^#+/, "").replace(/\s+/g, "");
  if (!t) return null;
  return { kind: "hashtag", link: `https://www.tiktok.com/tag/${encodeURIComponent(t)}`, name: `TikTok #${t}`, typeName: TYPE_NAME.hashtag };
};

const keyword = (text: string): TikTokSourceInput | null => {
  const k = text.replace(/\s+/g, " ").trim();
  if (!k) return null;
  return {
    kind: "search",
    link: `https://www.tiktok.com/search/video?q=${encodeURIComponent(k)}`,
    name: `TikTok từ khóa: ${k}`,
    typeName: TYPE_NAME.search,
  };
};

const profile = (user: string): TikTokSourceInput => ({
  kind: "profile",
  link: `https://www.tiktok.com/@${user}`,
  name: `TikTok @${user}`,
  typeName: TYPE_NAME.profile,
});

/** Parses what the admin typed into a TikTok source; null when it is empty or a non-TikTok URL. */
export function parseTikTokSource(raw: string): TikTokSourceInput | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith("#")) return hashtag(s);
  if (/^@[A-Za-z0-9._]{2,24}$/.test(s)) return profile(s.slice(1));
  const asUrl = /^https?:\/\//i.test(s) ? s : /^(www\.|m\.)?tiktok\.com\//i.test(s) ? `https://${s}` : null;
  if (!asUrl) return keyword(s);
  let u: URL;
  try {
    u = new URL(asUrl);
  } catch {
    return null;
  }
  if (!/(^|\.)tiktok\.com$/i.test(u.hostname)) return null;
  const user = u.pathname.match(/^\/@([A-Za-z0-9._]{2,24})/);
  if (user) return profile(user[1]);
  const tag = u.pathname.match(/^\/tag\/([^/?#]+)/);
  if (tag) return hashtag(decodeURIComponent(tag[1]));
  const q = u.searchParams.get("q");
  if (/^\/search(\/|$)/.test(u.pathname) && q) return keyword(q);
  return null;
}
