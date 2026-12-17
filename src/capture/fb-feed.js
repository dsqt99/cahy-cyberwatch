// Facebook Feed Engine (Pages, Groups, Users) over FoxProfile/Camoufox.
// Navigates a warm Camoufox tab to the target like a real visit (home feed on cold start, reading pauses,
// trusted PageDown scrolls), then parses Facebook's SSR Comet JSON (<script type="application/json">)
// from the DOM without relying on hardcoded GraphQL doc_ids that Meta frequently rotates.
const { stats, recordJobStart, recordJobEnd } = require('./telemetry');
const {
  sleep,
  authHeaders,
  enqueue,
  sessions,
  keepSessionWarm,
  launchBrowser,
  acquire,
  release,
  pace,
  markJobFinished,
  AUTH_PROBE_SCRIPT,
  DISMISS_ANON_MODAL_SCRIPT,
  checkAuthProbe,
  assertNotBlocked,
} = require('./sessions');
const { resolveProfileId } = require('./engine');

function detectTargetType(url, explicitType = 'auto') {
  if (explicitType && explicitType !== 'auto') return String(explicitType).toLowerCase();
  if (/\/groups\//i.test(url)) return 'group';
  return 'page';
}

function normalizeTargetUrl(rawUrl, type) {
  const clean = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(clean)) {
    throw Object.assign(new Error('url must be http(s)'), { status: 400 });
  }
  const parsed = new URL(clean);
  if (!/facebook\.com$/i.test(parsed.hostname.replace(/^www\.|^m\.|^mbasic\./i, ''))) {
    throw Object.assign(new Error('url must be a facebook.com URL'), { status: 400 });
  }
  parsed.hostname = 'www.facebook.com';
  // For groups, request CHRONOLOGICAL sorting so the newest posts always appear first in SSR payload.
  if (type === 'group' && !parsed.searchParams.has('sorting_setting')) {
    parsed.searchParams.set('sorting_setting', 'CHRONOLOGICAL');
  }
  return parsed.toString();
}

function toIsoTimestamp(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val > 1e12 ? val : val * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof val === 'string' && /^\d{10,13}$/.test(val.trim())) {
    const n = Number(val.trim());
    return new Date(n > 1e12 ? n : n * 1000).toISOString();
  }
  if (typeof val === 'string' && val.trim()) {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function extractMessageText(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.message === 'string') return node.message.trim();
  if (typeof node.message?.text === 'string') return node.message.text.trim();
  if (typeof node.comet_sections?.message?.story?.message?.text === 'string') {
    return node.comet_sections.message.story.message.text.trim();
  }
  if (typeof node.comet_sections?.message_container?.story?.message?.text === 'string') {
    return node.comet_sections.message_container.story.message.text.trim();
  }
  if (typeof node.comet_sections?.content?.story?.message?.text === 'string') {
    return node.comet_sections.content.story.message.text.trim();
  }
  if (typeof node.comet_sections?.content?.story?.comet_sections?.message?.story?.message?.text === 'string') {
    return node.comet_sections.content.story.comet_sections.message.story.message.text.trim();
  }
  if (typeof node.comet_sections?.content?.story?.comet_sections?.message_container?.story?.message?.text === 'string') {
    return node.comet_sections.content.story.comet_sections.message_container.story.message.text.trim();
  }
  return '';
}

function extractCreationTime(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.creation_time) return node.creation_time;
  const metaList = node.comet_sections?.context_layout?.story?.comet_sections?.metadata;
  if (Array.isArray(metaList)) {
    for (const m of metaList) {
      if (m?.story?.creation_time) return m.story.creation_time;
    }
  }
  if (node.comet_sections?.timestamp?.story?.creation_time) {
    return node.comet_sections.timestamp.story.creation_time;
  }
  return null;
}

