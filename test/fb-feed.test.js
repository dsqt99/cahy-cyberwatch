const test = require('node:test');
const assert = require('node:assert');
const { extractPostsFromCometHtml, detectTargetType, normalizeTargetUrl, fetchFbPosts, stopAllSessions, setFeedDelayScale } = require('../src/capture');

setFeedDelayScale(0);

// Runs the real in-page extraction script against a stub DOM holding the SSR <script> blocks of `html`.
function runInPage(script, html, href) {
  const blocks = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => ({ textContent: m[1] }));
  blocks.push({ textContent: '{"unrelated":true}' });
  const document = { querySelectorAll: () => blocks };
  return new Function('document', 'location', `return ${script}`)(document, { href });
}
const { createWebhookServer } = require('../src/server');

const realFetch = global.fetch;

const SAMPLE_SSR_HTML = `<!doctype html><html><body>
<script type="application/json" data-sjs>
{
  "require": [[
    "ScheduledServerJS", "handle", null, [{
      "__bbox": {
        "result": {
          "data": {
            "node": {
              "group_feed": {
                "edges": [
                  {
                    "node": {
                      "__typename": "Story",
                      "post_id": "111222333",
                      "wwwURL": "https://www.facebook.com/groups/testgrp/posts/111222333/?ref=share",
                      "comet_sections": {
                        "content": {
                          "story": {
                            "message": { "text": "Bài viết cũ hơn" }
                          }
                        },
                        "context_layout": {
                          "story": {
                            "comet_sections": {
                              "metadata": [{ "story": { "creation_time": 1732400000 } }]
                            }
                          }
                        }
                      }
                    }
                  },
                  {
                    "node": {
                      "__typename": "Story",
                      "post_id": "444555666",
                      "creation_time": 1732500000,
                      "message": { "text": "Bài viết mới nhất" },
                      "permalink_url": "https://www.facebook.com/groups/testgrp/posts/444555666/"
                    }
                  },
                  {
                    "node": {
                      "__typename": "Story",
                      "post_id": "444555666",
                      "creation_time": 1732500000,
                      "message": { "text": "Duplicate should be ignored" }
                    }
                  }
                ]
              }
            }
          }
        }
      }
    }]
  ]]
}
</script>
</body></html>`;

test('extractPostsFromCometHtml extracts, deduplicates, strips query strings, and sorts newest-first', () => {
  const posts = extractPostsFromCometHtml(SAMPLE_SSR_HTML, {
    targetUrl: 'https://www.facebook.com/groups/testgrp',
    limit: 10,
  });
  assert.strictEqual(posts.length, 2);
  assert.strictEqual(posts[0].id, '444555666');
  assert.strictEqual(posts[0].message, 'Bài viết mới nhất');
  assert.strictEqual(posts[1].id, '111222333');
  assert.strictEqual(posts[1].message, 'Bài viết cũ hơn');
  assert.strictEqual(posts[1].permalink_url, 'https://www.facebook.com/groups/testgrp/posts/111222333/');
});

test('detectTargetType and normalizeTargetUrl add chronological sort for groups and reject non-fb URLs', () => {
  assert.strictEqual(detectTargetType('https://m.facebook.com/groups/abc'), 'group');
  assert.strictEqual(detectTargetType('https://facebook.com/thongtinchinhphu'), 'page');
  assert.strictEqual(
    normalizeTargetUrl('https://m.facebook.com/groups/abc', 'group'),
    'https://www.facebook.com/groups/abc?sorting_setting=CHRONOLOGICAL',
  );
  assert.throws(() => normalizeTargetUrl('https://vnexpress.net/abc', 'page'), /facebook\.com/);
});

