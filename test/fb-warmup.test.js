const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { runFbWarmup, normalizeWarmupOptions } = require('../src/capture/fb-warmup');
const { unblockProfile, getBlockedProfiles, launchBrowser } = require('../src/capture/sessions');

function startMockFox(handler) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {}
      const out = handler(req.method, req.url, body) || { status: 200, json: { ok: true } };
      res.writeHead(out.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json ?? {}));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

test('launchBrowser stops an orphaned browser on 409 and starts a clean one', async () => {
  const calls = [];
  const call = async (method, p) => {
    calls.push(`${method} ${p}`);
    if (p === '/launch' && calls.filter((c) => c === 'POST /launch').length === 1) {
      throw Object.assign(new Error('POST /launch: 409 Browser already running'), { status: 409 });
    }
    return { ok: true };
  };
  await launchBrowser(call);
  assert.deepEqual(calls, ['POST /launch', 'POST /stop', 'POST /launch']);

  // Other launch failures are not swallowed, and nothing is stopped
  const boom = [];
  await assert.rejects(
    () =>
      launchBrowser(async (method, p) => {
        boom.push(`${method} ${p}`);
        throw Object.assign(new Error('POST /launch: 500'), { status: 500 });
      }),
    /500/,
  );
  assert.deepEqual(boom, ['POST /launch']);
});