function extractPermalink(node, postId, fallbackUrl) {
  const candidates = [
    node?.wwwURL,
    node?.url,
    node?.permalink_url,
    node?.comet_sections?.context_layout?.story?.wwwURL,
    node?.comet_sections?.content?.story?.wwwURL,
    node?.comet_sections?.timestamp?.story?.url,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && /^https?:\/\/.*facebook\.com\//i.test(c)) {
      return c.split('?')[0];
    }
  }
  const base = String(fallbackUrl || 'https://www.facebook.com').split('?')[0].replace(/\/+$/, '');
  return `${base}/posts/${postId}`;
}

// Bounded depth-first search inside one Story node; does not descend into other (shared/attached) stories.
function findInStory(root, visit, maxDepth = 16) {
  const rootId = root?.post_id;
  const stack = [[root, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop();
    if (!node || typeof node !== 'object' || depth > maxDepth) continue;
    if (node !== root && node.post_id && rootId && String(node.post_id) !== String(rootId)) continue;
    const hit = visit(node);
    if (hit !== undefined) return hit;
    const kids = Array.isArray(node) ? node : Object.values(node);
    for (let i = kids.length - 1; i >= 0; i--) {
      if (kids[i] && typeof kids[i] === 'object') stack.push([kids[i], depth + 1]);
    }
  }
  return undefined;
}

const toCount = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v && typeof v.count === 'number') return v.count;
  if (v && typeof v.total_count === 'number') return v.total_count;
  return undefined;
};

// Author, engagement counters and media of a Comet Story node (all best-effort; missing fields stay null/[]).
function extractStoryDetails(node) {
  const author = findInStory(node, (n) => {
    const a = Array.isArray(n.actors) ? n.actors.find((x) => x && typeof x.name === 'string') : null;
    return a ? { id: a.id ? String(a.id) : null, name: a.name, url: typeof a.url === 'string' ? a.url.split('?')[0] : null } : undefined;
  });
  const reactions = findInStory(node, (n) => toCount(n.reaction_count) ?? toCount(n.reactors));
  const comments = findInStory(node, (n) =>
    typeof n.total_comment_count === 'number' ? n.total_comment_count : toCount(n.comment_rendering_instance?.comments),
  );
  const shares = findInStory(node, (n) => toCount(n.share_count));
  const media = [];
  findInStory(node, (n) => {
    for (const key of ['photo_image', 'image', 'preferred_thumbnail']) {
      const uri = n[key]?.uri || n[key]?.image?.uri;
      if (typeof uri === 'string' && /fbcdn|scontent/.test(uri) && !media.includes(uri)) media.push(uri);
    }
    return media.length >= 5 ? true : undefined;
  });
  const isVideo = Boolean(findInStory(node, (n) => (n.__typename === 'Video' ? true : undefined)));
  return {
    author: author || null,
    reactions: reactions ?? null,
    comments: comments ?? null,
    shares: shares ?? null,
    media,
    media_type: isVideo ? 'video' : media.length ? 'photo' : 'text',
  };
}

function walkStoryNodes(obj, seen, out, fallbackUrl, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 28) return;
  if (Array.isArray(obj)) {
    for (const item of obj) walkStoryNodes(item, seen, out, fallbackUrl, depth + 1);
    return;
  }

  const rawPostId = obj.post_id || (obj.__typename === 'Story' && obj.legacy_fbid) || null;
  if (rawPostId && (typeof rawPostId === 'string' || typeof rawPostId === 'number')) {
    const postId = String(rawPostId).trim();
    const message = extractMessageText(obj);
    const creationTime = extractCreationTime(obj);
    if (postId && (message || creationTime) && !seen.has(postId)) {
      seen.add(postId);
      out.push({
        id: postId,
        message,
        created_time: toIsoTimestamp(creationTime),
        created_time_estimated: !creationTime,
        permalink_url: extractPermalink(obj, postId, fallbackUrl),
        ...extractStoryDetails(obj),
      });
    } else if (postId && seen.has(postId)) {
      // The same story appears several times in the SSR payload: fill fields the first copy lacked.
      const prev = out.find((p) => p.id === postId);
      if (prev && (prev.author === null || prev.reactions === null || prev.comments === null || prev.shares === null || !prev.media.length)) {
        const more = extractStoryDetails(obj);
        for (const k of ['author', 'reactions', 'comments', 'shares']) if (prev[k] === null && more[k] !== null) prev[k] = more[k];
        if (!prev.media.length && more.media.length) {
          prev.media = more.media;
          prev.media_type = more.media_type;
        }
        if (!prev.message && message) prev.message = message;
      }
    }
  }

  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (val && typeof val === 'object') {
      walkStoryNodes(val, seen, out, fallbackUrl, depth + 1);
    }
  }
}

