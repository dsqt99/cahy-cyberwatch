// Notifications feed + Admin notification channel settings (Telegram live, Email in development).
const { requireAdmin } = require('../auth');
const { sendJson, readJsonBody } = require('../http');

const DEFAULT_EVENTS = {
  fb_checkpoint: true,
  hot_negative: true,
  warmup_status: false,
  system_error: true,
};

let schemaReady = false;
async function ensureNotificationsTable(pool) {
  if (schemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warning', 'error', 'success')),
      source TEXT DEFAULT 'system',
      link TEXT,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC);
  `);
  schemaReady = true;
}

function maskToken(token) {
  const s = String(token || '').trim();
  if (!s) return '';
  if (s.length <= 10) return '••••••';
  return `${s.slice(0, 6)}••••••${s.slice(-4)}`;
}

async function readNotificationSettings(pool) {
  const r = await pool.query(
    `SELECT key_name, setting_value FROM settings
     WHERE key_name IN (
       'notify_telegram_enabled',
       'notify_telegram_bot_token',
       'notify_telegram_chat_id',
       'notify_events'
     )`,
  );
  const map = new Map(r.rows.map((row) => [row.key_name, row.setting_value]));
  let events = { ...DEFAULT_EVENTS };
  try {
    const parsed = JSON.parse(map.get('notify_events') || '{}');
    if (parsed && typeof parsed === 'object') {
      events = { ...DEFAULT_EVENTS, ...parsed };
    }
  } catch {
    // keep defaults
  }
  const botToken = String(map.get('notify_telegram_bot_token') || '').trim();
  return {
    telegram: {
      enabled: map.get('notify_telegram_enabled') === 'true',
      chat_id: String(map.get('notify_telegram_chat_id') || '').trim(),
      has_bot_token: Boolean(botToken),
      bot_token_masked: maskToken(botToken),
      _raw_token: botToken,
    },
    email: {
      enabled: false,
      status: 'in_development',
    },
    events,
  };
}

async function upsertSetting(pool, key, value, description) {
  await pool.query(
    `INSERT INTO settings (key_name, setting_value, description, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (key_name) DO UPDATE SET
       setting_value = EXCLUDED.setting_value,
       updated_at = now()`,
    [key, String(value ?? ''), description],
  );
}

async function sendTelegramMessage(botToken, chatId, text) {
  const token = String(botToken || '').trim();
  const chat = String(chatId || '').trim();
  if (!token || !chat) {
    return { ok: false, error: 'Thiếu Bot Token hoặc Chat ID Telegram.' };
  }
  const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chat,
      text,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    return {
      ok: false,
      error: data.description || `Telegram API HTTP ${res.status}`,
    };
  }
  return { ok: true, message_id: data.result?.message_id ?? null };
}

async function handleNotificationsRoutes({ req, res, pathname, q, pool }) {
  if (!pathname.startsWith('/api/notifications')) return false;
  await ensureNotificationsTable(pool);

  // 1. GET /api/notifications — list recent notifications + unread count
  if (pathname === '/api/notifications' && req.method === 'GET') {
    const limit = Math.min(Math.max(Number(q.get('limit') || 30), 1), 100);
    const [listRes, countRes] = await Promise.all([
      pool.query(
        `SELECT id, title, message, level, source, link, is_read, created_at
         FROM notifications
         ORDER BY created_at DESC
         LIMIT $1`,
        [limit],
      ),
      pool.query(`SELECT COUNT(*)::int AS unread FROM notifications WHERE is_read = FALSE`),
    ]);
    sendJson(res, 200, {
      data: listRes.rows,
      unreadCount: countRes.rows[0]?.unread ?? 0,
    });
    return true;
  }

  // 2. POST /api/notifications — create a notification (Admin or internal webhook token)
  if (pathname === '/api/notifications' && req.method === 'POST') {
    const webhookToken = String(process.env.WEBHOOK_TOKEN || '').trim();
    const givenToken = String(req.headers['x-cahy-token'] || '').trim();
    const tokenAuthorized = Boolean(webhookToken) && givenToken === webhookToken;
    if (!tokenAuthorized && !requireAdmin(req, res)) return true;

    const body = await readJsonBody(req);
    const title = String(body.title || '').trim();
    const message = String(body.message || '').trim();
    if (!title || !message) {
      sendJson(res, 400, { ok: false, error: 'Thiếu tiêu đề hoặc nội dung thông báo.' });
      return true;
    }
    const level = ['info', 'warning', 'error', 'success'].includes(body.level) ? body.level : 'info';
    const source = String(body.source || 'system').trim().slice(0, 64);
    const link = body.link ? String(body.link).trim().slice(0, 500) : null;

    const inserted = await pool.query(
      `INSERT INTO notifications (title, message, level, source, link)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, title, message, level, source, link, is_read, created_at`,
      [title, message, level, source, link],
    );

    let telegramResult = null;
    if (body.send_telegram !== false) {
      const cfg = await readNotificationSettings(pool);
      if (cfg.telegram.enabled && cfg.telegram._raw_token && cfg.telegram.chat_id) {
        telegramResult = await sendTelegramMessage(
          cfg.telegram._raw_token,
          cfg.telegram.chat_id,
          `[${title}]\n${message}`,
        ).catch((err) => ({ ok: false, error: err.message }));
      }
    }

    sendJson(res, 200, { ok: true, data: inserted.rows[0], telegram: telegramResult });
    return true;
  }

  // 3. POST /api/notifications/read-all — mark all as read
  if (pathname === '/api/notifications/read-all' && req.method === 'POST') {
    await pool.query(`UPDATE notifications SET is_read = TRUE WHERE is_read = FALSE`);
    sendJson(res, 200, { ok: true });
    return true;
  }

  // 4. PATCH /api/notifications/:id/read — mark one notification as read
  const readMatch = pathname.match(/^\/api\/notifications\/([^/]+)\/read$/);
  if (readMatch && req.method === 'PATCH') {
    const id = decodeURIComponent(readMatch[1]);
    await pool.query(`UPDATE notifications SET is_read = TRUE WHERE id::text = $1`, [id]);
    sendJson(res, 200, { ok: true });
    return true;
  }

  // 5. GET /api/notifications/settings (Admin-only)
  if (pathname === '/api/notifications/settings' && req.method === 'GET') {
    if (!requireAdmin(req, res)) return true;
    const cfg = await readNotificationSettings(pool);
    sendJson(res, 200, {
      data: {
        telegram: {
          enabled: cfg.telegram.enabled,
          chat_id: cfg.telegram.chat_id,
          has_bot_token: cfg.telegram.has_bot_token,
          bot_token_masked: cfg.telegram.bot_token_masked,
        },
        email: cfg.email,
        events: cfg.events,
      },
    });
    return true;
  }

  // 6. PUT /api/notifications/settings (Admin-only)
  if (pathname === '/api/notifications/settings' && req.method === 'PUT') {
    if (!requireAdmin(req, res)) return true;
    const body = await readJsonBody(req);
    const tg = body.telegram || {};

    await upsertSetting(
      pool,
      'notify_telegram_enabled',
      tg.enabled ? 'true' : 'false',
      'Bật/tắt gửi cảnh báo qua Telegram',
    );
    await upsertSetting(
      pool,
      'notify_telegram_chat_id',
      String(tg.chat_id ?? '').trim(),
      'Telegram Chat ID / Group ID nhận cảnh báo',
    );
    if (typeof tg.bot_token === 'string' && tg.bot_token.trim()) {
      await upsertSetting(
        pool,
        'notify_telegram_bot_token',
        tg.bot_token.trim(),
        'Telegram Bot Token',
      );
    }
    if (body.events && typeof body.events === 'object') {
      const merged = { ...DEFAULT_EVENTS };
      for (const k of Object.keys(DEFAULT_EVENTS)) {
        if (typeof body.events[k] === 'boolean') merged[k] = body.events[k];
      }
      await upsertSetting(pool, 'notify_events', JSON.stringify(merged), 'Các sự kiện gửi thông báo');
    }

    const updated = await readNotificationSettings(pool);
    sendJson(res, 200, {
      ok: true,
      data: {
        telegram: {
          enabled: updated.telegram.enabled,
          chat_id: updated.telegram.chat_id,
          has_bot_token: updated.telegram.has_bot_token,
          bot_token_masked: updated.telegram.bot_token_masked,
        },
        email: updated.email,
        events: updated.events,
      },
    });
    return true;
  }

  // 7. POST /api/notifications/test-telegram (Admin-only)
  if (pathname === '/api/notifications/test-telegram' && req.method === 'POST') {
    if (!requireAdmin(req, res)) return true;
    const body = await readJsonBody(req);
    const saved = await readNotificationSettings(pool);
    const botToken = String(body.bot_token || '').trim() || saved.telegram._raw_token;
    const chatId = String(body.chat_id || '').trim() || saved.telegram.chat_id;

    if (!botToken || !chatId) {
      sendJson(res, 400, {
        ok: false,
        error: 'Vui lòng nhập đầy đủ Bot Token và Chat ID trước khi gửi thử.',
      });
      return true;
    }

    const nowStr = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    const text = `✅ [CAHY CyberWatch] Kết nối Telegram thành công!\nThời gian kiểm tra: ${nowStr}`;
    const tgRes = await sendTelegramMessage(botToken, chatId, text);
    if (!tgRes.ok) {
      sendJson(res, 400, { ok: false, error: tgRes.error });
      return true;
    }

    await pool.query(
      `INSERT INTO notifications (title, message, level, source)
       VALUES ($1, $2, 'success', 'telegram')`,
      ['Kết nối Telegram thành công', `Đã gửi tin nhắn kiểm tra tới Chat ID ${chatId}.`],
    );

    sendJson(res, 200, {
      ok: true,
      message_id: tgRes.message_id,
      message: 'Đã gửi tin nhắn kiểm tra tới Telegram thành công.',
    });
    return true;
  }

  return false;
}

module.exports = { handleNotificationsRoutes };
