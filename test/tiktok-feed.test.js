const test = require('node:test');
const assert = require('node:assert');
const {
  normalizeTikTokUrl,
  normalizeTikTokTarget,
  mapTikTokItems,
  mapDomVideos,
  parseCompactCount,
  fetchTikTokPosts,
  setTikTokDelayScale,
  stopAllSessions,
} = require('../src/capture');

setTikTokDelayScale(0);
const realFetch = global.fetch;

const ITEM_LIST = {
  statusCode: 0,
  hasMore: true,
  itemList: [
    {
      id: '7705605760830442759',
      createTime: 1794101159,
      desc: 'Video ghim cũ',
      isPinnedItem: true,
      author: { id: '6802456532350485506', uniqueId: 'vtv24news', nickname: 'VTV24' },
      statsV2: { diggCount: '61600', commentCount: '0', shareCount: '14200', playCount: '3700000', collectCount: '3071' },
      video: { cover: 'https://p16.tiktokcdn.com/a.jpg', duration: 36 },
      challenges: [{ title: 'vtv24' }],
    },
    {
      id: '7713952313123212564',
      createTime: 1796050000,
      desc: 'Tai nạn giao thông tại Hưng Yên #hungyen',
      author: { id: '6802456532350485506', uniqueId: 'vtv24news', nickname: 'VTV24' },
      stats: { diggCount: 120, commentCount: 8, shareCount: 3, playCount: 3315, collectCount: 2 },
      video: { cover: 'https://p16.tiktokcdn.com/b.jpg', duration: 20 },
      challenges: [{ title: 'hungyen' }, { title: 'atgt' }],
    },
    {
      id: '7713957153958448405',
      createTime: 1796060000,
      desc: 'Mới nhất',
      author: { uniqueId: 'vtv24news', nickname: 'VTV24' },
      stats: { diggCount: 1, commentCount: 0, shareCount: 0, playCount: 3590 },
      video: {},
    },
  ],
};

test('normalizeTikTokUrl accepts profile URLs, video URLs and bare usernames', () => {
  assert.deepStrictEqual(normalizeTikTokUrl('https://www.tiktok.com/@vtv24news?lang=vi'), { username: 'vtv24news', url: 'https://www.tiktok.com/@vtv24news' });
  assert.deepStrictEqual(normalizeTikTokUrl('https://m.tiktok.com/@a.b_c/video/123'), { username: 'a.b_c', url: 'https://www.tiktok.com/@a.b_c' });
  assert.deepStrictEqual(normalizeTikTokUrl('tiktok.com/@xyz'), { username: 'xyz', url: 'https://www.tiktok.com/@xyz' });
  assert.deepStrictEqual(normalizeTikTokUrl('@xyz'), { username: 'xyz', url: 'https://www.tiktok.com/@xyz' });
  assert.throws(() => normalizeTikTokUrl('https://www.facebook.com/@xyz'), /tiktok\.com/);
  assert.throws(() => normalizeTikTokUrl('https://www.tiktok.com/tag/abc'), /profile/);
  assert.throws(() => normalizeTikTokUrl(''), /required/);
});

test('normalizeTikTokTarget recognises hashtags and keyword searches', () => {
  assert.deepStrictEqual(normalizeTikTokTarget('#hungyen'), { kind: 'hashtag', tag: 'hungyen', url: 'https://www.tiktok.com/tag/hungyen', label: '#hungyen' });
  assert.strictEqual(normalizeTikTokTarget('https://www.tiktok.com/tag/hungyen?lang=vi').tag, 'hungyen');
  const kw = normalizeTikTokTarget('  công an   hưng yên ');
  assert.strictEqual(kw.kind, 'search');
  assert.strictEqual(kw.keyword, 'công an hưng yên');
  assert.strictEqual(kw.url, 'https://www.tiktok.com/search/video?q=c%C3%B4ng%20an%20h%C6%B0ng%20y%C3%AAn');
  assert.strictEqual(normalizeTikTokTarget('https://www.tiktok.com/search?q=th%C3%A1i%20b%C3%ACnh').keyword, 'thái bình');
  assert.strictEqual(normalizeTikTokTarget('@vtv24news').kind, 'profile');
  assert.throws(() => normalizeTikTokTarget('https://www.tiktok.com/explore'), /hashtag/);
  assert.throws(() => normalizeTikTokTarget('#'), /hashtag/);
});

