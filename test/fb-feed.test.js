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

test('extractStoryDetails reads author, engagement and media from a Comet story', () => {
  const { extractStoryDetails } = require('../src/capture/fb-feed');
  const story = {
    __typename: 'Story',
    post_id: '999',
    comet_sections: {
      context_layout: { story: { comet_sections: { actor_photo: { story: { actors: [{ __typename: 'Page', id: '42', name: 'Beat Hưng Yên', url: 'https://www.facebook.com/beat.hy88999?ref=x' }] } } } } },
      content: { story: { attachments: [{ styles: { attachment: { media: { __typename: 'Photo', photo_image: { uri: 'https://scontent.xx.fbcdn.net/a.jpg' } } } } }] } },
      feedback: {
        story: {
          feedback_context: {
            feedback_target_with_context: {
              comet_ufi_summary_and_actions_renderer: {
                feedback: { reaction_count: { count: 120 }, share_count: { count: 7 }, comment_rendering_instance: { comments: { total_count: 33 } } },
              },
            },
          },
        },
      },
      // A re-shared story must not leak its own counters into this one.
      attached_story: { post_id: '111', reaction_count: { count: 99999 } },
    },
  };
  const d = extractStoryDetails(story);
  assert.deepStrictEqual(d.author, { id: '42', name: 'Beat Hưng Yên', url: 'https://www.facebook.com/beat.hy88999' });
  assert.strictEqual(d.reactions, 120);
  assert.strictEqual(d.comments, 33);
  assert.strictEqual(d.shares, 7);
  assert.deepStrictEqual(d.media, ['https://scontent.xx.fbcdn.net/a.jpg']);
  assert.strictEqual(d.media_type, 'photo');
});

test('extractStoryDetails leaves unknown fields empty', () => {
  const { extractStoryDetails } = require('../src/capture/fb-feed');
  const d = extractStoryDetails({ post_id: '1', message: { text: 'x' } });
  assert.deepStrictEqual(d, { author: null, reactions: null, comments: null, shares: null, media: [], media_type: 'text' });
});

test('mergePosts keeps enriched fields', () => {
  const { mergePosts } = require('../src/capture/fb-feed');
  const out = mergePosts([{ id: '1', message: 'm', author: { name: 'A' }, reactions: 5, media: ['u'], media_type: 'photo' }], [], 5);
  assert.strictEqual(out[0].author.name, 'A');
  assert.strictEqual(out[0].reactions, 5);
  assert.strictEqual(out[0].comments, null);
});

test('mergePosts drops DOM copies of SSR posts that differ only by emoji, keeping the SSR one', () => {
  const { mergePosts } = require('../src/capture/fb-feed');
  const link = 'https://www.facebook.com/beat.hy88999/posts/pfbid02rnX';
  const out = mergePosts(
    [{ id: '1595165365992641', message: '‼Cầu Cốc - Thượng Hồng lúc này.', created_time: '2026-11-30T15:09:46.000Z', permalink_url: link, reactions: 153 }],
    [
      { id: 'pfbid02rnX', message: 'Cầu Cốc - Thượng Hồng lúc này. ', permalink_url: link + '?ref=x' },
      { id: 'pfbidOTHER', message: 'Bài khác chỉ có trên DOM', permalink_url: 'https://www.facebook.com/beat.hy88999/posts/pfbidOTHER' },
    ],
    5,
  );
  assert.strictEqual(out.length, 2);
  const ssr = out.find((p) => p.id === '1595165365992641');
  assert.strictEqual(ssr.reactions, 153);
  assert.strictEqual(ssr.created_time_estimated, false);
  assert.strictEqual(out.find((p) => p.id === 'pfbidOTHER').created_time_estimated, true);
});

