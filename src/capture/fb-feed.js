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
        permalink_url: extractPermalink(obj, postId, fallbackUrl),
      });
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
    if (postId && message) {
      out.push({ id: postId, message, permalink_url: permalink });
    }
  }
  return out;
})()`;

function mergePosts(ssrPosts, domPosts, limit) {
  const seenIds = new Set();
  const seenMsgs = new Set();
  const merged = [];
  for (const p of [...(ssrPosts || []), ...(domPosts || [])]) {
    if (!p || !p.id) continue;
    const idKey = String(p.id).trim();
    const msgKey = String(p.message || '').trim().slice(0, 80);
    if (seenIds.has(idKey) || (msgKey && seenMsgs.has(msgKey))) continue;
    seenIds.add(idKey);
    if (msgKey) seenMsgs.add(msgKey);
    merged.push({
      id: idKey,
      message: String(p.message || '').trim(),
      created_time: p.created_time || new Date().toISOString(),
      permalink_url: p.permalink_url || `https://www.facebook.com/posts/${idKey}`,
    });
  }
  merged.sort((a, b) => String(b.created_time).localeCompare(String(a.created_time)));
  return merged.slice(0, Math.max(1, Number(limit) || 15));
}

async function fetchFeedInBrowser({ api, token, profileId, targetUrl, keepAliveMs = 0, allowAnonymous = false }) {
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
    if (!warm) await call('POST', '/launch');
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
      const domRes = (await call('POST', '/page/evaluate', { script: DOM_ARTICLES_SCRIPT }).catch(() => ({}))).result;
      if (Array.isArray(domRes)) domArticles = domRes;
    } else {
      checkAuthProbe(profileId, String(got.href || ''));
    }

    ok = true;
    return { finalUrl: got.href || targetUrl, html: got.html, domArticles };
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

async function fetchFbPosts(
  body,
  {
    api,
    token,
    defaultProfile = '',
    autoProfile = true,
    keepAliveMs = 180000,
    jitterMs = null,
    maxConcurrent = 1,
  },
) {
  const targetType = detectTargetType(body?.url, body?.type);
  const targetUrl = normalizeTargetUrl(body?.url, targetType);
  const limit = Math.min(30, Math.max(1, Number(body?.limit) || 15));
  const allowAnonymous = body?.allow_anonymous === true || String(body?.allow_anonymous || '').toLowerCase() === 'true';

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
        return await fetchFeedInBrowser({ api, token, profileId, targetUrl, keepAliveMs, allowAnonymous });
      } finally {
        if (held) release();
        markJobFinished(profileId);
      }
    });

    const ssrItems = extractPostsFromCometHtml(fetched.html, { targetUrl: fetched.finalUrl || targetUrl, limit });
    const items = allowAnonymous ? mergePosts(ssrItems, fetched.domArticles, limit) : ssrItems;
    recordJobEnd(tracker, 'success', { postsCount: items.length });

    return {
      ok: true,
      profile_id: profileId,
      target_url: fetched.finalUrl || targetUrl,
      target_type: targetType,
      method: allowAnonymous ? 'anonymous-navigate-ssr' : 'navigate-ssr',
      count: items.length,
      posts: { data: items },
    };
  } catch (err) {
    recordJobEnd(tracker, 'error', { error: err.message });
    throw err;
  }
}

module.exports = {
  fetchFbPosts,
  setFeedDelayScale,
  extractPostsFromCometHtml,
  mergePosts,
  detectTargetType,
  normalizeTargetUrl,
};