/**
 * Extract structured Facebook posts from Comet SSR HTML (<script type="application/json"> blocks).
 * Pure function so it can be unit-tested independently of FoxProfile/Camoufox.
 */
function extractPostsFromCometHtml(html, { targetUrl = '', limit = 15 } = {}) {
  const seen = new Set();
  const posts = [];
  if (typeof html !== 'string' || !html) return posts;

  const scriptRe = /<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRe.exec(html)) !== null) {
    const body = match[1];
    if (!body || (!body.includes('post_id') && !body.includes('creation_time'))) continue;
    try {
      const parsed = JSON.parse(body);
      walkStoryNodes(parsed, seen, posts, targetUrl, 0);
    } catch {
      // ignore non-JSON or partial script blocks
    }
  }

  posts.sort((a, b) => String(b.created_time).localeCompare(String(a.created_time)));
  return posts.slice(0, Math.max(1, Number(limit) || 15));
}

// Tests shrink the human-like pauses with setFeedDelayScale(0).
let delayScale = 1;
function setFeedDelayScale(x) {
  delayScale = x;
}
const humanPause = (lo, hi) => sleep(Math.round((lo + Math.random() * (hi - lo)) * delayScale));

// Collects only the SSR JSON blocks that carry posts, re-wrapped so extractPostsFromCometHtml parses them unchanged.
const SSR_JSON_SCRIPT = `(() => ({
  href: location.href,
  html: Array.from(document.querySelectorAll('script[type="application/json"]'))
    .map((s) => s.textContent || '')
    .filter((t) => t.includes('post_id') || t.includes('creation_time'))
    .map((t) => '<script type="application/json">' + t + '<\\/script>')
    .join('\\n')
}))()`;

const GROUP_ACCESS_SCRIPT = `(() => ({
  title: document.title || '',
  text: (document.body && document.body.innerText || '').slice(0, 2500)
}))()`;

// "Private group" + a standalone "Join Group" button means the logged-in account is not a member (English and
// Vietnamese UI). A public group the account has not joined still shows posts, so callers also require 0 posts.
function detectGroupNotJoined(text, title = '') {
  const t = String(text || '');
  const isPrivate = /(^|\n)\s*(private group|nhóm riêng tư)\s*($|\n)/i.test(t);
  const joinButton = /(^|\n)\s*(join group|tham gia nhóm)\s*($|\n)/i.test(t);
  if (!isPrivate || !joinButton) return null;
  const name = String(title || '').split('|')[0].trim();
  return { not_joined: true, group_name: name || null };
}

// Classifies a group page for the logged-in account (English and Vietnamese UI):
//   public | private_member | private_not_joined | private_pending | null (unknown).
// The privacy label ("Private group" / "Public group") starts a line in the header or About card; a standalone
// "Join Group" button means not a member, "Cancel request" means the request is waiting for an admin.
function detectGroupAccess(text, title = '') {
  const t = String(text || '');
  const label = t.match(/(^|\n)\s*(private group|public group|nhóm riêng tư|nhóm công khai)(?=\s*(·|\n|$))/i);
  if (!label) return null;
  const isPrivate = /private group|nhóm riêng tư/i.test(label[2]);
  const joinButton = /(^|\n)\s*(join group|tham gia nhóm)\s*($|\n)/i.test(t);
  const pending = /(^|\n)\s*(cancel request|huỷ yêu cầu|hủy yêu cầu)\s*($|\n)/i.test(t);
  const access = !isPrivate ? 'public' : joinButton ? 'private_not_joined' : pending ? 'private_pending' : 'private_member';
  return { access, group_name: String(title || '').split('|')[0].trim() || null };
}

