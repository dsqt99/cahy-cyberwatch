// Webhook & screenshot preview routes (/webhook/* and /screenshots/*).
const path = require('path');
const { handle, exportFbCookie, fetchFbPosts, fetchTikTokPosts, runFbWarmup, runFbJoinGroup, getStats } = require('../../capture');
const { parseBody, fetchFoxStatus } = require('../http-utils');
const { storeScreenshot, openScreenshot } = require('../../storage/screenshots');

async function handleWebhookRoutes(ctx) {
  const { req, res, url, pathname, cfg, api, crop, writeLog, appMeta, corsHeaders, send } = ctx;

  // 1. Screenshot webhook: /webhook/screenshot_{fb,fbpđ,news,tiktok}
  const shotMatch = pathname.match(/^\/webhook\/screenshot_([^/]+)$/);
  if (shotMatch) {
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
      if (stored) out[0].s3 = stored;
      writeLog(
        `ok screenshot_${type} profile=${
          out[0].fallback_used ? 'fb-public-anon' : body.profile_id || cfg.defaultProfile || 'auto'
        } file=${savedPath}${stored ? ` s3=${stored.bucket}/${stored.key}` : ''}${
          out[0].fallback_used ? ` fallback_from=${out[0].fallback_from}` : ''
        }`,
      );
      if (url.searchParams.get('include_preview') === '1') {
        send(200, [
          {
            outputFilePath: [savedPath],
            previewUrl: `/webhook/screenshot-file?path=${encodeURIComponent(rel)}`,
            ...(stored ? { s3: stored } : {}),
          },
        ]);
        return true;
      }
      send(200, out);
      return true;
    } catch (err) {
      writeLog(`fail screenshot_${type} ${err.message}`);
      send(err.status || 500, { error: err.message });
      return true;
    }
  }

  // 2. Facebook Cookie Export webhook: /webhook/export_fb_cookie
  if (pathname === '/webhook/export_fb_cookie') {
    try {
      const body = await parseBody(req, url);
      const result = await exportFbCookie(body, {
        api,
        token: cfg.foxprofileToken,
        defaultProfile: cfg.defaultProfile || '',
        autoProfile: true,
      });
      writeLog(
        `${result.ok ? 'ok' : 'fail'} export_fb_cookie profile=${result.profile_id} ${
          result.ok ? `c_user=${result.c_user}` : result.error
        }`,
      );
      send(200, result);
      return true;
    } catch (err) {
      writeLog(`fail export_fb_cookie ${err.message}`);
      send(500, { ok: false, error: err.message });
      return true;
    }
  }

  // 2b. In-Browser Facebook Feed scraper: /webhook/fb_get_posts (replaces closed-source botzvn node)
  if (pathname === '/webhook/fb_get_posts') {
    try {
      const body = await parseBody(req, url);
      const result = await fetchFbPosts(body, {
        api,
        token: cfg.foxprofileToken,
        defaultProfile: cfg.defaultProfile || '',
        autoProfile: true,
        keepAliveMs: Math.max(60, Number(cfg.browserIdleSeconds ?? 180)) * 1000,
        // pause between two feed reads on the same profile (the n8n Wait node does not delay between sources)
        jitterMs: [
          Math.max(0, Number(cfg.fbFeedJitterMinSeconds ?? 20)) * 1000,
          Math.max(0, Number(cfg.fbFeedJitterMaxSeconds ?? 55)) * 1000,
        ],
        maxConcurrent: Number(cfg.maxConcurrentBrowsers ?? 1),
      });
      writeLog(
        `ok fb_get_posts profile=${result.profile_id} type=${result.target_type} count=${result.count} enriched=${result.enriched}${
          result.fallback_used ? ` fallback_from=${result.fallback_from}` : ''
        }${result.warning ? ` warning=${result.warning} url=${result.target_url}` : ''}`,
      );
      send(200, result);
      return true;
    } catch (err) {
      writeLog(`fail fb_get_posts ${err.message}`);
      send(err.status || 500, { ok: false, error: err.message });
      return true;
    }
  }

  // 2b'. TikTok feed (anonymous): /webhook/tiktok_get_posts, url = profile (@user), hashtag (#tag / /tag/...) or keyword search
  if (pathname === '/webhook/tiktok_get_posts') {
    try {
      const body = await parseBody(req, url);
      const result = await fetchTikTokPosts(body, {
        api,
        token: cfg.foxprofileToken,
        keepAliveMs: Math.max(60, Number(cfg.browserIdleSeconds ?? 180)) * 1000,
        jitterMs: [
          Math.max(0, Number(cfg.captureJitterMinSeconds ?? 4)) * 1000,
          Math.max(0, Number(cfg.captureJitterMaxSeconds ?? 10)) * 1000,
        ],
        maxConcurrent: Number(cfg.maxConcurrentBrowsers ?? 1),
      });
      writeLog(`ok tiktok_get_posts profile=${result.profile_id} target=${JSON.stringify(result.target.label)} method=${result.method} count=${result.count}`);
      send(200, result);
      return true;
    } catch (err) {
      writeLog(`fail tiktok_get_posts ${err.message}`);
      send(err.status || 500, { ok: false, error: err.message });
      return true;
    }
  }

  // 2c. Human-like Facebook session warm-up: /webhook/fb_warmup
  if (pathname === '/webhook/fb_warmup') {
    try {
      const body = await parseBody(req, url);
      const result = await runFbWarmup(body, {
        api,
        token: cfg.foxprofileToken,
        defaultProfile: cfg.defaultProfile || '',
        autoProfile: true,
        keepAliveMs: 0,
        maxConcurrent: Number(cfg.maxConcurrentBrowsers ?? 1),
      });
      writeLog(
        `ok fb_warmup profile=${result.profile_id} scrolls=${result.actions.scrolls} see_more=${result.actions.see_more_clicks} pages=${result.actions.pages_visited.filter((p) => !p.error).length}/${result.actions.pages_visited.length} duration=${result.duration_ms}ms`,
      );
      send(200, result);
      return true;
    } catch (err) {
      writeLog(`fail fb_warmup ${err.message}`);
      send(err.status || 500, { ok: false, error: err.message });
      return true;
    }
  }

  // 2d. Human-like request to join a private Facebook group: /webhook/fb_join_group (max 3/day per profile)
  if (pathname === '/webhook/fb_join_group') {
    try {
      const body = await parseBody(req, url);
      const result = await runFbJoinGroup(body, {
        api,
        token: cfg.foxprofileToken,
        defaultProfile: cfg.defaultProfile || '',
        autoProfile: true,
        maxConcurrent: Number(cfg.maxConcurrentBrowsers ?? 1),
        llm: {
          baseUrl: cfg.openaiBaseUrl,
          apiKey: cfg.openaiApiKey,
          model: cfg.openaiModel,
          disableThinking: cfg.llmDisableThinking,
        },
      });
      writeLog(
        `ok fb_join_group profile=${result.profile_id} status=${result.status} dry_run=${result.dry_run} answered=${result.answered_questions?.length || 0} url=${result.group_url}`,
      );
      send(200, result);
      return true;
    } catch (err) {
      writeLog(`fail fb_join_group ${err.message}`);
      send(err.status || 500, { ok: false, error: err.message });
      return true;
    }
  }

  // 3. Webhook Health probe: /webhook/health
  if (pathname === '/webhook/health') {
    const fox = await fetchFoxStatus(api, cfg.foxprofileToken);
    send(200, {
      ok: true,
      app: appMeta.name,
      version: appMeta.version,
      timestamp: new Date().toISOString(),
      foxprofile: { online: fox.online, profilesCount: fox.profilesCount, runningCount: fox.runningCount },
      stats: getStats(),
    });
    return true;
  }

  // 4. Screenshot preview, local disk first then S3/MinIO:
  //    /screenshots/<subpath> (token-protected) and /media/screenshot-file?path=<subpath> (public, read-only;
  //    the dashboard proxies /webhook/screenshot-file here so stored links keep working after local cleanup).
  const isMedia = pathname === '/media/screenshot-file';
  if ((isMedia || pathname.startsWith('/screenshots/')) && (req.method === 'GET' || req.method === 'HEAD')) {
    const rel = isMedia ? url.searchParams.get('path') || url.searchParams.get('file') : pathname.slice('/screenshots/'.length);
    let file = null;
    try {
      file = await openScreenshot(cfg, rel);
    } catch (err) {
      writeLog(`fail screenshot_read path=${rel} ${err.message}`);
      send(502, { error: 'screenshot storage unavailable' });
      return true;
    }
    if (!file) {
      send(404, { error: 'screenshot not found' });
      return true;
    }
    res.writeHead(200, {
      'content-type': file.mime,
      // Short cache: a re-capture overwrites the same file name, so a day-long cache kept showing the old image
      'cache-control': isMedia ? 'public, max-age=300' : 'no-cache',
      'x-screenshot-source': file.source,
      ...(isMedia ? { 'access-control-allow-origin': '*' } : corsHeaders),
    });
    if (req.method === 'HEAD') {
      file.stream.destroy();
      res.end();
      return true;
    }
    file.stream.on('error', () => res.destroy());
    file.stream.pipe(res);
    return true;
  }

  return false;
}

module.exports = { handleWebhookRoutes };
