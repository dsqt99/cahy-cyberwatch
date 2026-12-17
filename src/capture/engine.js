// Screenshot & Facebook Cookie Engine over the FoxProfile REST API.
const fs = require('fs');
const path = require('path');
const { stats, recordJobStart, recordJobEnd, getStats: getRawStats, resetStats } = require('./telemetry');
const {
  sleep,
  authHeaders,
  enqueue,
  getQueuedProfiles,
  sessions,
  stopSession,
  keepSessionWarm,
  stopAllSessions,
  launchBrowser,
  acquire,
  release,
  pace,
  markJobFinished,
  AUTH_PROBE_SCRIPT,
  DISMISS_ANON_MODAL_SCRIPT,
  checkAuthProbe,
  assertNotBlocked,
  unblockProfile,
  getBlockedProfiles,
  holdProfile,
  releaseProfile,
  getHeldProfiles,
} = require('./sessions');
const { NEWS_LOCATE_SCRIPT, newsPrepareScript } = require('./news-locate');

const FB = {
  dir: 'facebook',
  selectors: [
    'div[aria-posinset="1"]',
    'div[role="dialog"] div[role="article"]',
    'div[role="main"] div[role="article"]',
    'div[role="main"]',
  ],
  waitUntil: 'domcontentloaded',
  authWall: true,
  paced: true,
};

const TYPES = {
  fb: FB,
  'fbpđ': FB,
  // locate: crop to headline + article paragraphs (news-locate.js); `body` is only the fallback
  news: { dir: 'news', selectors: ['body'], waitUntil: 'load', locate: true },
  tiktok: {
    dir: 'tiktok',
    selectors: ['div[id="main-content-video_detail"]', 'body'],
    waitUntil: 'domcontentloaded',
    paced: true,
  },
};

// Webhook input ends up in a file path: strip separators and characters Windows rejects.
const safe = (s) => String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '_');

function outputPath(baseDir, type, body) {
  const { dir } = TYPES[type];
  const cleanUrl = String(body.url).split('?')[0].replace(/\/+$/, '');
  const last = cleanUrl.split('/').pop();
  const id = (type === 'news' ? last.split('.')[0] : last) || Math.floor(Date.now() / 1000);
  return path.join(baseDir, `${dir}_${safe(body.source ?? '')}`, `post_${dir}_${safe(id)}.png`);
}

let retryDelayMs = 2000; // backoff base between capture retries (overridable in tests)
function setRetryDelay(ms) {
  retryDelayMs = ms;
}

function getStats() {
  return getRawStats(getQueuedProfiles());
}