// One Telegram alert per group per day: the same group stays unreadable until someone joins it, and
// workflows rescan it every hour.
const NOT_JOINED_ALERT_TTL_MS = 24 * 3600 * 1000;
const notJoinedAlerted = new Map();
function shouldAlertNotJoined(targetUrl, now = Date.now()) {
  const key = String(targetUrl || '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
  const last = notJoinedAlerted.get(key);
  if (last && now - last < NOT_JOINED_ALERT_TTL_MS) return false;
  notJoinedAlerted.set(key, now);
  return true;
}

// Feed posts render only the first lines plus a "Xem thêm"/"See more" button; clicking it expands the
// text in place (no navigation), so DOM-only posts get their full message.
const EXPAND_SEE_MORE_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SEE_MORE = /^(xem thêm|see more)$/i;
  let clicked = 0;
  try {
    for (const art of document.querySelectorAll('[role="article"]')) {
      const btns = Array.from(art.querySelectorAll('div[role="button"], span[role="button"]'))
        .filter((b) => SEE_MORE.test((b.innerText || '').trim()));
      for (const b of btns.slice(0, 2)) {
        b.click();
        clicked++;
        await sleep(350 + Math.random() * 400);
      }
    }
  } catch (e) {
    // expanding is best effort: the truncated text is still read below
  }
  if (clicked) await sleep(1200);
  return clicked;
})()`;

const DOM_ARTICLES_SCRIPT = `(() => {
  const articles = Array.from(document.querySelectorAll('[role="article"]'));
  const out = [];
  for (const art of articles) {
    const links = Array.from(art.querySelectorAll('a[href]')).map((a) => a.getAttribute('href') || '');
    let permalink = '';
    let postId = '';
    for (const raw of links) {
      const clean = raw.split('?')[0];
      const mPost = clean.match(/\\/(?:posts|permalink)\\/(\\d+|pfbid[A-Za-z0-9]+)/i);
      const mPhoto = raw.match(/[?&]fbid=(\\d+)/i);
      const mStory = raw.match(/[?&]story_fbid=(\\d+)/i);
      if (mPost) {
        postId = mPost[1];
        permalink = raw.startsWith('http') ? clean : 'https://www.facebook.com' + clean;
        break;
      }
      if (mStory) {
        postId = mStory[1];
        permalink = raw.startsWith('http') ? raw : 'https://www.facebook.com' + raw;
        break;
      }
      if (mPhoto && !postId) {
        postId = mPhoto[1];
        permalink = raw.startsWith('http') ? clean : 'https://www.facebook.com' + clean;
      }
    }
    const msgEl = art.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]');
    let message = msgEl ? (msgEl.innerText || '').trim() : '';
    if (!message) {
      const blocks = Array.from(art.querySelectorAll('div[dir="auto"]'))
        .map((el) => (el.innerText || '').trim())
        .filter((t) => t.length > 20);
      if (blocks.length) message = blocks.join('\\n');
    }
    // Expanded posts end with "Ẩn bớt"/"See less"; posts that could not be expanded end with "… Xem thêm".
    message = message.replace(/\\s*(Ẩn bớt|See less)\\s*$/i, '');
    const truncated = /(…|\\.\\.\\.)?\\s*(Xem thêm|See more)\\s*$/i.test(message);
    if (truncated) message = message.replace(/\\s*(…|\\.\\.\\.)?\\s*(Xem thêm|See more)\\s*$/i, '…');
    if (postId && message) {
      const authorEl = art.querySelector('h2 a[role="link"], h3 a[role="link"], h4 a[role="link"], strong a[role="link"], h2 strong, h3 strong, h4 strong');
      const authorName = authorEl ? (authorEl.innerText || '').trim() : '';
      const media = Array.from(art.querySelectorAll('img[src*="scontent"], img[src*="fbcdn"]'))
        .filter((img) => (img.naturalWidth || img.width || 0) >= 200)
        .map((img) => img.getAttribute('src'))
        .slice(0, 5);
      out.push({
        id: postId,
        message,
        permalink_url: permalink,
        author: authorName ? { id: null, name: authorName, url: authorEl.closest('a') ? (authorEl.closest('a').getAttribute('href') || '').split('?')[0] : null } : null,
        media,
        media_type: art.querySelector('video') ? 'video' : media.length ? 'photo' : 'text',
        message_truncated: truncated,
      });
    }
  }
  return out;
})()`;

const msgKeyOf = (m) => String(m || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 60);
const linkKeyOf = (u) => String(u || '').split('?')[0].replace(/\/+$/, '').toLowerCase();

/** DOM articles that have no SSR twin (same id, permalink or message start): they lack a real timestamp. */
function domOnlyPosts(ssrPosts, domPosts) {
  const ids = new Set((ssrPosts || []).map((p) => String(p.id)));
  const links = new Set((ssrPosts || []).map((p) => linkKeyOf(p.permalink_url)).filter(Boolean));
  const msgs = new Set((ssrPosts || []).map((p) => msgKeyOf(p.message)).filter(Boolean));
  return (domPosts || []).filter(
    (p) => p && p.id && !ids.has(String(p.id)) && !links.has(linkKeyOf(p.permalink_url)) && !msgs.has(msgKeyOf(p.message)),
  );
}

/**
 * Pick the story a permalink page's SSR data describes: same id / permalink first, then the same message
 * start (DOM ids are pfbid tokens while SSR ids are numeric), then the only story on the page.
 */
function pickPermalinkStory(domPost, ssrPosts) {
  const list = (ssrPosts || []).filter((p) => p && p.created_time);
  if (!list.length) return null;
  const link = linkKeyOf(domPost.permalink_url);
  const key = msgKeyOf(String(domPost.message || '').replace(/…$/, '')).slice(0, 30);
  return (
    list.find((p) => String(p.id) === String(domPost.id) || (link && linkKeyOf(p.permalink_url) === link)) ||
    (key && list.find((p) => msgKeyOf(p.message).startsWith(key))) ||
    (list.length === 1 ? list[0] : null)
  );
}

/** DOM post + the SSR story from its permalink page: real time, full text and counters, DOM link kept. */
function enrichFromPermalink(domPost, story) {
  const longer = String(story.message || '').length > String(domPost.message || '').replace(/…$/, '').length;
  return {
    ...domPost,
    message: longer ? story.message : domPost.message,
    message_truncated: longer ? false : domPost.message_truncated,
    created_time: story.created_time,
    author: story.author || domPost.author,
    reactions: story.reactions ?? null,
    comments: story.comments ?? null,
    shares: story.shares ?? null,
    media: story.media && story.media.length ? story.media : domPost.media,
    media_type: story.media_type && story.media_type !== 'text' ? story.media_type : domPost.media_type,
    enriched_from_permalink: true,
  };
}

function mergePosts(ssrPosts, domPosts, limit) {
  const seenIds = new Set();
  const seenMsgs = new Set();
  const seenLinks = new Set();
  const merged = [];
  // msgKeyOf keeps letters/digits only, so emoji or "‼" prefixes added by the DOM rendering do not defeat dedupe.
  // SSR posts come first so they win over DOM copies of the same post (SSR has real timestamps and counters).
  for (const p of [...(ssrPosts || []), ...(domPosts || [])]) {
    if (!p || !p.id) continue;
    const idKey = String(p.id).trim();
    const msgKey = msgKeyOf(p.message);
    const linkKey = linkKeyOf(p.permalink_url);
    if (seenIds.has(idKey) || (msgKey && seenMsgs.has(msgKey)) || (linkKey && seenLinks.has(linkKey))) continue;
    seenIds.add(idKey);
    if (msgKey) seenMsgs.add(msgKey);
    if (linkKey) seenLinks.add(linkKey);
    merged.push({
      author: null,
      reactions: null,
      comments: null,
      shares: null,
      media: [],
      media_type: 'text',
      ...p,
      id: idKey,
      message: String(p.message || '').trim(),
      created_time: p.created_time || new Date().toISOString(),
      // DOM-only posts carry no timestamp: created_time is then the crawl time, flagged for the DB metadata.
      created_time_estimated: !p.created_time,
      permalink_url: p.permalink_url || `https://www.facebook.com/posts/${idKey}`,
    });
  }
  merged.sort((a, b) => String(b.created_time).localeCompare(String(a.created_time)));
  return merged.slice(0, Math.max(1, Number(limit) || 15));
}

