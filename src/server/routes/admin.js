// Admin Control API routes (/api/agent/*), proxied via Nginx for authenticated admins.
const path = require('path');
const {
  handle,
  exportFbCookie,
  getStats,
  unblockProfile,
  getBlockedProfiles,
  holdProfile,
  releaseProfile,
  getHeldProfiles,
} = require('../../capture');
const { parseBody, foxHeaders, fetchFoxStatus } = require('../http-utils');
const { storeScreenshot } = require('../../storage/screenshots');

// Internal "run now" webhooks added to the crawl workflows (stack/02, 04, 09). Workflow 02 covers both
// Facebook groups (ANTT and Phản động) in one rotation, so both targets start it.
const RUN = {
  facebook: { name: '02 Facebook', path: 'cahy-run-facebook' },
  news: { name: '04 Báo chí', path: 'cahy-run-news' },
  tiktok: { name: '09 TikTok', path: 'cahy-run-tiktok' },
};
const COLLECTION_TARGETS = {
  all: [RUN.news, RUN.facebook, RUN.tiktok],
  news: [RUN.news],
  facebook: [RUN.facebook],
  phandong: [RUN.facebook],
  tiktok: [RUN.tiktok],
};

async function handleAdminRoutes(ctx) {
  const { req, url, pathname, cfg, api, crop, writeLog, appMeta, send } = ctx;
  if (!pathname.startsWith('/api/agent/')) return false;

  if (pathname === '/api/agent/status' && req.method === 'GET') {
    const fox = await fetchFoxStatus(api, cfg.foxprofileToken);
    send(200, {
      ok: true,
      app: appMeta,
      timestamp: new Date().toISOString(),
      services: {
        webhook: { host: cfg.webhookHost, port: cfg.webhookPort, online: true },
        foxprofile: {
          host: cfg.foxprofileHost || '127.0.0.1',
          port: cfg.foxprofilePort,
          online: fox.online,
          profilesCount: fox.profilesCount,
          runningCount: fox.runningCount,
        },
        n8n: {
          url: cfg.n8nUrl,
          hasApiKey: Boolean(cfg.n8nApiKey),
        },
      },
      configSummary: {
        defaultProfile: cfg.defaultProfile || '',
        screenshotDir: cfg.screenshotDir,
      },
      profiles: fox.profiles,
      captureStats: getStats(),
      fbBlockedProfiles: getBlockedProfiles(),
      manuallyHeldProfiles: getHeldProfiles(),
    });
    return true;
  }

  // Clear the checkpoint circuit breaker after an admin has re-logged the profile in via noVNC.
  if (pathname === '/api/agent/fb_unblock' && req.method === 'POST') {
    const body = await parseBody(req, url).catch(() => ({}));
    const profileId = String(body?.profile_id || cfg.defaultProfile || '').trim();
    if (!profileId) {
      send(400, { ok: false, error: 'profile_id is required' });
      return true;
    }
    send(200, { ok: true, profile_id: profileId, was_blocked: unblockProfile(profileId), fbBlockedProfiles: getBlockedProfiles() });
    return true;
  }

  if (pathname === '/api/agent/profiles' && req.method === 'GET') {
    const fox = await fetchFoxStatus(api, cfg.foxprofileToken);
    send(fox.online ? 200 : 503, fox);
    return true;
  }

  if (pathname === '/api/agent/profiles' && req.method === 'POST') {
    try {
      const body = await parseBody(req, url);
      const payload = {
        name: String(body.name || '').trim(),
        proxy: body.proxy ? String(body.proxy).trim() : '',
        os_type: body.os_type || 'linux',
        timezone: body.timezone || 'Asia/Ho_Chi_Minh',
        locale: body.locale || 'vi-VN',
        engine: body.engine || 'camoufox',
      };
      const foxRes = await fetch(`${api}/profiles`, {
        method: 'POST',
        headers: foxHeaders(cfg.foxprofileToken),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      const data = await foxRes.json().catch(() => ({}));
      send(foxRes.status, data);
    } catch (err) {
      send(500, { error: err.message });
    }
    return true;
  }

  const profileActionMatch = pathname.match(/^\/api\/agent\/profiles\/([^/]+)\/(launch|stop)$/);
  if (profileActionMatch && req.method === 'POST') {
    const [, name, action] = profileActionMatch;
    try {
      const foxRes = await fetch(`${api}/browser/${encodeURIComponent(name)}/${action}`, {
        method: 'POST',
        headers: foxHeaders(cfg.foxprofileToken),
        signal: AbortSignal.timeout(30000),
      });
      const data = await foxRes.json().catch(() => ({}));
      // A browser opened by hand is not tracked by the agent jobs: keep jobs off it until it is stopped
      if (action === 'launch' && (foxRes.ok || foxRes.status === 409)) holdProfile(name);
      if (action === 'stop') releaseProfile(name);
      writeLog(`profile ${action} ${name} -> ${foxRes.status}`);
      send(foxRes.status, data);
    } catch (err) {
      send(500, { error: err.message });
    }
    return true;
  }

  const fbLoginMatch = pathname.match(/^\/api\/agent\/fb-login\/(open|finish)$/);
  if (fbLoginMatch && req.method === 'POST') {
    const body = await parseBody(req, url).catch(() => ({}));
    const profileId = String(body.profile_id || cfg.defaultProfile || '').trim();
    if (!profileId) {
      send(400, { ok: false, error: 'Chưa chọn profile' });
      return true;
    }
    const base = `${api}/browser/${encodeURIComponent(profileId)}`;
    const fox = async (method, p, data) => {
      const r = await fetch(base + p, {
        method,
        headers: foxHeaders(cfg.foxprofileToken),
        body: data && JSON.stringify(data),
        signal: AbortSignal.timeout(60000),
      });
      const json = await r.json().catch(() => ({}));
      return { status: r.status, ok: r.ok, json };
    };

    try {
      if (fbLoginMatch[1] === 'open') {
        const launch = await fox('POST', '/launch');
        if (!launch.ok && launch.status !== 409) {
          send(launch.status, { ok: false, error: `launch ${launch.status} ${launch.json.detail || ''}`.trim() });
          return true;
        }
        holdProfile(profileId); // jobs must not stop this browser while the admin signs in via noVNC
        let nav;
        for (let tries = 60; tries > 0; tries--) {
          nav = await fox('POST', '/page/navigate', { url: 'https://www.facebook.com/', wait_until: 'domcontentloaded' });
          if (nav.status !== 503) break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        writeLog(`fb-login open profile=${profileId} -> ${nav.status}`);
        if (!nav.ok) {
          send(502, { ok: false, error: `navigate ${nav.status} ${nav.json.detail || ''}`.trim() });
          return true;
        }
        send(200, { ok: true, profile_id: profileId });
        return true;
      }

      releaseProfile(profileId);
      await fox('POST', '/stop');
      await new Promise((r) => setTimeout(r, 1500));
      const result = await exportFbCookie({ profile_id: profileId }, {
        api,
        token: cfg.foxprofileToken,
        defaultProfile: cfg.defaultProfile || '',
        autoProfile: true,
      });
      writeLog(
        `${result.ok ? 'ok' : 'fail'} fb-login finish profile=${profileId} ${
          result.ok ? `c_user=${result.c_user}` : result.error
        }`,
      );
      send(result.ok ? 200 : 422, result);
    } catch (err) {
      writeLog(`fail fb-login ${fbLoginMatch[1]} ${err.message}`);
      send(502, { ok: false, error: err.message });
    }
    return true;
  }

  if (pathname === '/api/agent/export_fb_cookie' && req.method === 'POST') {
    try {
      const body = await parseBody(req, url).catch(() => ({}));
      const result = await exportFbCookie(body, {
        api,
        token: cfg.foxprofileToken,
        defaultProfile: cfg.defaultProfile || '',
        autoProfile: true,
      });
      send(200, result);
    } catch (err) {
      send(500, { ok: false, error: err.message });
    }
    return true;
  }

  if (pathname === '/api/agent/import_fb_cookie' && req.method === 'POST') {
    try {
      const body = await parseBody(req, url).catch(() => ({}));
      const profileId = String(body.profile_id || cfg.defaultProfile || '').trim();
      const rawContent = String(body.content || '').trim();
      if (!profileId) {
        send(400, { ok: false, error: 'Chưa chọn profile để nạp cookie.' });
        return true;
      }
      if (!rawContent) {
        send(400, { ok: false, error: 'Vui lòng dán chuỗi Cookie hoặc JSON từ Cookie-Editor.' });
        return true;
      }

      // Accept JSON array, Netscape cookies.txt, or raw "c_user=...; xs=..." header string.
      let contentToSend = rawContent;
      const looksJson = rawContent.startsWith('[') || rawContent.startsWith('{');
      const looksNetscape = rawContent.includes('\t');
      if (!looksJson && !looksNetscape) {
        const httpOnlyNames = new Set(['xs', 'datr', 'sb', 'fr', 'oo']);
        const expires = Math.floor(Date.now() / 1000) + 90 * 86400;
        const parsed = rawContent
          .split(';')
          .map((part) => part.trim())
          .filter(Boolean)
          .map((pair) => {
            const eq = pair.indexOf('=');
            if (eq <= 0) return null;
            const name = pair.slice(0, eq).trim();
            const value = pair.slice(eq + 1).trim();
            if (!name || !value) return null;
            return {
              name,
              value,
              domain: '.facebook.com',
              path: '/',
              secure: true,
              httpOnly: httpOnlyNames.has(name),
              sameSite: 'no_restriction',
              expirationDate: expires,
            };
          })
          .filter(Boolean);
        if (parsed.length === 0) {
          send(400, { ok: false, error: 'Không phân tích được cookie hợp lệ (cần dạng c_user=...; xs=... hoặc JSON).' });
          return true;
        }
        contentToSend = JSON.stringify(parsed);
      }

      // Stop browser if running before importing cookies into profile storage
      await fetch(`${api}/browser/${encodeURIComponent(profileId)}/stop`, {
        method: 'POST',
        headers: foxHeaders(cfg.foxprofileToken),
        signal: AbortSignal.timeout(15000),
      }).catch(() => {});

      const foxRes = await fetch(`${api}/profiles/${encodeURIComponent(profileId)}/cookies`, {
        method: 'POST',
        headers: foxHeaders(cfg.foxprofileToken),
        body: JSON.stringify({ content: contentToSend }),
        signal: AbortSignal.timeout(60000),
      });
      const data = await foxRes.json().catch(() => ({}));
      if (!foxRes.ok || data.success === false) {
        send(foxRes.ok ? 400 : foxRes.status, {
          ok: false,
          error: data.error || data.detail || `HTTP ${foxRes.status}`,
        });
        return true;
      }
      writeLog(`ok import_fb_cookie profile=${profileId} imported=${data.imported || 0}`);
      send(200, { ok: true, profile_id: profileId, imported: data.imported || 0 });
    } catch (err) {
      writeLog(`fail import_fb_cookie ${err.message}`);
      send(500, { ok: false, error: err.message });
    }
    return true;
  }

  const shotMatch = pathname.match(/^\/api\/agent\/screenshot_([^/]+)$/);
  if (shotMatch && req.method === 'POST') {
    const type = shotMatch[1];
    try {
      const body = await parseBody(req, url);
      const out = await handle(type, body, {
        api,
        token: cfg.foxprofileToken,
        screenshotDir: cfg.screenshotDir,
        crop,
        defaultProfile: cfg.defaultProfile || '',
        autoProfile: true,
        keepAliveMs: Math.max(0, Number(cfg.browserIdleSeconds ?? 120)) * 1000,
        retries: Math.max(0, Number(cfg.captureRetries ?? 1)),
        jitterMs: [
          Math.max(0, Number(cfg.captureJitterMinSeconds ?? 2)) * 1000,
          Math.max(0, Number(cfg.captureJitterMaxSeconds ?? 6)) * 1000,
        ],
        maxConcurrent: Number(cfg.maxConcurrentBrowsers ?? 3),
      });
      const savedPath = out[0].outputFilePath[0];
      const rel = path.relative(path.resolve(cfg.screenshotDir), path.resolve(savedPath)).replace(/\\/g, '/');
      const stored = await storeScreenshot(cfg, savedPath, writeLog);
      send(200, [
        {
          outputFilePath: [savedPath],
          previewUrl: `/webhook/screenshot-file?path=${encodeURIComponent(rel)}`,
          ...(stored ? { s3: stored } : {}),
        },
      ]);
    } catch (err) {
      send(err.status || 500, { error: err.message });
    }
    return true;
  }

  // "Quét ngay": start crawl workflows now through their internal n8n webhooks (n8n's public API cannot
  // execute a workflow). The webhooks check x-cahy-token against WEBHOOK_TOKEN, and nginx keeps /webhook/ closed.
  if (pathname === '/api/agent/trigger-collection' && req.method === 'POST') {
    const body = await parseBody(req, url).catch(() => ({}));
    const target = String(body?.target || 'all').toLowerCase();
    const plan = COLLECTION_TARGETS[target];
    if (!plan) {
      send(400, { ok: false, error: `target phải là một trong: ${Object.keys(COLLECTION_TARGETS).join(', ')}` });
      return true;
    }
    const base = String(cfg.n8nUrl || '').replace(/\/+$/, '');
    if (!base || !cfg.webhookToken) {
      send(503, { ok: false, error: 'Chưa cấu hình N8N_URL hoặc WEBHOOK_TOKEN cho cahy_agent.' });
      return true;
    }
    const results = [];
    for (const { name, path: hook } of plan) {
      try {
        const r = await fetch(`${base}/webhook/${hook}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-cahy-token': cfg.webhookToken },
          body: JSON.stringify({ target, requestedBy: req.headers['x-cahy-user'] || 'admin' }),
          signal: AbortSignal.timeout(15000),
        });
        results.push({ workflow: name, ok: r.ok, status: r.status });
      } catch (err) {
        results.push({ workflow: name, ok: false, error: err.message });
      }
    }
    const started = results.filter((r) => r.ok).map((r) => r.workflow);
    writeLog(`trigger-collection target=${target} started=${started.join(',') || 'none'}`);
    send(started.length ? 200 : 502, {
      ok: started.length > 0,
      target,
      results,
      message: started.length
        ? `Đã kích hoạt quét ngay: ${started.join(', ')}. Kết quả xuất hiện sau vài phút.`
        : 'Không kích hoạt được workflow nào (n8n không phản hồi hoặc workflow chưa bật).',
    });
    return true;
  }

  // Proxy to n8n Public REST API (/api/v1/*); uses server-side cfg.n8nUrl only (prevents SSRF).
  if (pathname === '/api/agent/n8n-api' && req.method === 'POST') {
    try {
      const body = await parseBody(req, url);
      const apiKey = String(body.apiKey || req.headers['x-n8n-api-key'] || cfg.n8nApiKey || '').trim();
      const baseUrl = String(cfg.n8nUrl || '').replace(/\/+$/, '');
      const endpoint = String(body.endpoint || '/workflows');
      const method = String(body.method || 'GET').toUpperCase();
      if (!baseUrl) {
        send(400, { ok: false, error: 'Chưa cấu hình N8N_URL trên máy chủ' });
        return true;
      }
      if (!endpoint.startsWith('/')) {
        send(400, { ok: false, error: 'endpoint phải bắt đầu bằng /' });
        return true;
      }
      if (!apiKey) {
        send(401, {
          ok: false,
          needsApiKey: true,
          error: 'Chưa cấu hình N8N_API_KEY. Hãy nhập API key hoặc cấu hình trong .env.',
        });
        return true;
      }

      const targetUrl = `${baseUrl}/api/v1${endpoint}`;
      const n8nRes = await fetch(targetUrl, {
        method,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'X-N8N-API-KEY': apiKey,
        },
        body: body.payload && method !== 'GET' ? JSON.stringify(body.payload) : undefined,
        signal: AbortSignal.timeout(20000),
      });
      const data = await n8nRes.json().catch(() => ({}));
      send(n8nRes.status, { ok: n8nRes.ok, status: n8nRes.status, data });
    } catch (err) {
      send(502, { ok: false, error: err.message });
    }
    return true;
  }

  return false;
}

module.exports = { handleAdminRoutes };