test('fetchFbPosts reuses warm Camoufox session and detects login wall with 401', async () => {
  const calls = [];
  let loggedOut = false;

  global.fetch = async (url, init = {}) => {
    const u = String(url);
    const parsed = new URL(u);
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push(`${init.method || 'GET'} ${parsed.pathname}`);

    if (parsed.pathname.endsWith('/navigate')) calls.push(`NAV ${body.url}`);
    if (parsed.pathname.endsWith('/launch') || parsed.pathname.endsWith('/navigate') || parsed.pathname.endsWith('/stop') || parsed.pathname.endsWith('/press')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (parsed.pathname.endsWith('/evaluate')) {
      if (body.script.includes('hasLoginForm')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ result: { href: 'https://www.facebook.com/', hasLoginForm: loggedOut } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: runInPage(body.script, SAMPLE_SSR_HTML, 'https://www.facebook.com/groups/testgrp') }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  try {
    const r1 = await fetchFbPosts(
      { url: 'https://www.facebook.com/groups/testgrp', profile_id: 'fb-warm-test', limit: 5 },
      { api: 'http://fox.test/api/v1', token: 't', keepAliveMs: 60000 },
    );
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.count, 2);
    assert.strictEqual(r1.posts.data[0].id, '444555666');

    const launchesAfterFirst = calls.filter((c) => c.endsWith('/launch')).length;
    assert.strictEqual(launchesAfterFirst, 1);
    // Cold start visits the home feed, then really navigates to the target and scrolls with trusted keys.
    const navs = calls.filter((c) => c.startsWith('NAV '));
    assert.deepStrictEqual(navs, ['NAV https://www.facebook.com/', 'NAV https://www.facebook.com/groups/testgrp?sorting_setting=CHRONOLOGICAL']);
    assert.ok(calls.some((c) => c.endsWith('/press')));
    assert.strictEqual(r1.method, 'navigate-ssr');

    // Second call reuses the warm session: no relaunch, no extra home-feed visit
    const r2 = await fetchFbPosts(
      { url: 'https://www.facebook.com/groups/testgrp', profile_id: 'fb-warm-test', limit: 5 },
      { api: 'http://fox.test/api/v1', token: 't', keepAliveMs: 60000 },
    );
    assert.strictEqual(r2.count, 2);
    assert.strictEqual(calls.filter((c) => c.endsWith('/launch')).length, 1);
    assert.strictEqual(calls.filter((c) => c === 'NAV https://www.facebook.com/').length, 1);

    // Logged-out modal triggers 401 facebook_login_required
    loggedOut = true;
    await assert.rejects(
      () =>
        fetchFbPosts(
          { url: 'https://www.facebook.com/groups/testgrp', profile_id: 'fb-warm-test' },
          { api: 'http://fox.test/api/v1', token: 't', keepAliveMs: 60000 },
        ),
      (err) => err.status === 401 && /facebook_login_required/.test(err.message),
    );
  } finally {
    await stopAllSessions();
    global.fetch = realFetch;
  }
});

test('HTTP server exposes /webhook/fb_get_posts cleanly', async () => {
  const srv = createWebhookServer({
    getConfig: () => ({
      foxprofilePort: 18999,
      foxprofileToken: 'tok',
      defaultProfile: 'fb-http-test',
      webhookPort: 0,
      screenshotDir: '.',
      browserIdleSeconds: 0,
    }),
    crop: (b) => b,
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith(`http://127.0.0.1:${port}`)) return realFetch(url, init);
    const parsed = new URL(u);
    const body = init.body ? JSON.parse(init.body) : {};
    if (parsed.pathname.endsWith('/evaluate')) {
      if (body.script.includes('hasLoginForm')) {
        return { ok: true, status: 200, json: async () => ({ result: { href: 'https://www.facebook.com/', hasLoginForm: false } }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: runInPage(body.script, SAMPLE_SSR_HTML, 'https://www.facebook.com/groups/testgrp') }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const res = await realFetch(`http://127.0.0.1:${port}/webhook/fb_get_posts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.facebook.com/groups/testgrp', limit: 1 }),
    });
    const json = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(json.ok, true);
    assert.strictEqual(json.profile_id, 'fb-http-test');
    assert.strictEqual(json.count, 1);
    assert.strictEqual(json.posts.data[0].id, '444555666');
  } finally {
    await stopAllSessions();
    global.fetch = realFetch;
    await new Promise((r) => srv.close(r));
  }
});

test('allow_anonymous rejects default authenticated profile and skips home auth wall for public pages', async () => {
  await assert.rejects(
    () =>
      fetchFbPosts(
        { url: 'https://www.facebook.com/publicpage', profile_id: 'fb-hungyen-main', allow_anonymous: true },
        { api: 'http://fox.test/api/v1', token: 't', defaultProfile: 'fb-hungyen-main' },
      ),
    (err) => err.status === 400 && /cannot run allow_anonymous/.test(err.message),
  );

  const navs = [];
  global.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const body = init.body ? JSON.parse(init.body) : {};
    if (parsed.pathname.endsWith('/navigate')) navs.push(body.url);
    if (parsed.pathname.endsWith('/evaluate')) {
      if (body.script.includes('closeSelectors')) return { ok: true, status: 200, json: async () => ({ result: true }) };
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: runInPage(body.script, SAMPLE_SSR_HTML, 'https://www.facebook.com/publicpage') }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const res = await fetchFbPosts(
      { url: 'https://www.facebook.com/publicpage', allow_anonymous: true, limit: 5 },
      { api: 'http://fox.test/api/v1', token: 't', defaultProfile: 'fb-hungyen-main', keepAliveMs: 0 },
    );
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.profile_id, 'fb-public-anon');
    assert.strictEqual(res.method, 'anonymous-navigate-ssr');
    assert.deepStrictEqual(navs, ['https://www.facebook.com/publicpage']);
  } finally {
    await stopAllSessions();
    global.fetch = realFetch;
  }
});

test('mergePosts combines SSR and DOM articles without duplicates', () => {
  const { mergePosts } = require('../src/capture/fb-feed');
  const out = mergePosts(
    [{ id: '111', message: 'Post one', created_time: '2026-11-30T01:00:00.000Z', permalink_url: 'https://www.facebook.com/p/111' }],
    [
      { id: '111', message: 'Post one duplicate', permalink_url: 'https://www.facebook.com/p/111' },
      { id: '222', message: 'Post two from DOM scroll', permalink_url: 'https://www.facebook.com/p/222' },
    ],
    5,
  );
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual(out.map((p) => p.id).sort(), ['111', '222']);
});