test('mapTikTokItems reads search item_list and drops repeated videos', () => {
  const posts = mapTikTokItems({ item_list: [ITEM_LIST.itemList[1], ITEM_LIST.itemList[2], ITEM_LIST.itemList[1]] }, { limit: 10 });
  assert.deepStrictEqual(posts.map((p) => p.id), ['7713957153958448405', '7713952313123212564']);
  // DOM fallback on hashtag/search grids takes each author from the video URL.
  const dom = mapDomVideos([{ id: '5', url: 'https://www.tiktok.com/@khac/video/5', views: '7' }], { username: '' });
  assert.deepStrictEqual(dom[0].author, { id: null, name: 'khac', url: 'https://www.tiktok.com/@khac' });
});

test('mapTikTokItems skips pinned videos, sorts newest first and maps stats', () => {
  const posts = mapTikTokItems(ITEM_LIST, { username: 'vtv24news', limit: 10 });
  assert.deepStrictEqual(posts.map((p) => p.id), ['7713957153958448405', '7713952313123212564']);
  const p = posts[1];
  assert.strictEqual(p.message, 'Tai nạn giao thông tại Hưng Yên #hungyen');
  assert.strictEqual(p.created_time, new Date(1796050000 * 1000).toISOString());
  assert.strictEqual(p.created_time_estimated, false);
  assert.strictEqual(p.permalink_url, 'https://www.tiktok.com/@vtv24news/video/7713952313123212564');
  assert.deepStrictEqual(p.author, { id: '6802456532350485506', name: 'VTV24', url: 'https://www.tiktok.com/@vtv24news' });
  assert.deepStrictEqual([p.reactions, p.comments, p.shares, p.views, p.collects], [120, 8, 3, 3315, 2]);
  assert.deepStrictEqual(p.media, ['https://p16.tiktokcdn.com/b.jpg']);
  assert.strictEqual(p.media_type, 'video');
  assert.strictEqual(p.duration, 20);
  assert.deepStrictEqual(p.hashtags, ['hungyen', 'atgt']);
  assert.strictEqual(posts[0].media.length, 0);

  const withPinned = mapTikTokItems(ITEM_LIST, { includePinned: true, limit: 10 });
  assert.strictEqual(withPinned.length, 3);
  assert.strictEqual(withPinned.find((x) => x.is_pinned).views, 3700000); // statsV2 strings become numbers
});

test('parseCompactCount and DOM fallback mapping', () => {
  assert.strictEqual(parseCompactCount('3.7M'), 3700000);
  assert.strictEqual(parseCompactCount('40,5K'), 40500);
  assert.strictEqual(parseCompactCount('3315'), 3315);
  assert.strictEqual(parseCompactCount(''), null);
  const posts = mapDomVideos(
    [
      { id: '1', url: 'https://www.tiktok.com/@u/video/1', views: '1.2K', desc: 'mô tả', cover: 'c', pinned: false },
      { id: '2', url: 'https://www.tiktok.com/@u/video/2', views: '9', pinned: true },
    ],
    { username: 'u' },
  );
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].views, 1200);
  assert.strictEqual(posts[0].created_time_estimated, true);
});