test('runFbWarmup recovers when FoxProfile still has the profile running from before an agent restart', async () => {
  const seen = [];
  let running = true; // the orphan
  const fox = await startMockFox((method, url, body) => {
    seen.push(url.replace(/^.*\/browser\/[^/]+/, ''));
    if (url.endsWith('/launch')) {
      if (running) return { status: 409, json: { detail: 'Browser already running' } };
      running = true;
    }
    if (url.endsWith('/stop')) running = false;
    if (url.endsWith('/page/evaluate') && String(body.script).includes('hasLoginForm')) {
      return { json: { result: { href: 'https://www.facebook.com/', hasLoginForm: false } } };
    }
    return { json: { ok: true, result: 600 } };
  });
  try {
    const res = await runFbWarmup(
      { profile_id: 'fb-orphan-test', scroll_steps: 2, max_see_more: 0, min_pause_ms: 50, max_pause_ms: 60 },
      { api: fox.url, token: '' },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(seen.slice(0, 3), ['/launch', '/stop', '/launch']);
  } finally {
    fox.close();
  }
});

test('normalizeWarmupOptions clamps values safely', () => {
  const opts = normalizeWarmupOptions({
    scroll_steps: 99,
    max_likes: 50,
    max_see_more: -2,
    min_pause_ms: 10,
    max_pause_ms: 20,
  });
  assert.equal(opts.scrollSteps, 30);
  assert.equal('maxLikes' in opts, false);
  assert.equal(opts.maxSeeMore, 0);
  assert.equal(opts.minPauseMs, 50);
  assert.equal(opts.maxPauseMs, 50);
  assert.deepEqual(opts.visitUrls, []);
});

test('normalizeWarmupOptions keeps only https Facebook page/group URLs (max 3)', () => {
  const opts = normalizeWarmupOptions({
    visit_urls: [
      'https://facebook.com/beathungha',
      'https://www.facebook.com/groups/123#top',
      'http://www.facebook.com/insecure',
      'https://evil.example.com/www.facebook.com/x',
      'https://m.facebook.com/beathungha',
      'https://www.facebook.com/',
      'not a url',
      'https://web.facebook.com/tintuchungyen',
      'https://www.facebook.com/fourth',
    ],
    visit_scrolls: 50,
  });
  assert.deepEqual(opts.visitUrls, [
    'https://www.facebook.com/beathungha',
    'https://www.facebook.com/groups/123',
    'https://www.facebook.com/tintuchungyen',
  ]);
  assert.equal(opts.visitScrolls, 10);
});

test('runFbWarmup reads the monitored pages and skips one that fails to load', async () => {
  const navigated = [];
  const fox = await startMockFox((method, url, body) => {
    if (url.endsWith('/page/navigate')) {
      navigated.push(body.url);
      if (body.url.includes('broken')) return { status: 500, json: { detail: 'net::ERR_ABORTED' } };
    }
    if (url.endsWith('/page/evaluate') && String(body.script).includes('hasLoginForm')) {
      return { json: { result: { href: navigated.at(-1) || 'https://www.facebook.com/', hasLoginForm: false } } };
    }
    return { json: { ok: true, result: 600 } };
  });
  try {
    const res = await runFbWarmup(
      {
        profile_id: 'fb-visit-test',
        scroll_steps: 2,
        max_see_more: 0,
        min_pause_ms: 50,
        max_pause_ms: 60,
        visit_urls: ['https://www.facebook.com/beathungha', 'https://www.facebook.com/broken'],
        visit_scrolls: 2,
      },
      { api: fox.url, token: '' },
    );
    assert.deepEqual(navigated, [
      'https://www.facebook.com/',
      'https://www.facebook.com/beathungha',
      'https://www.facebook.com/broken',
    ]);
    assert.equal(res.actions.pages_visited.length, 2);
    assert.deepEqual(res.actions.pages_visited[0], { url: 'https://www.facebook.com/beathungha', scrolls: 2 });
    assert.equal(res.actions.pages_visited[1].scrolls, 0);
    assert.match(res.actions.pages_visited[1].error, /500/);
  } finally {
    fox.close();
  }
});

test('runFbWarmup stops on a login wall met while visiting a monitored page', async () => {
  let current = '';
  const fox = await startMockFox((method, url, body) => {
    if (url.endsWith('/page/navigate')) current = body.url;
    if (url.endsWith('/page/evaluate') && String(body.script).includes('hasLoginForm')) {
      const wall = current.includes('groups');
      return { json: { result: { href: wall ? 'https://www.facebook.com/login/?next=x' : current, hasLoginForm: false } } };
    }
    return { json: { ok: true } };
  });
  try {
    await assert.rejects(
      () =>
        runFbWarmup(
          {
            profile_id: 'fb-visit-wall',
            scroll_steps: 2,
            min_pause_ms: 50,
            max_pause_ms: 60,
            visit_urls: ['https://www.facebook.com/groups/999'],
          },
          { api: fox.url, token: '' },
        ),
      (err) => err.status === 401,
    );
    assert.ok(getBlockedProfiles()['fb-visit-wall']);
  } finally {
    unblockProfile('fb-visit-wall');
    fox.close();
  }
});

test('runFbWarmup performs scrolls and stops cleanly when authenticated', async () => {
  const calls = [];
  const fox = await startMockFox((method, url, body) => {
    calls.push({ method, url, script: body.script });
    if (url.endsWith('/page/evaluate')) {
      if (String(body.script).includes('hasLoginForm')) {
        return { json: { result: { href: 'https://www.facebook.com/', hasLoginForm: false } } };
      }
      if (String(body.script).includes('scrollBy')) {
        return { json: { result: 600 } };
      }
      return { json: { result: true } };
    }
    return { json: { ok: true } };
  });

  try {
    const res = await runFbWarmup(
      {
        profile_id: 'fb-hungyen-main',
        scroll_steps: 3,
        max_likes: 2,
        max_see_more: 1,
        min_pause_ms: 50,
        max_pause_ms: 60,
      },
      { api: fox.url, token: '', defaultProfile: 'fb-hungyen-main' },
    );
    assert.equal(res.ok, true);
    assert.equal(res.profile_id, 'fb-hungyen-main');
    assert.equal(res.actions.scrolls, 3);
    assert.equal('likes' in res.actions, false);
    assert.ok(!calls.some((c) => /Thích|Like"/.test(c.script || '')));
    assert.ok(res.actions.see_more_clicks <= 1);
    assert.ok(calls.some((c) => c.url.endsWith('/launch')));
    assert.ok(calls.some((c) => c.url.endsWith('/stop')));
  } finally {
    fox.close();
  }
});

test('runFbWarmup aborts immediately with 401 when redirected to login/checkpoint', async () => {
  let stopped = false;
  const fox = await startMockFox((method, url, body) => {
    if (url.endsWith('/stop')) stopped = true;
    if (url.endsWith('/page/evaluate') && String(body.script).includes('hasLoginForm')) {
      return { json: { result: { href: 'https://www.facebook.com/checkpoint/?next', hasLoginForm: false } } };
    }
    return { json: { ok: true } };
  });

  try {
    await assert.rejects(
      () =>
        runFbWarmup(
          { profile_id: 'fb-hungyen-main', scroll_steps: 3, min_pause_ms: 50, max_pause_ms: 60 },
          { api: fox.url, token: '', defaultProfile: 'fb-hungyen-main' },
        ),
      (err) => err.status === 401 && /facebook_login_required/.test(err.message),
    );
    assert.equal(stopped, true);

    // Breaker tripped: the next job fails fast with 423 and never launches a browser.
    assert.ok(getBlockedProfiles()['fb-hungyen-main']);
    let launched = false;
    stopped = false;
    const fox2 = await startMockFox((method, url) => {
      if (url.endsWith('/launch')) launched = true;
      return { json: { ok: true } };
    });
    try {
      await assert.rejects(
        () => runFbWarmup({ profile_id: 'fb-hungyen-main' }, { api: fox2.url, token: '' }),
        (err) => err.status === 423 && /facebook_login_required/.test(err.message),
      );
      assert.equal(launched, false);
    } finally {
      fox2.close();
    }
    assert.equal(unblockProfile('fb-hungyen-main'), true);
  } finally {
    fox.close();
  }
});

test('runFbWarmup treats a "temporarily blocked" dialog as a wall and trips the breaker', async () => {
  const fox = await startMockFox((method, url, body) => {
    if (url.endsWith('/page/evaluate') && String(body.script).includes('hasLoginForm')) {
      return {
        json: { result: { href: 'https://www.facebook.com/', hasLoginForm: false, blockText: 'Facebook Bạn tạm thời bị chặn' } },
      };
    }
    return { json: { ok: true } };
  });
  try {
    await assert.rejects(
      () => runFbWarmup({ profile_id: 'fb-block-dialog', min_pause_ms: 50, max_pause_ms: 60 }, { api: fox.url, token: '' }),
      (err) => err.status === 401 && /facebook_block_dialog/.test(err.message),
    );
    assert.ok(getBlockedProfiles()['fb-block-dialog']);
  } finally {
    unblockProfile('fb-block-dialog');
    fox.close();
  }
});
