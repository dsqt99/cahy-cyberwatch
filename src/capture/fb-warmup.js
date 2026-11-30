// Human-like Facebook session warm-up over FoxProfile/Camoufox.
// Opens https://www.facebook.com/ using an already-authenticated profile, verifies the session
// is not on a login/checkpoint wall, performs randomized News Feed scrolls with reading pauses,
// optionally expands "See more", and closes cleanly. Read-only: never Likes or reacts
// (engagement raises checkpoint risk and could react to monitored hostile content).
const { recordJobStart, recordJobEnd } = require('./telemetry');
const {
  sleep,
  authHeaders,
  enqueue,
  sessions,
  keepSessionWarm,
  acquire,
  release,
  markJobFinished,
  AUTH_PROBE_SCRIPT,
  checkAuthProbe,
  assertNotBlocked,
} = require('./sessions');
const { resolveProfileId } = require('./engine');

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function randInt(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function normalizeWarmupOptions(body = {}) {
  const scrollSteps =
    body.scroll_steps != null ? clampInt(body.scroll_steps, 2, 15, 6) : randInt(5, 8);
  const maxSeeMore =
    body.max_see_more != null ? clampInt(body.max_see_more, 0, 4, 2) : randInt(1, 2);
  const minPauseMs = clampInt(body.min_pause_ms, 50, 30000, 3000);
  const maxPauseMs = clampInt(body.max_pause_ms, minPauseMs, 45000, Math.max(minPauseMs, 7500));
  return { scrollSteps, maxSeeMore, minPauseMs, maxPauseMs };
}

async function runWarmupInBrowser({
  api,
  token,
  profileId,
  scrollSteps,
  maxSeeMore,
  minPauseMs,
  maxPauseMs,
  keepAliveMs = 0,
}) {
  const warm = sessions.get(profileId);
  if (warm) clearTimeout(warm.timer);

  let ok = false;
  let launched = false;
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

  const assertAuthenticated = async () =>
    checkAuthProbe(profileId, (await call('POST', '/page/evaluate', { script: AUTH_PROBE_SCRIPT }).catch(() => ({}))).result) ||
    'https://www.facebook.com/';

  try {
    if (!warm) await call('POST', '/launch');
    launched = true;

    for (let tries = 60; ; tries--) {
      try {
        await call('POST', '/page/navigate', { url: 'https://www.facebook.com/', wait_until: 'domcontentloaded' });
        break;
      } catch (e) {
        if (e.status !== 503 || tries <= 1) throw e;
        await sleep(1000);
      }
    }

    // Initial settle pause so feed renders naturally
    await sleep(randInt(minPauseMs, Math.min(maxPauseMs, minPauseMs + 2500)));
    await assertAuthenticated();

    let scrolls = 0;
    let seeMoreClicks = 0;

    for (let i = 0; i < scrollSteps; i++) {
      const delta = randInt(420, 920);
      await call('POST', '/page/evaluate', {
        script: `(() => { window.scrollBy({ top: ${delta}, left: 0, behavior: 'smooth' }); return window.scrollY; })()`,
      });
      scrolls++;

      // Reading pause
      await sleep(randInt(minPauseMs, maxPauseMs));

      // Occasionally expand a visible "See more" / "Xem thêm" button inside a feed article
      if (seeMoreClicks < maxSeeMore && Math.random() < 0.45) {
        const expanded = (
          await call('POST', '/page/evaluate', {
            script: `(() => {
              const btns = Array.from(document.querySelectorAll('[role="article"] [role="button"]'));
              for (const el of btns) {
                const txt = (el.textContent || '').trim().toLowerCase();
                if (txt !== 'xem thêm' && txt !== 'see more') continue;
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0 && r.top > 80 && r.bottom < window.innerHeight - 60) {
                  el.click();
                  return true;
                }
              }
              return false;
            })()`,
          }).catch(() => ({}))
        ).result;
        if (expanded) {
          seeMoreClicks++;
          await sleep(randInt(Math.max(50, Math.floor(minPauseMs * 0.6)), Math.max(100, Math.floor(maxPauseMs * 0.7))));
        }
      }
    }

    const finalUrl = await assertAuthenticated();
    ok = true;
    return {
      final_url: finalUrl,
      actions: {
        scrolls,
        see_more_clicks: seeMoreClicks,
      },
    };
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

async function runFbWarmup(
  body = {},
  {
    api,
    token,
    defaultProfile = '',
    autoProfile = true,
    keepAliveMs = 0,
    maxConcurrent = 1,
  },
) {
  const opts = normalizeWarmupOptions(body);
  let profileId = String(body?.profile_id || defaultProfile || '').trim();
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

  const startedAt = new Date();
  const tracker = recordJobStart({
    kind: 'fb_warmup',
    type: 'fb_warmup',
    profile_id: profileId,
    url: 'https://www.facebook.com/',
  });

  try {
    const out = await enqueue(profileId, async () => {
      assertNotBlocked(profileId);
      const held = await acquire(maxConcurrent);
      try {
        return await runWarmupInBrowser({
          api,
          token,
          profileId,
          ...opts,
          keepAliveMs: body?.keep_alive_ms != null ? clampInt(body.keep_alive_ms, 0, 300000, 0) : keepAliveMs,
        });
      } finally {
        if (held) release();
        markJobFinished(profileId);
      }
    });

    const finishedAt = new Date();
    recordJobEnd(tracker, 'success', out.actions);
    return {
      ok: true,
      profile_id: profileId,
      started_at: startedAt.toISOString(),
      finished_at: finishedAt.toISOString(),
      duration_ms: finishedAt.getTime() - startedAt.getTime(),
      actions: out.actions,
      final_url: out.final_url,
    };
  } catch (err) {
    recordJobEnd(tracker, 'error', { error: err.message });
    throw err;
  }
}

module.exports = {
  runFbWarmup,
  normalizeWarmupOptions,
};