function mockFox({ pageState, replay, dom = [] }) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const p = new URL(String(url)).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push(p.endsWith('/navigate') ? `NAV ${body.url}` : p.split('/').pop());
    const ok = (result) => ({ ok: true, status: 200, json: async () => ({ result }) });
    if (p.endsWith('/evaluate')) {
      if (body.script.includes('__UNIVERSAL_DATA_FOR_REHYDRATION__')) return ok(pageState);
      if (body.script.includes('no_list_request')) return ok(typeof replay === 'function' ? replay(body.script) : replay);
      if (body.script.includes('user-post-item')) return ok(dom);
      return ok(null);
    }
    return ok(true);
  };
  return calls;
}

test('fetchTikTokPosts replays the item_list API inside the page', async () => {
  const calls = mockFox({
    pageState: { href: 'https://www.tiktok.com/@vtv24news', status: 0, user: { id: '68', uniqueId: 'vtv24news', nickname: 'VTV24' }, captcha: false, apiSeen: true },
    replay: { status: 200, json: ITEM_LIST },
  });
  try {
    const r = await fetchTikTokPosts({ url: 'https://www.tiktok.com/@vtv24news', limit: 5 }, { api: 'http://fox.test/api/v1', token: 't', keepAliveMs: 0 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.profile_id, 'tiktok-public-anon');
    assert.strictEqual(r.method, 'navigate-item-list-replay');
    assert.strictEqual(r.count, 2);
    assert.deepStrictEqual(r.account, { id: '68', username: 'vtv24news', name: 'VTV24' });
    assert.ok(calls.includes('NAV https://www.tiktok.com/@vtv24news'));
    assert.ok(calls.includes('stop'));
  } finally {
    await stopAllSessions();
    global.fetch = realFetch;
  }
});

test('fetchTikTokPosts searches a keyword and replays the search API pages', async () => {
  let replayScript = '';
  const calls = mockFox({
    pageState: { href: 'x', status: null, user: null, captcha: false, apiSeen: true },
    replay: (script) => {
      replayScript = script;
      return { status: 200, json: { itemList: ITEM_LIST.itemList.slice(1) } };
    },
  });
  try {
    const r = await fetchTikTokPosts({ url: 'công an hưng yên', limit: 30 }, { api: 'http://fox.test/api/v1', token: 't', keepAliveMs: 0 });
    assert.strictEqual(r.target_type, 'tiktok_search');
    assert.deepStrictEqual(r.target, { kind: 'search', label: 'Từ khóa: công an hưng yên', hashtag: null, keyword: 'công an hưng yên' });
    assert.deepStrictEqual(r.account, { id: null, username: null, name: 'Từ khóa: công an hưng yên' });
    assert.strictEqual(r.count, 2);
    assert.ok(replayScript.includes('/api/search/item/full/') && replayScript.includes('slice(0, 3)'));
    assert.ok(calls.includes('NAV https://www.tiktok.com/search/video?q=c%C3%B4ng%20an%20h%C6%B0ng%20y%C3%AAn'));
  } finally {
    await stopAllSessions();
    global.fetch = realFetch;
  }
});

test('fetchTikTokPosts falls back to DOM videos and reports captcha as 429', async () => {
  mockFox({
    pageState: { href: 'x', status: 0, user: { uniqueId: 'u' }, captcha: false, apiSeen: false },
    dom: [{ id: '9', url: 'https://www.tiktok.com/@u/video/9', views: '5K', desc: 'd' }],
  });
  try {
    const r = await fetchTikTokPosts({ url: '@uu' }, { api: 'http://fox.test/api/v1', token: 't', keepAliveMs: 0 });
    assert.strictEqual(r.method, 'navigate-dom');
    assert.strictEqual(r.posts.data[0].views, 5000);

    mockFox({ pageState: { href: 'x', status: 0, user: null, captcha: true, apiSeen: false } });
    await assert.rejects(
      fetchTikTokPosts({ url: '@uu' }, { api: 'http://fox.test/api/v1', token: 't', keepAliveMs: 0 }),
      (e) => e.status === 429 && /tiktok_captcha/.test(e.message),
    );
  } finally {
    await stopAllSessions();
    global.fetch = realFetch;
  }
});