test('DOM-only posts are found and enriched from their permalink SSR story', () => {
  const { domOnlyPosts, pickPermalinkStory, enrichFromPermalink, mergePosts } = require('../src/capture/fb-feed');
  const ssr = [{ id: '111', message: 'Tin đã có trong SSR', permalink_url: 'https://www.facebook.com/p/posts/111', created_time: '2026-11-30T01:00:00.000Z' }];
  const dom = [
    { id: '111', message: 'Tin đã có trong SSR', permalink_url: 'https://www.facebook.com/p/posts/111' },
    { id: 'pfbidAAA', message: '‼ Tin đã có trong SSR', permalink_url: 'https://www.facebook.com/p/posts/pfbidAAA' },
    { id: 'pfbidBBB', message: 'CÔNG AN: VUA MỌI NGHỀ 1. Đuổi dân…', message_truncated: true, permalink_url: 'https://www.facebook.com/p/posts/pfbidBBB', media: ['x.jpg'], media_type: 'photo' },
  ];
  const pending = domOnlyPosts(ssr, dom);
  assert.deepStrictEqual(pending.map((p) => p.id), ['pfbidBBB']);

  // Permalink page: numeric id, full text, real time and counters
  const page = [
    { id: '999', message: 'Bài khác trên trang', created_time: '2026-11-01T00:00:00.000Z' },
    { id: '122234949902375990', message: 'CÔNG AN: VUA MỌI NGHỀ\n1. Đuổi dân từ nội thành ra ngoài thành.\n2. Bỏ cơ quan…', created_time: '2026-11-30T04:30:55.000Z', reactions: 89, comments: 16, shares: 3, media: [], media_type: 'text' },
  ];
  const story = pickPermalinkStory(pending[0], page);
  assert.strictEqual(story.id, '122234949902375990');
  const full = enrichFromPermalink(pending[0], story);
  assert.strictEqual(full.id, 'pfbidBBB', 'keeps the DOM id and link used for dedupe');
  assert.strictEqual(full.permalink_url, 'https://www.facebook.com/p/posts/pfbidBBB');
  assert.ok(full.message.startsWith('CÔNG AN: VUA MỌI NGHỀ\n1.') && full.message.length > pending[0].message.length);
  assert.strictEqual(full.message_truncated, false);
  assert.deepStrictEqual([full.reactions, full.comments, full.shares], [89, 16, 3]);
  assert.deepStrictEqual(full.media, ['x.jpg'], 'DOM media kept when the story has none');
  const merged = mergePosts(ssr, [full], 10).find((p) => p.id === 'pfbidBBB');
  assert.strictEqual(merged.created_time, '2026-11-30T04:30:55.000Z');
  assert.strictEqual(merged.created_time_estimated, false);

  // No matching story and several on the page: keep the DOM copy
  assert.strictEqual(pickPermalinkStory({ id: 'x', message: 'không khớp gì' }, page), null);
  // A single story without a timestamp is useless
  assert.strictEqual(pickPermalinkStory({ id: 'x', message: 'abc' }, [{ id: '1', message: 'abc' }]), null);
});

test('fallback_anonymous switches public pages to fb-public-anon on 401/423 without falling back for groups', async () => {
  const { unblockProfile } = require('../src/capture');
  const launchedProfiles = [];
  global.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const body = init.body ? JSON.parse(init.body) : {};
    const match = parsed.pathname.match(/\/browser\/([^/]+)\//);
    const prof = match ? decodeURIComponent(match[1]) : '';
    if (parsed.pathname.endsWith('/launch')) launchedProfiles.push(prof);
    if (parsed.pathname.endsWith('/evaluate')) {
      if (prof === 'fb-hungyen-main') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: { href: 'https://www.facebook.com/login/', title: 'Log in', hasLoginForm: true, hasLoginModal: false, isCheckpoint: false },
          }),
        };
      }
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
    unblockProfile('fb-hungyen-main');
    // 1. Auth wall (401) on fb-hungyen-main -> trips breaker and falls back to fb-public-anon
    const res1 = await fetchFbPosts(
      { url: 'https://www.facebook.com/publicpage', profile_id: 'fb-hungyen-main', allow_anonymous: false, fallback_anonymous: true, limit: 5 },
      { api: 'http://fox.test/api/v1', token: 't', defaultProfile: 'fb-hungyen-main', keepAliveMs: 0 },
    );
    assert.strictEqual(res1.ok, true);
    assert.strictEqual(res1.profile_id, 'fb-public-anon');
    assert.strictEqual(res1.fallback_used, true);
    assert.strictEqual(res1.fallback_from, 'fb-hungyen-main');
    assert.ok(launchedProfiles.includes('fb-hungyen-main'));
    assert.ok(launchedProfiles.includes('fb-public-anon'));

    // 2. Subsequent call while fb-hungyen-main is still blocked (423) -> immediately falls back without launching fb-hungyen-main again
    const prevCount = launchedProfiles.length;
    const res2 = await fetchFbPosts(
      { url: 'https://www.facebook.com/publicpage', profile_id: 'fb-hungyen-main', allow_anonymous: false, fallback_anonymous: true, limit: 5 },
      { api: 'http://fox.test/api/v1', token: 't', defaultProfile: 'fb-hungyen-main', keepAliveMs: 0 },
    );
    assert.strictEqual(res2.ok, true);
    assert.strictEqual(res2.fallback_used, true);
    assert.strictEqual(res2.profile_id, 'fb-public-anon');
    assert.strictEqual(launchedProfiles[prevCount], 'fb-public-anon');

    // 3. Group URL must NOT fall back to anonymous even when fallback_anonymous is true
    await assert.rejects(
      () =>
        fetchFbPosts(
          { url: 'https://www.facebook.com/groups/privategrp', profile_id: 'fb-hungyen-main', allow_anonymous: false, fallback_anonymous: true, limit: 5 },
          { api: 'http://fox.test/api/v1', token: 't', defaultProfile: 'fb-hungyen-main', keepAliveMs: 0 },
        ),
      (err) => err.status === 423,
    );
  } finally {
    unblockProfile('fb-hungyen-main');
    await stopAllSessions();
    global.fetch = realFetch;
  }
});