async function fetchFeedInBrowser({ api, token, profileId, targetUrl, keepAliveMs = 0, allowAnonymous = false, maxEnrich = 0 }) {
  const warm = sessions.get(profileId);
  if (warm) clearTimeout(warm.timer);

  let ok = false;
  const base = `${api}/browser/${encodeURIComponent(profileId)}`;
  const call = async (method, p, data, qs) => {
    const res = await fetch(base + p + (qs ? '?' + new URLSearchParams(qs) : ''), {
      method,
      headers: authHeaders(token),
      body: data && JSON.stringify(data),
      signal: AbortSignal.timeout(120000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(`${method} ${p}: ${res.status} ${json.detail ?? json.message ?? ''}`.trim()), {
        status: res.status,
      });
    }
    return json;
  };
  // launch answers 202 while Camoufox is still starting; page calls get 503 until it is up.
  const navigate = async (url) => {
    for (let tries = 60; ; tries--) {
      try {
        return await call('POST', '/page/navigate', { url, wait_until: 'domcontentloaded' });
      } catch (e) {
        if (e.status !== 503 || tries <= 1) throw e;
        await sleep(1000);
      }
    }
  };
  const probeAuth = async () =>
    checkAuthProbe(profileId, (await call('POST', '/page/evaluate', { script: AUTH_PROBE_SCRIPT }).catch(() => ({}))).result);

  let launched = false;
  try {
    if (!warm) await launchBrowser(call, profileId);
    launched = true;

    // Cold start: land on the home feed first, like a person opening the browser.
    // Skip home-feed check in anonymous public-page mode (no cookies -> home is always login wall).
    if (!warm && !allowAnonymous) {
      await navigate('https://www.facebook.com/');
      await humanPause(3000, 6000);
      await probeAuth();
    }

    // Real top-level navigation (normal document request, subresources, JS), not a scripted fetch().
    await navigate(targetUrl);
    await humanPause(2500, 5000);
    if (allowAnonymous) {
      await call('POST', '/page/evaluate', { script: DISMISS_ANON_MODAL_SCRIPT }).catch(() => {});
    } else {
      await probeAuth();
    }

    // The group header ("Public group" / "Private group" + Join button) can be unmounted once the feed scrolls,
    // so classify the group before any scrolling.
    let earlyGroupAccess = null;
    if (!allowAnonymous && /\/groups\//i.test(targetUrl)) {
      const page = (await call('POST', '/page/evaluate', { script: GROUP_ACCESS_SCRIPT }).catch(() => ({}))).result;
      earlyGroupAccess = detectGroupAccess(page?.text, page?.title)?.access || null;
    }

    // A few trusted PageDown presses with reading pauses (more steps in anonymous mode to load DOM articles).
    const steps = allowAnonymous ? 5 : 1 + Math.floor(Math.random() * 3);
    for (let i = 0; i < steps; i++) {
      if (allowAnonymous) {
        await call('POST', '/page/evaluate', { script: DISMISS_ANON_MODAL_SCRIPT }).catch(() => {});
        await call('POST', '/page/evaluate', { script: 'window.scrollBy(0, 950)' }).catch(() => {});
      } else {
        await call('POST', '/page/press', { key: 'PageDown' }).catch(() => {});
      }
      await humanPause(1500, 3200);
    }

    const got = (await call('POST', '/page/evaluate', { script: SSR_JSON_SCRIPT })).result;
    if (!got || typeof got.html !== 'string') {
      throw Object.assign(new Error('page returned no SSR data'), { status: 502 });
    }
    let domArticles = [];
    if (allowAnonymous) {
      const finalHref = String(got.href || '');
      if (/facebook\.com\/(login|checkpoint|recover)|[?&/]login\.php/i.test(finalHref)) {
        throw Object.assign(new Error(`anonymous_login_wall: ${finalHref.split('?')[0]}`), {
          status: 403,
          noRetry: true,
        });
      }
      // Expand "Xem thêm" first; a click can pop the login modal again, so dismiss it afterwards.
      const expanded = (await call('POST', '/page/evaluate', { script: EXPAND_SEE_MORE_SCRIPT }).catch(() => ({}))).result;
      if (expanded) await call('POST', '/page/evaluate', { script: DISMISS_ANON_MODAL_SCRIPT }).catch(() => {});
      const domRes = (await call('POST', '/page/evaluate', { script: DOM_ARTICLES_SCRIPT }).catch(() => ({}))).result;
      if (Array.isArray(domRes)) domArticles = domRes;

      // DOM-only posts carry no timestamp (old posts would pass the time window as "new") and often
      // a truncated text: open each one's own permalink and read the story from that page's SSR data.
      const pending = domOnlyPosts(extractPostsFromCometHtml(got.html, { targetUrl, limit: 30 }), domArticles)
        .filter((p) => /^https:\/\/(www\.)?facebook\.com\//i.test(String(p.permalink_url || '')))
        .slice(0, maxEnrich);
      const enriched = new Map();
      for (const post of pending) {
        try {
          await humanPause(2000, 4500);
          await navigate(post.permalink_url);
          await humanPause(2500, 4500);
          await call('POST', '/page/evaluate', { script: DISMISS_ANON_MODAL_SCRIPT }).catch(() => {});
          const page = (await call('POST', '/page/evaluate', { script: SSR_JSON_SCRIPT })).result;
          if (/facebook\.com\/(login|checkpoint|recover)|[?&/]login\.php/i.test(String(page?.href || ''))) break;
          const story = pickPermalinkStory(post, extractPostsFromCometHtml(page?.html || '', { targetUrl: post.permalink_url, limit: 30 }));
          if (story) enriched.set(post, enrichFromPermalink(post, story));
        } catch {
          // keep the DOM copy; created_time_estimated stays true
        }
      }
      if (enriched.size) domArticles = domArticles.map((p) => enriched.get(p) || p);
    } else {
      checkAuthProbe(profileId, String(got.href || ''));
    }

    // A private group the account has not joined renders only its "About" card: no posts, "Join Group" button.
    let groupGate = null;
    let groupAccess = null;
    if (!allowAnonymous && /\/groups\//i.test(String(got.href || targetUrl))) {
      const page = (await call('POST', '/page/evaluate', { script: GROUP_ACCESS_SCRIPT }).catch(() => ({}))).result;
      groupGate = detectGroupNotJoined(page?.text, page?.title);
      groupAccess = earlyGroupAccess || detectGroupAccess(page?.text, page?.title)?.access || null;
    }

    ok = true;
    return { finalUrl: got.href || targetUrl, html: got.html, domArticles, groupGate, groupAccess };
  } finally {
    if (launched) {
      if (ok && keepAliveMs > 0) {
        keepSessionWarm(profileId, api, token, keepAliveMs);
      } else {
        sessions.delete(profileId);
        await call('POST', '/stop').catch(() => {});
      }
    }
  }
}

async function fetchFbPosts(body, opts) {
  const {
    api,
    token,
    defaultProfile = '',
    autoProfile = true,
    keepAliveMs = 180000,
    jitterMs = null,
    maxConcurrent = 1,
  } = opts;
  const targetType = detectTargetType(body?.url, body?.type);
  const targetUrl = normalizeTargetUrl(body?.url, targetType);
  const limit = Math.min(30, Math.max(1, Number(body?.limit) || 15));
  const allowAnonymous = body?.allow_anonymous === true || String(body?.allow_anonymous || '').toLowerCase() === 'true';
  const fallbackAnonymous =
    body?.fallback_anonymous === true || String(body?.fallback_anonymous || '').toLowerCase() === 'true';
  // Permalink visits per run for DOM-only posts (anonymous mode); each costs ~8s and one extra page view.
  const maxEnrich = Math.min(8, Math.max(0, Number(body?.max_enrich ?? 3) || 0));

  let profileId = String(body?.profile_id || (allowAnonymous ? 'fb-public-anon' : defaultProfile) || '').trim();
  if (!profileId && autoProfile) {
    profileId = await resolveProfileId({
      api,
      token,
      type: 'fb',
      profileId: '',
      defaultProfile,
      autoCreateNews: false,
    });
  }
  if (!profileId) throw Object.assign(new Error('profile_id is required'), { status: 400 });
  if (allowAnonymous && defaultProfile && profileId === defaultProfile && profileId !== 'fb-public-anon') {
    throw Object.assign(new Error(`cannot run allow_anonymous on authenticated profile ${profileId}`), {
      status: 400,
    });
  }

  const tracker = recordJobStart({
    kind: 'fb_feed',
    type: `fb_feed_${targetType}${allowAnonymous ? '_anon' : ''}`,
    profile_id: profileId,
    url: targetUrl,
  });

  try {
    const fetched = await enqueue(profileId, async () => {
      if (!allowAnonymous) assertNotBlocked(profileId);
      await pace(profileId, true, jitterMs);
      const held = await acquire(maxConcurrent);
      try {
        return await fetchFeedInBrowser({ api, token, profileId, targetUrl, keepAliveMs, allowAnonymous, maxEnrich });
      } finally {
        if (held) release();
        markJobFinished(profileId);
      }
    });

    const ssrItems = extractPostsFromCometHtml(fetched.html, { targetUrl: fetched.finalUrl || targetUrl, limit });
    const items = allowAnonymous ? mergePosts(ssrItems, fetched.domArticles, limit) : ssrItems;
    recordJobEnd(tracker, 'success', { postsCount: items.length });

    const notJoined = fetched.groupGate?.not_joined && items.length === 0 ? fetched.groupGate : null;
    return {
      ok: true,
      profile_id: profileId,
      target_url: fetched.finalUrl || targetUrl,
      target_type: targetType,
      method: allowAnonymous ? 'anonymous-navigate-ssr' : 'navigate-ssr',
      count: items.length,
      enriched: items.filter((p) => p.enriched_from_permalink).length,
      // public | private_member | private_not_joined | private_pending, only for group pages read while logged in
      ...(fetched.groupAccess ? { group_access: fetched.groupAccess } : {}),
      ...(notJoined
        ? {
            warning: 'group_not_joined',
            warning_group_name: notJoined.group_name,
            // true only the first time per group per day, so n8n sends a single Telegram alert
            warning_new: shouldAlertNotJoined(targetUrl),
          }
        : {}),
      posts: { data: items },
    };
  } catch (err) {
    recordJobEnd(tracker, 'error', { error: err.message });
    if (
      !allowAnonymous &&
      fallbackAnonymous &&
      profileId !== 'fb-public-anon' &&
      targetType !== 'group' &&
      (err.status === 401 || err.status === 423)
    ) {
      const fallbackRes = await fetchFbPosts(
        { ...body, profile_id: 'fb-public-anon', allow_anonymous: true, fallback_anonymous: false },
        opts,
      );
      return {
        ...fallbackRes,
        fallback_used: true,
        fallback_from: profileId,
        fallback_reason: err.message,
      };
    }
    throw err;
  }
}

module.exports = {
  fetchFbPosts,
  setFeedDelayScale,
  extractPostsFromCometHtml,
  extractStoryDetails,
  mergePosts,
  domOnlyPosts,
  pickPermalinkStory,
  enrichFromPermalink,
  detectTargetType,
  normalizeTargetUrl,
  detectGroupNotJoined,
  detectGroupAccess,
  shouldAlertNotJoined,
};
