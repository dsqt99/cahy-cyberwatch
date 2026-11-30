// Per-profile execution queues, warm browser sessions, global concurrency gate, and anti-bot pacing.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function authHeaders(token) {
  return {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

// One browser per profile: FoxProfile returns 409 on a second launch, so queue jobs per profile.
const queues = new Map();
function enqueue(key, job) {
  const next = (queues.get(key) ?? Promise.resolve()).then(job, job);
  queues.set(key, next.catch(() => {}));
  return next;
}

function getQueuedProfiles() {
  return Array.from(queues.keys());
}

// Browser sessions kept warm between jobs (key = profile_id) so batches avoid relaunching Camoufox.
const sessions = new Map();

function stopSession(key) {
  const session = sessions.get(key);
  if (!session) return Promise.resolve(false);
  clearTimeout(session.timer);
  sessions.delete(key);
  return fetch(`${session.api}/browser/${encodeURIComponent(key)}/stop`, {
    method: 'POST',
    headers: authHeaders(session.token),
    signal: AbortSignal.timeout(30000),
  }).then(() => true, () => true);
}

function keepSessionWarm(key, api, token, ms) {
  const prev = sessions.get(key);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => enqueue(key, () => stopSession(key)), ms);
  timer.unref?.();
  sessions.set(key, { api, token, timer });
}

async function stopAllSessions() {
  await Promise.all(Array.from(sessions.keys()).map((key) => enqueue(key, () => stopSession(key))));
}

// Global cap on simultaneously running capture jobs (max <= 0 = unlimited).
const gate = { active: 0, waiters: [] };
async function acquire(max) {
  if (!(max > 0)) return false;
  while (gate.active >= max) await new Promise((resolve) => gate.waiters.push(resolve));
  gate.active++;
  return true;
}

function release() {
  gate.active = Math.max(0, gate.active - 1);
  gate.waiters.shift()?.();
}

// Random pause between consecutive jobs on the same profile (Facebook/TikTok only).
const lastEnd = new Map();
async function pace(profileId, paced, jitterMs) {
  if (!paced || !jitterMs || !(jitterMs[1] > 0)) return;
  const last = lastEnd.get(profileId);
  if (!last) return;
  const gap = jitterMs[0] + Math.random() * Math.max(0, jitterMs[1] - jitterMs[0]);
  const wait = last + gap - Date.now();
  if (wait > 0) await sleep(wait);
}

function markJobFinished(profileId) {
  lastEnd.set(profileId, Date.now());
}

// Facebook auth/block wall detection, shared by feed, warmup and screenshot jobs.
const AUTH_WALL_RE =
  /facebook\.com\/(login|checkpoint|recover|two_step_verification|two_factor|confirmemail|ajax\/login)|[?&/]login\.php/i;
const BLOCK_TEXT_RE =
  /temporarily blocked|tạm thời bị chặn|you can't use this feature|bạn không thể sử dụng tính năng này|account (has been |was )?(suspended|disabled|locked)|tài khoản (của bạn )?(đã )?bị (đình chỉ|vô hiệu hóa|khóa)|confirm (it's|that it's) you|xác nhận đó là bạn/i;
// Only the title and modal dialogs are scanned: feed post text could mention these phrases.
const AUTH_PROBE_SCRIPT = `(() => ({
  href: location.href,
  hasLoginForm: Boolean(
    document.querySelector('form[action*="login"], #login_popup_cta_form') ||
    (document.querySelector('input[name="email"]') && document.querySelector('input[name="pass"]'))
  ),
  blockText: [document.title, ...Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).map((d) => d.innerText || '')]
    .join(' ').slice(0, 4000)
}))()`;

// Circuit breaker: after a login/checkpoint/block wall, every FB job on that profile fails fast
// without touching Facebook until an admin clears it (POST /api/agent/fb_unblock).
// shortcut: in-memory, so a container restart clears it; the next job re-detects the wall once and re-blocks.
const blocked = new Map();

function blockProfile(profileId, reason) {
  if (!blocked.has(profileId)) blocked.set(profileId, { reason, since: new Date().toISOString() });
}

function unblockProfile(profileId) {
  return blocked.delete(profileId);
}

function getBlockedProfiles() {
  return Object.fromEntries(blocked);
}

function assertNotBlocked(profileId) {
  const b = blocked.get(profileId);
  if (!b) return;
  // Keeps the facebook_login_required prefix so n8n "Is Checkpoint?" branches still stop their loops.
  throw Object.assign(
    new Error(`facebook_login_required: profile ${profileId} paused since ${b.since} (${b.reason}); admin must re-login then POST /api/agent/fb_unblock`),
    { status: 423, noRetry: true },
  );
}

// Throws (and trips the breaker) when an auth probe or final URL shows a login/checkpoint/block wall.
function checkAuthProbe(profileId, probe) {
  const href = typeof probe === 'string' ? probe : probe?.href;
  const p = probe && typeof probe === 'object' ? probe : {};
  let reason = null;
  if (typeof href === 'string' && AUTH_WALL_RE.test(href)) reason = href.split('?')[0];
  else if (p.hasLoginForm) reason = 'facebook_login_modal';
  else if (BLOCK_TEXT_RE.test(String(p.blockText || ''))) reason = 'facebook_block_dialog';
  if (!reason) return String(href || '');
  blockProfile(profileId, reason);
  throw Object.assign(new Error(`facebook_login_required: ${reason}`), { status: 401, noRetry: true });
}

const DISMISS_ANON_MODAL_SCRIPT = `(() => {
  const closeSelectors = [
    '[role="dialog"] [aria-label="Đóng"]',
    '[role="dialog"] [aria-label="Close"]',
    '[role="dialog"] [aria-label="close"]',
    'div[aria-label="Đóng"]',
    'div[aria-label="Close"]'
  ];
  let clicked = false;
  for (const sel of closeSelectors) {
    const btn = document.querySelector(sel);
    if (btn && typeof btn.click === 'function') {
      btn.click();
      clicked = true;
    }
  }
  for (const dlg of Array.from(document.querySelectorAll('[role="dialog"], #login_popup_cta_form'))) {
    const hasLogin = Boolean(
      dlg.querySelector('form[action*="login"], input[name="email"], input[name="pass"]') ||
      /đăng nhập|log in/i.test(dlg.innerText || '')
    );
    if (hasLogin) {
      const layer = dlg.closest('div[class]')?.parentElement || dlg;
      if (layer && layer !== document.body) layer.remove();
      else dlg.remove();
    }
  }
  document.documentElement.style.overflow = 'auto';
  document.body.style.overflow = 'auto';
  return clicked;
})()`;

module.exports = {
  AUTH_PROBE_SCRIPT,
  DISMISS_ANON_MODAL_SCRIPT,
  checkAuthProbe,
  assertNotBlocked,
  blockProfile,
  unblockProfile,
  getBlockedProfiles,
  sleep,
  authHeaders,
  enqueue,
  getQueuedProfiles,
  sessions,
  stopSession,
  keepSessionWarm,
  stopAllSessions,
  acquire,
  release,
  pace,
  markJobFinished,
};