test('detectGroupNotJoined recognises a private group with a Join Group button (EN/VI) and ignores joined groups', () => {
  const { detectGroupNotJoined } = require('../src/capture/fb-feed');
  const en = 'Find friends\nTự Do\nPrivate group\n·\n4.6K members\nJoin Group\nShare\nAbout';
  assert.deepStrictEqual(detectGroupNotJoined(en, 'Tự Do | Facebook'), { not_joined: true, group_name: 'Tự Do' });
  const vi = 'Nhóm riêng tư\n4,6K thành viên\nTham gia nhóm\nChia sẻ';
  assert.strictEqual(detectGroupNotJoined(vi, '')?.not_joined, true);
  assert.strictEqual(detectGroupNotJoined('Private group\n3K members\nJoined\nInvite', 'X | Facebook'), null);
  assert.strictEqual(detectGroupNotJoined('Public group\nJoin Group\nBài viết', 'X'), null);
  assert.strictEqual(detectGroupNotJoined('', ''), null);
});

test('detectGroupAccess classifies public / private member / not joined / pending (EN/VI)', () => {
  const { detectGroupAccess } = require('../src/capture/fb-feed');
  const acc = (t, title = '') => detectGroupAccess(t, title)?.access ?? null;
  assert.strictEqual(acc('Tự Do\nPrivate group\n·\n4.6K members\nJoin Group\nAbout'), 'private_not_joined');
  assert.strictEqual(acc('Nhóm riêng tư · 4,6K thành viên\nTham gia nhóm'), 'private_not_joined');
  assert.strictEqual(acc('Hóng Biến\nPrivate group · 12K members\nJoined\nInvite\nBài viết'), 'private_member');
  assert.strictEqual(acc('Nhóm riêng tư\n3K thành viên\nBài viết'), 'private_member');
  assert.strictEqual(acc('Private group\n3K members\nCancel request\nAbout'), 'private_pending');
  assert.strictEqual(acc('Beat\nPublic group · 90K members\nJoin Group'), 'public');
  assert.strictEqual(acc('Nhóm công khai · 2K thành viên\nĐã tham gia'), 'public');
  assert.strictEqual(acc('Một bài viết nhắc tới private group giữa dòng'), null);
  assert.strictEqual(acc('', ''), null);
  assert.strictEqual(detectGroupAccess('Private group\nJoin Group', 'Tự Do | Facebook').group_name, 'Tự Do');
});

test('shouldAlertNotJoined alerts once per group per day', () => {
  const { shouldAlertNotJoined } = require('../src/capture/fb-feed');
  const t0 = Date.parse('2026-12-04T10:00:00Z');
  assert.strictEqual(shouldAlertNotJoined('https://www.facebook.com/groups/g1?x=1', t0), true);
  assert.strictEqual(shouldAlertNotJoined('https://www.facebook.com/groups/g1/', t0 + 3600e3), false);
  assert.strictEqual(shouldAlertNotJoined('https://www.facebook.com/groups/g2', t0 + 3600e3), true);
  assert.strictEqual(shouldAlertNotJoined('https://www.facebook.com/groups/g1', t0 + 25 * 3600e3), true);
});

test('fetchFbPosts flags an unjoined private group with warning group_not_joined (alert only the first time)', async () => {
  const { unblockProfile } = require('../src/capture');
  const pageText = 'Find friends\nNhóm Kín\nPrivate group\n·\n1K members\nJoin Group\nShare\nAbout';
  global.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const body = init.body ? JSON.parse(init.body) : {};
    if (parsed.pathname.endsWith('/evaluate')) {
      let result;
      if (body.script.includes('innerText')) result = { title: 'Nhóm Kín | Facebook', text: pageText };
      else if (body.script.includes('post_id')) result = { href: 'https://www.facebook.com/groups/closedgrp', html: '' };
      else result = { href: 'https://www.facebook.com/groups/closedgrp', title: 'Nhóm Kín', hasLoginForm: false, hasLoginModal: false, isCheckpoint: false };
      return { ok: true, status: 200, json: async () => ({ result }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const call = () =>
    fetchFbPosts(
      { url: 'https://www.facebook.com/groups/closedgrp', profile_id: 'fb-hungyen-main', allow_anonymous: false, limit: 5 },
      { api: 'http://fox.test/api/v1', token: 't', defaultProfile: 'fb-hungyen-main', keepAliveMs: 0 },
    );
  try {
    unblockProfile('fb-hungyen-main');
    const first = await call();
    assert.strictEqual(first.count, 0);
    assert.strictEqual(first.warning, 'group_not_joined');
    assert.strictEqual(first.warning_group_name, 'Nhóm Kín');
    assert.strictEqual(first.warning_new, true);
    const second = await call();
    assert.strictEqual(second.warning, 'group_not_joined');
    assert.strictEqual(second.warning_new, false);
  } finally {
    unblockProfile('fb-hungyen-main');
    await stopAllSessions();
    global.fetch = realFetch;
  }
});
