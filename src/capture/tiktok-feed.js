// TikTok feed engine over FoxProfile/Camoufox (anonymous, no login): profile pages, hashtag pages and keyword search.
// Opens the page like a real visit, then replays TikTok's own signed list request from inside the page
// (same origin, same cookies, same signature), so no X-Bogus/msToken signing is reimplemented here.
// Falls back to the video links rendered in the DOM when the API replay is unavailable.
const { recordJobStart, recordJobEnd } = require('./telemetry');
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
} = require('./sessions');

const DEFAULT_TIKTOK_PROFILE = 'tiktok-public-anon';

// The signed list request each page kind makes while loading (replayed to read the JSON).
const LIST_API = {
  profile: '/api/post/item_list/',
  hashtag: '/api/challenge/item_list/',
  search: '/api/search/item/full/',
};

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const cleanTag = (t) => String(t || '').trim().replace(/^#+/, '').replace(/\s+/g, '');
const cleanKeyword = (k) => String(k || '').replace(/\s+/g, ' ').trim();

function hashtagTarget(tag) {
  const t = cleanTag(tag);
  if (!t || t.length > 100) throw bad('hashtag is empty or too long');
  return { kind: 'hashtag', tag: t, url: `https://www.tiktok.com/tag/${encodeURIComponent(t)}`, label: `#${t}` };
}

function searchTarget(keyword) {
  const k = cleanKeyword(keyword);
  if (!k || k.length > 100) throw bad('keyword is empty or too long');
  return { kind: 'search', keyword: k, url: `https://www.tiktok.com/search/video?q=${encodeURIComponent(k)}`, label: `Từ khóa: ${k}` };
}

// Accepts a profile (https://www.tiktok.com/@user[/video/1], tiktok.com/@user, "@user", bare "user"),
// a hashtag (https://www.tiktok.com/tag/abc, "#abc") or a keyword search
// (https://www.tiktok.com/search[/video]?q=..., or free text with spaces/diacritics).
function normalizeTikTokTarget(raw) {
  let s = String(raw || '').trim();
  if (!s) throw bad('url is required');
  if (!/^https?:\/\//i.test(s)) {
    if (/^(www\.|m\.)?tiktok\.com\//i.test(s)) s = 'https://' + s;
    else if (s.startsWith('#')) return hashtagTarget(s);
    else if (/^@?[A-Za-z0-9._]{2,24}$/.test(s)) s = 'https://www.tiktok.com/@' + s.replace(/^@/, '');
    else return searchTarget(s);
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw bad('url is not a valid URL');
  }
  if (!/(^|\.)tiktok\.com$/i.test(u.hostname)) throw bad('url must be a tiktok.com URL');
  const profile = u.pathname.match(/^\/@([A-Za-z0-9._]{2,24})/);
  if (profile) return { kind: 'profile', username: profile[1], url: `https://www.tiktok.com/@${profile[1]}`, label: `@${profile[1]}` };
  const tag = u.pathname.match(/^\/tag\/([^/?#]+)/);
  if (tag) return hashtagTarget(decodeURIComponent(tag[1]));
  if (/^\/search(\/|$)/.test(u.pathname) && u.searchParams.get('q')) return searchTarget(u.searchParams.get('q'));
  throw bad('url must be a TikTok profile (/@username), hashtag (/tag/...) or search (/search?q=...) URL');
}

// Profile-only variant kept for callers that need an account URL.
function normalizeTikTokUrl(raw) {
  const t = normalizeTikTokTarget(raw);
  if (t.kind !== 'profile') throw bad('url must point to a TikTok profile (/@username)');
  return { username: t.username, url: t.url };
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// Maps TikTok item_list JSON to the same post shape fb_get_posts returns (plus views/collects/duration/hashtags).
// Search responses use item_list, profile/hashtag responses use itemList; merged pages may repeat a video.
function mapTikTokItems(json, { username = '', limit = 15, includePinned = false } = {}) {
  const raw = Array.isArray(json?.itemList) ? json.itemList : Array.isArray(json?.item_list) ? json.item_list : [];
  const seen = new Set();
  const items = raw.filter((it) => it && it.id && !seen.has(String(it.id)) && seen.add(String(it.id)));
  const posts = [];
  for (const it of items) {
    if (!it || !it.id) continue;
    const pinned = Boolean(it.isPinnedItem);
    if (pinned && !includePinned) continue;
    const s = it.statsV2 || it.stats || {};
    const author = it.author || {};
    const uid = author.uniqueId || username;
    const created = num(it.createTime);
    posts.push({
      id: String(it.id),
      message: String(it.desc || '').trim(),
      created_time: created ? new Date(created * 1000).toISOString() : new Date().toISOString(),
      created_time_estimated: !created,
      permalink_url: `https://www.tiktok.com/@${uid}/video/${it.id}`,
      author: { id: author.id ? String(author.id) : null, name: author.nickname || uid || null, url: uid ? `https://www.tiktok.com/@${uid}` : null },
      reactions: num(s.diggCount),
      comments: num(s.commentCount),
      shares: num(s.shareCount),
      views: num(s.playCount),
      collects: num(s.collectCount),
      media: [it.video?.cover || it.video?.originCover].filter((x) => typeof x === 'string' && x),
      media_type: it.imagePost ? 'photo' : 'video',
      duration: num(it.video?.duration),
      hashtags: (it.challenges || []).map((c) => c?.title).filter(Boolean),
      is_pinned: pinned,
    });
  }
  posts.sort((a, b) => String(b.created_time).localeCompare(String(a.created_time)));
  return posts.slice(0, Math.max(1, Number(limit) || 15));
}

// TikTok shows "3.7M"/"40.5K" view counts in the grid; DOM fallback only.
function parseCompactCount(text) {
  const m = String(text || '').trim().replace(',', '.').match(/^([\d.]+)\s*([KMB])?/i);
  if (!m) return null;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return Math.round(Number(m[1]) * mult);
}

// Tests shrink the human-like pauses with setTikTokDelayScale(0).
let delayScale = 1;
function setTikTokDelayScale(x) {
  delayScale = x;
}
const humanPause = (lo, hi) => sleep(Math.round((lo + Math.random() * (hi - lo)) * delayScale));

const pageStateScript = (listApi) => `(() => {
  const u = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
  let user = null, status = null;
  try {
    const d = JSON.parse(u.textContent).__DEFAULT_SCOPE__['webapp.user-detail'];
    status = d.statusCode;
    user = d.userInfo && d.userInfo.user ? { id: d.userInfo.user.id, uniqueId: d.userInfo.user.uniqueId, nickname: d.userInfo.user.nickname } : null;
  } catch (e) {}
  return {
    href: location.href,
    status,
    user,
    captcha: Boolean(document.querySelector('#captcha-verify-container, .captcha_verify_container, [class*="captcha_verify"], #tiktok-verify-ele')),
    apiSeen: performance.getEntriesByType('resource').some((e) => e.name.includes(${JSON.stringify(listApi)})),
  };
})()`;

// Replays up to maxPages distinct signed list requests the page made (first page + pages loaded by scrolling)
// and merges their items into TikTok's own JSON shape (or returns an error marker).
const replayListScript = (listApi, maxPages = 1) => `(async () => {
  const all = performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.includes(${JSON.stringify(listApi)}));
  const urls = [...new Set(all)].slice(0, ${Number(maxPages) || 1});
  if (!urls.length) return { error: 'no_list_request' };
  const itemList = []; let status = 0;
  for (const u of urls) {
    const res = await fetch(u, { credentials: 'include' });
    status = res.status;
    try { const j = JSON.parse(await res.text()); itemList.push(...(j.itemList || j.item_list || [])); }
    catch (e) { if (!itemList.length) return { error: 'non_json', status }; }
  }
  return { status, json: { itemList } };
})()`;

// Video cards on profile ("user-post-item"), hashtag ("challenge-item") and search ("search_video-item") pages.
const DOM_VIDEOS_SCRIPT = `(() => {
  const out = []; const seen = new Set();
  const cards = document.querySelectorAll('[data-e2e="user-post-item"], [data-e2e="challenge-item"], [data-e2e="search_video-item"]');
  for (const card of cards) {
    const a = card.querySelector('a[href*="/video/"]');
    if (!a) continue;
    const href = a.href.split('?')[0];
    const m = href.match(/\\/video\\/(\\d+)/);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    const img = card.querySelector('img');
    out.push({ id: m[1], url: href, views: (card.querySelector('[data-e2e="video-views"]') || {}).textContent || '',
      desc: img ? (img.getAttribute('alt') || '') : '', cover: img ? img.getAttribute('src') : null,
      pinned: Boolean(card.querySelector('[data-e2e="video-card-badge"]')) });
  }
  return out;
})()`;

function mapDomVideos(list, { username, limit = 15, includePinned = false }) {
  return (Array.isArray(list) ? list : [])
    .filter((v) => v && v.id && (includePinned || !v.pinned))
    .slice(0, Math.max(1, Number(limit) || 15))
    .map((v) => {
      // Hashtag/search grids mix many authors: read each one from the video URL.
      const uid = String(v.url || '').match(/\/@([^/?#]+)\/video\//)?.[1] || username;
      return {
      id: String(v.id),
      message: String(v.desc || '').trim(),
      created_time: new Date().toISOString(),
      created_time_estimated: true,
      permalink_url: v.url,
      author: { id: null, name: uid || null, url: uid ? `https://www.tiktok.com/@${uid}` : null },
      reactions: null,
      comments: null,
      shares: null,
      views: parseCompactCount(v.views),
      collects: null,
      media: v.cover ? [v.cover] : [],
      media_type: 'video',
      duration: null,
      hashtags: [],
      is_pinned: Boolean(v.pinned),
      };
    });
}

async function fetchTikTokInBrowser({ api, token, profileId, targetUrl, kind = 'profile', keepAliveMs = 0 }) {
  const listApi = LIST_API[kind] || LIST_API.profile;
  const stateScript = pageStateScript(listApi);
  const warm = sessions.get(profileId);
  if (warm) clearTimeout(warm.timer);

  let ok = false;
  const base = `${api}/browser/${encodeURIComponent(profileId)}`;
  const call = async (method, p, data) => {
    const res = await fetch(base + p, {
      method,
      headers: authHeaders(token),
      body: data && JSON.stringify(data),
      signal: AbortSignal.timeout(120000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(`${method} ${p}: ${res.status} ${json.detail ?? json.message ?? ''}`.trim()), { status: res.status });
    }
    return json;
  };
  const evaluate = async (script) => (await call('POST', '/page/evaluate', { script })).result;

  let launched = false;
  try {
    if (!warm) await launchBrowser(call, profileId);
    launched = true;
    for (let tries = 60; ; tries--) {
      try {
        await call('POST', '/page/navigate', { url: targetUrl, wait_until: 'domcontentloaded' });
        break;
      } catch (e) {
        if (e.status !== 503 || tries <= 1) throw e;
        await sleep(1000);
      }
    }
    await humanPause(3000, 5500);

    // Wait for the page's own list call; a short scroll nudges the grid to load if it has not fired yet.
    let state = await evaluate(stateScript);
    for (let i = 0; i < 4 && state && !state.apiSeen && !state.captcha; i++) {
      await evaluate('window.scrollBy(0, 700)').catch(() => {});
      await humanPause(1500, 2500);
      state = await evaluate(stateScript);
    }
    // Search shows ~12 videos per page: scroll twice more so the page loads (and signs) the next pages too.
    if (kind === 'search' && state?.apiSeen && !state.captcha) {
      for (let i = 0; i < 2; i++) {
        await evaluate('window.scrollBy(0, 1600)').catch(() => {});
        await humanPause(1800, 3000);
      }
      state = await evaluate(stateScript);
    }
    if (state?.captcha) {
      throw Object.assign(new Error('tiktok_captcha: verification challenge shown'), { status: 429, noRetry: true });
    }
    if (kind === 'profile' && state && state.status !== null && state.status !== 0 && !state.user) {
      throw Object.assign(new Error(`tiktok_profile_unavailable: statusCode ${state.status}`), { status: 404, noRetry: true });
    }

    let apiJson = null;
    if (state?.apiSeen) {
      const replay = await evaluate(replayListScript(listApi, kind === 'search' ? 3 : 1)).catch(() => null);
      if (replay && replay.json && Array.isArray(replay.json.itemList)) apiJson = replay.json;
    }
    const domVideos = apiJson ? [] : (await evaluate(DOM_VIDEOS_SCRIPT).catch(() => [])) || [];
    ok = true;
    return { finalUrl: state?.href || targetUrl, user: state?.user || null, apiJson, domVideos };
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

async function fetchTikTokPosts(body, { api, token, keepAliveMs = 180000, jitterMs = null, maxConcurrent = 1 }) {
  const raw = body?.url || body?.username || body?.keyword || (body?.hashtag ? `#${cleanTag(body.hashtag)}` : '');
  const target = normalizeTikTokTarget(raw);
  const limit = Math.min(50, Math.max(1, Number(body?.limit) || 15));
  const includePinned = body?.include_pinned === true || String(body?.include_pinned || '').toLowerCase() === 'true';
  const profileId = String(body?.profile_id || DEFAULT_TIKTOK_PROFILE).trim();

  const tracker = recordJobStart({ kind: 'tiktok_feed', type: `tiktok_feed_${target.kind}`, profile_id: profileId, url: target.url });
  try {
    const fetched = await enqueue(profileId, async () => {
      await pace(profileId, true, jitterMs);
      const held = await acquire(maxConcurrent);
      try {
        return await fetchTikTokInBrowser({ api, token, profileId, targetUrl: target.url, kind: target.kind, keepAliveMs });
      } finally {
        if (held) release();
        markJobFinished(profileId);
      }
    });
    const uname = target.kind === 'profile' ? fetched.user?.uniqueId || target.username : '';
    const posts = fetched.apiJson
      ? mapTikTokItems(fetched.apiJson, { username: uname, limit, includePinned })
      : mapDomVideos(fetched.domVideos, { username: uname, limit, includePinned });
    recordJobEnd(tracker, 'success', { postsCount: posts.length });
    let account = { id: null, username: null, name: target.label };
    if (target.kind === 'profile') {
      account = fetched.user
        ? { id: fetched.user.id ? String(fetched.user.id) : null, username: uname, name: fetched.user.nickname || uname }
        : { id: null, username: uname, name: uname };
    }
    return {
      ok: true,
      profile_id: profileId,
      target_url: target.url,
      target_type: `tiktok_${target.kind}`,
      target: { kind: target.kind, label: target.label, hashtag: target.tag || null, keyword: target.keyword || null },
      account,
      method: fetched.apiJson ? 'navigate-item-list-replay' : 'navigate-dom',
      count: posts.length,
      posts: { data: posts },
    };
  } catch (err) {
    recordJobEnd(tracker, 'error', { error: err.message });
    throw err;
  }
}

module.exports = {
  fetchTikTokPosts,
  normalizeTikTokTarget,
  normalizeTikTokUrl,
  mapTikTokItems,
  mapDomVideos,
  parseCompactCount,
  setTikTokDelayScale,
  DEFAULT_TIKTOK_PROFILE,
};