// Resolve a usable FoxProfile profile_id when callers omit profile_id.
async function resolveProfileId({ api, token, type, profileId, defaultProfile, autoCreateNews = true }) {
  if (profileId) return String(profileId).trim();
  if (defaultProfile) return String(defaultProfile).trim();

  const res = await fetch(`${api}/profiles`, {
    method: 'GET',
    headers: authHeaders(token),
    signal: AbortSignal.timeout(10000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(`GET /profiles: ${res.status} ${json.detail ?? ''}`.trim()), { status: res.status });
  }

  const list = Array.isArray(json.profiles) ? json.profiles : [];
  const names = list.map((p) => (typeof p === 'string' ? p : p?.name)).filter(Boolean);

  if (names.length > 0) {
    const pattern =
      type === 'news'
        ? /news|bao|default/i
        : type === 'tiktok'
          ? /tiktok|tt/i
          : /fb|facebook/i;
    return names.find((n) => pattern.test(n)) || names[0];
  }

  // Auto-provision an ephemeral-safe default profile for public news scraping when FoxProfile has 0 profiles.
  if (type === 'news' && autoCreateNews) {
    const autoName = 'cahy-news-default';
    const createRes = await fetch(`${api}/profiles`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({
        name: autoName,
        os_type: 'windows',
        timezone: 'Asia/Ho_Chi_Minh',
        locale: 'vi-VN',
        engine: 'camoufox',
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (createRes.ok || createRes.status === 409) return autoName;
  }

  return '';
}

// Locate the article region, load its lazy images, then crop it out of a full-page shot
// (or out of the viewport when the page is taller than foxprofile allows). Null = not found.
async function shootArticle(call) {
  const locate = async () => (await call('POST', '/page/evaluate', { script: NEWS_LOCATE_SCRIPT }).catch(() => ({}))).result;
  const first = await locate();
  if (!first?.ok) return null;
  await call('POST', '/page/evaluate', { script: newsPrepareScript(first.y, first.h) }).catch(() => {});
  await sleep(1500); // lazy images decode after the scroll pass
  const r = await locate();
  if (!r?.ok) return null;

  const px = (v) => Math.max(0, Math.round(v * (r.d || 1)));
  let shot, y = r.y, h = r.h;
  try {
    shot = await call('GET', '/page/screenshot', null, { full_page: true, format: 'json' });
  } catch {
    const sy = (await call('POST', '/page/evaluate', { script: `(scrollTo(0, ${Math.floor(r.y)}), scrollY)` })).result || 0;
    await sleep(300);
    shot = await call('GET', '/page/screenshot', null, { full_page: false, format: 'json' });
    y = r.y - sy;
    h = Math.min(r.h, r.vh - y);
  }
  const rect = { x: px(r.x), y: px(y), width: Math.max(1, px(r.w)), height: Math.max(1, px(h)) };
  return { selector: 'news-article', rect, png: Buffer.from(shot.png_base64, 'base64') };
}

async function shoot({ api, token, type, body, keepAliveMs = 0 }) {
  const t = TYPES[type];
  const key = body.profile_id;
  const warm = sessions.get(key);
  if (warm) clearTimeout(warm.timer);

  let ok = false;
  const base = `${api}/browser/${encodeURIComponent(body.profile_id)}`;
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

  let launched = false;
  try {
    if (!warm) await launchBrowser(call, body.profile_id);
    launched = true;

    // launch answers 202 when the browser takes longer than foxprofile's wait; page calls then get 503 until it is up.
    for (let tries = 60; ; tries--) {
      try {
        await call('POST', '/page/navigate', { url: body.url, wait_until: t.waitUntil });
        break;
      } catch (e) {
        if (e.status !== 503 || tries <= 1) throw e;
        await sleep(1000);
      }
    }

    // A logged-out / checkpointed session either redirects to /login|/checkpoint OR shows a login modal on public posts.
    const allowAnonymous =
      body.allow_anonymous === true || String(body.allow_anonymous || '').toLowerCase() === 'true';
    if (t.authWall) {
      if (allowAnonymous) {
        await sleep(1500);
        const curHref = (await call('POST', '/page/evaluate', { script: 'location.href' }).catch(() => ({}))).result;
        if (typeof curHref === 'string' && /facebook\.com\/(login|checkpoint|recover)|[?&/]login\.php/i.test(curHref)) {
          throw Object.assign(new Error(`anonymous_login_wall: ${curHref.split('?')[0]}`), {
            status: 403,
            noRetry: true,
          });
        }
        await call('POST', '/page/evaluate', { script: DISMISS_ANON_MODAL_SCRIPT }).catch(() => {});
      } else {
        checkAuthProbe(body.profile_id, (await call('POST', '/page/evaluate', { script: AUTH_PROBE_SCRIPT }).catch(() => ({}))).result);
      }
    }

    // News: crop to the article (headline, lead, paragraphs) instead of the whole site.
    if (t.locate) {
      const found = await shootArticle(call);
      if (found) {
        ok = true;
        return found;
      }
    }

    let selector = null;
    for (const [i, sel] of t.selectors.entries()) {
      try {
        await call('POST', '/page/wait', { selector: sel, timeout: i === 0 ? 20000 : 5000 });
        selector = sel;
        break;
      } catch {
        // try next selector
      }
    }
    if (!selector) throw new Error('no element matched: ' + t.selectors.join(' | '));

    // Facebook may re-render after the wait: fall back to the next selectors instead of crashing on null.
    const candidates = t.selectors.slice(t.selectors.indexOf(selector));
    const rectScript = `(() => {
      const el = ${JSON.stringify(candidates)}.map((s) => document.querySelector(s)).find(Boolean);
      if (!el) throw new Error('post element disappeared after load');
      el.scrollIntoView({ block: 'start' });
      // Hide fixed/sticky bars (dialog titles, group headers, login banners) that now sit on top of the element.
      const er = el.getBoundingClientRect();
      for (const o of document.querySelectorAll('body *')) {
        if (o.contains(el) || el.contains(o)) continue;
        const pos = getComputedStyle(o).position;
        if (pos !== 'fixed' && pos !== 'sticky') continue;
        const b = o.getBoundingClientRect();
        if (b.width && b.height && b.bottom > er.top && b.top < er.bottom && b.right > er.left && b.left < er.right) {
          o.style.visibility = 'hidden';
        }
      }
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, sx: scrollX, sy: scrollY, w: r.width, h: r.height,
               vw: innerWidth, vh: innerHeight, d: devicePixelRatio };
    })()`;
    await call('POST', '/page/evaluate', { script: rectScript });
    await sleep(1500); // let lazy images inside the element load after scrolling
    const r = (await call('POST', '/page/evaluate', { script: rectScript })).result;

    // Full page keeps tall elements whole; foxprofile refuses pages over 16384px, then use the viewport.
    let shot, x, y, w, h;
    try {
      shot = await call('GET', '/page/screenshot', null, { full_page: true, format: 'json' });
      [x, y, w, h] = [r.x + r.sx, r.y + r.sy, r.w, r.h];
    } catch {
      shot = await call('GET', '/page/screenshot', null, { full_page: false, format: 'json' });
      x = Math.max(0, r.x);
      y = Math.max(0, r.y);
      w = Math.min(r.x + r.w, r.vw) - x;
      h = Math.min(r.y + r.h, r.vh) - y;
    }

    const px = (v) => Math.max(0, Math.round(v * r.d));
    const rect = { x: px(x), y: px(y), width: Math.max(1, px(w)), height: Math.max(1, px(h)) };
    ok = true;
    return { selector, rect, png: Buffer.from(shot.png_base64, 'base64') };
  } finally {
    if (launched) {
      if (ok && keepAliveMs > 0) {
        keepSessionWarm(key, api, token, keepAliveMs);
      } else {
        sessions.delete(key);
        await call('POST', '/stop').catch(() => {});
      }
    }
  }
}

const isPermanent = (e) => e.noRetry || (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429);

// crop(pngBuffer, rect) -> pngBuffer; injected so this module runs outside Electron in tests.
async function handle(type, body, opts) {
  const {
    api,
    token,
    screenshotDir,
    crop,
    defaultProfile = '',
    autoProfile = false,
    keepAliveMs = 0,
    retries = 0,
    jitterMs = null,
    maxConcurrent = 0,
  } = opts;
  if (!TYPES[type]) throw Object.assign(new Error(`unknown type: ${type}`), { status: 404 });
  if (!/^https?:\/\//i.test(String(body.url ?? ''))) {
    throw Object.assign(new Error('url must be http(s)'), { status: 400 });
  }

  const allowAnonymous =
    body.allow_anonymous === true || String(body.allow_anonymous || '').toLowerCase() === 'true';
  const fallbackAnonymous =
    body.fallback_anonymous === true || String(body.fallback_anonymous || '').toLowerCase() === 'true';
  let profileId = body.profile_id || (allowAnonymous && TYPES[type].authWall ? 'fb-public-anon' : defaultProfile);
  if (!profileId && autoProfile) {
    profileId = await resolveProfileId({ api, token, type, profileId: '', defaultProfile });
  }
  if (!profileId) throw Object.assign(new Error('profile_id is required'), { status: 400 });
  if (allowAnonymous && TYPES[type].authWall && defaultProfile && profileId === defaultProfile && profileId !== 'fb-public-anon') {
    throw Object.assign(new Error(`cannot run allow_anonymous on authenticated profile ${profileId}`), {
      status: 400,
    });
  }

  const resolvedBody = { ...body, profile_id: profileId };
  const file = outputPath(screenshotDir, type, resolvedBody);

  stats.totalCaptures++;
  const tracker = recordJobStart({
    kind: 'screenshot',
    type,
    profile_id: profileId,
    url: String(body.url),
    source: String(body.source ?? ''),
  });

  try {
    const { rect, png } = await enqueue(profileId, async () => {
      if (TYPES[type].authWall && !allowAnonymous) assertNotBlocked(profileId);
      await pace(profileId, Boolean(TYPES[type].paced), jitterMs);
      const held = await acquire(maxConcurrent);
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            return await shoot({ api, token, type, body: resolvedBody, keepAliveMs });
          } catch (e) {
            if (attempt >= retries || isPermanent(e)) throw e;
            tracker.entry.retries = attempt + 1;
            await sleep(retryDelayMs * (attempt + 1));
          }
        }
      } finally {
        if (held) release();
        markJobFinished(profileId);
      }
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, crop(png, rect));
    stats.totalSuccess++;
    recordJobEnd(tracker, 'success', { outputFile: file });
    return [{ outputFilePath: [file] }]; // same shape as n8n Aggregate + Respond to Webhook
  } catch (e) {
    stats.totalFailed++;
    recordJobEnd(tracker, 'error', { error: e.message });
    if (
      TYPES[type].authWall &&
      !allowAnonymous &&
      fallbackAnonymous &&
      profileId !== 'fb-public-anon' &&
      (e.status === 401 || e.status === 423)
    ) {
      const fallbackOut = await handle(
        type,
        { ...body, profile_id: 'fb-public-anon', allow_anonymous: true, fallback_anonymous: false },
        opts,
      );
      fallbackOut[0] = {
        ...fallbackOut[0],
        fallback_used: true,
        fallback_from: profileId,
        fallback_reason: e.message,
      };
      return fallbackOut;
    }
    throw e;
  }
}

// Export Facebook cookies (incl. httpOnly c_user & xs) from a stopped FoxProfile profile.
async function exportFbCookie(body, { api, token, defaultProfile = '', autoProfile = false }) {
  let profileId = body?.profile_id || defaultProfile;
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
  if (!profileId) {
    return { ok: false, profile_id: '', error: 'profile_id is required' };
  }

  stats.totalCookieExports++;
  const tracker = recordJobStart({
    kind: 'cookie_export',
    type: 'fb_cookie',
    profile_id: profileId,
    url: 'https://www.facebook.com',
  });

  try {
    const result = await enqueue(profileId, async () => {
      // Cookie export needs a stopped profile: close any warm screenshot session first.
      if (await stopSession(profileId)) await sleep(1500);
      const res = await fetch(`${api}/profiles/${encodeURIComponent(profileId)}/cookies?format=json`, {
        method: 'GET',
        headers: authHeaders(token),
        signal: AbortSignal.timeout(90000),
      });
      const text = await res.text();
      let parsed;
      try {
        parsed = text ? JSON.parse(text) : [];
      } catch {
        parsed = null;
      }
      if (!res.ok) {
        const detail = (parsed && (parsed.detail || parsed.error || parsed.message)) || text || `HTTP ${res.status}`;
        return { ok: false, profile_id: profileId, error: String(detail) };
      }
      const allCookies = Array.isArray(parsed) ? parsed : [];
      const fbCookies = allCookies.filter(
        (c) => c && typeof c.domain === 'string' && /facebook\.com$/i.test(c.domain.replace(/^\./, '')),
      );
      const jar = Object.fromEntries(fbCookies.map((c) => [c.name, c.value]));
      const missing = ['c_user', 'xs'].filter((k) => !jar[k]);
      if (missing.length > 0) {
        return {
          ok: false,
          profile_id: profileId,
          error: `missing cookies: ${missing.join(',')}`,
          total_cookies: fbCookies.length,
        };
      }
      return {
        ok: true,
        profile_id: profileId,
        c_user: String(jar.c_user),
        cookie: fbCookies.map((c) => `${c.name}=${c.value}`).join('; '),
        total_cookies: fbCookies.length,
      };
    });

    recordJobEnd(tracker, result.ok ? 'success' : 'error', result.ok ? { c_user: result.c_user } : { error: result.error });
    return result;
  } catch (e) {
    recordJobEnd(tracker, 'error', { error: e.message });
    return { ok: false, profile_id: profileId, error: e.message };
  }
}

// Delete screenshots older than `days` (0 = disabled). Returns the number of removed files.
function cleanupOldScreenshots(dir, days, now = Date.now()) {
  const maxAge = Number(days) * 86400000;
  if (!dir || !(maxAge > 0) || !fs.existsSync(dir)) return 0;
  let removed = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
        try {
          if (fs.readdirSync(p).length === 0) fs.rmdirSync(p);
        } catch {}
      } else if (/\.(png|jpe?g|webp)$/i.test(e.name)) {
        try {
          if (now - fs.statSync(p).mtimeMs > maxAge) {
            fs.unlinkSync(p);
            removed++;
          }
        } catch {}
      }
    }
  };
  walk(dir);
  return removed;
}

module.exports = {
  setRetryDelay,
  stopAllSessions,
  cleanupOldScreenshots,
  handle,
  exportFbCookie,
  resolveProfileId,
  outputPath,
  getStats,
  resetStats,
  TYPES,
  unblockProfile,
  getBlockedProfiles,
  holdProfile,
  releaseProfile,
  getHeldProfiles,
};
