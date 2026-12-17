// Per-profile execution queues, warm browser sessions, global concurrency gate, and anti-bot pacing.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function authHeaders(token) {
  return {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

const { AsyncLocalStorage } = require('node:async_hooks');

// How long a request may wait for its turn (profile queue + browser slot, combined) before it is refused
// with 503 agent_busy. Callers (n8n HTTP nodes) time out after 120-240 s, so waiting longer than that
// only leaves a "zombie" job that runs after its caller already gave up. 0 = wait forever.
function waitBudgetMs() {
  const s = Number(process.env.QUEUE_WAIT_SECONDS);
  return Number.isFinite(s) && s >= 0 ? s * 1000 : 60000;
}

function busyError(message) {
  return Object.assign(new Error(`agent_busy: ${message}`), { status: 503, noRetry: true });
}

// Carries the wait deadline of the request that enqueued a job down to acquire() inside it.
const waitContext = new AsyncLocalStorage();

// One browser per profile: FoxProfile returns 409 on a second launch, so queue jobs per profile.
// A job that has not started when its wait budget runs out is dropped and its caller gets 503 agent_busy.
const queues = new Map();
function enqueue(key, job, { maxWaitMs } = {}) {
  const budget = maxWaitMs ?? waitBudgetMs();
  const deadline = budget > 0 ? Date.now() + budget : Infinity;
  let started = false;
  let expired = false;
  let timer;
  const prev = queues.get(key) ?? Promise.resolve();
  const run = waitContext.run({ deadline }, () =>
    prev.then(() => {
      if (expired) return undefined; // caller already got 503: do not run the work late
      started = true;
      return job();
    }),
  );
  queues.set(key, run.catch(() => {}));
  if (!Number.isFinite(deadline)) return run;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (started) return;
      expired = true;
      reject(busyError(`profile ${key} is busy with other jobs (waited ${Math.round(budget / 1000)}s)`));
    }, budget);
  });
  return Promise.race([run, timeout]).finally(() => clearTimeout(timer));
}

// Profiles an admin opened by hand (dashboard "login" / profile launch) to sign in through noVNC. The agent
// does not track those browsers, so without this a job on the same profile would see 409 "already running"
// and stop the browser mid-login. Held profiles refuse jobs with 423 until released or the hold expires.
const manualHolds = new Map();
const HOLD_MS = 60 * 60 * 1000;

function holdProfile(profileId, ms = HOLD_MS) {
  manualHolds.set(profileId, { since: new Date().toISOString(), until: Date.now() + ms });
  const warm = sessions.get(profileId);
  if (warm) {
    clearTimeout(warm.timer); // keep the browser, but stop the idle timer from closing it under the admin
    sessions.delete(profileId);
  }
}

function releaseProfile(profileId) {
  return manualHolds.delete(profileId);
}

function getHeldProfiles() {
  return Object.fromEntries(
    Array.from(manualHolds.keys()).flatMap((id) => {
      const h = heldProfile(id);
      return h ? [[id, { since: h.since, until: new Date(h.until).toISOString() }]] : [];
    }),
  );
}

function heldProfile(profileId) {
  const h = manualHolds.get(profileId);
  if (h && Date.now() > h.until) manualHolds.delete(profileId);
  return manualHolds.get(profileId) ?? null;
}

function assertNotHeld(profileId) {
  const h = heldProfile(profileId);
  if (!h) return;
  throw Object.assign(
    new Error(
      `profile_in_manual_use: profile ${profileId} was opened by an admin at ${h.since}; jobs resume after ` +
        `fb-login/finish, a manual stop, or ${new Date(h.until).toISOString()}`,
    ),
    { status: 423, noRetry: true },
  );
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
  const timer = setTimeout(() => enqueue(key, () => stopSession(key), { maxWaitMs: 0 }), ms);
  timer.unref?.();
  sessions.set(key, { api, token, timer });
}

// POST /launch through a profile-bound `call(method, path)`. FoxProfile answers 409 "Browser already
// running" when a browser this agent no longer tracks is still up (agent restarted or crashed mid-job:
// `sessions` is in memory). Jobs on one profile are serialized by enqueue(), so nothing else is using
// it: stop the orphan and start a clean browser instead of failing every job until someone intervenes.
// Exception: a profile an admin opened by hand (holdProfile) is never touched.
async function launchBrowser(call, profileId) {
  assertNotHeld(profileId);
  try {
    return await call('POST', '/launch');
  } catch (e) {
    if (e.status !== 409) throw e;
  }
  await call('POST', '/stop').catch(() => {});
  await sleep(1500);
  return call('POST', '/launch');
}

async function stopAllSessions() {
  await Promise.all(
    Array.from(sessions.keys()).map((key) => enqueue(key, () => stopSession(key), { maxWaitMs: 0 })),
  );
}

// Global cap on simultaneously running capture jobs (max <= 0 = unlimited). Waiting for a slot shares the
// wait budget of the request that enqueued the job (see enqueue), so queue + slot wait together stay bounded.
const gate = { active: 0, waiters: [] };
async function acquire(max) {
  if (!(max > 0)) return false;
  const deadline = waitContext.getStore()?.deadline ?? Infinity;
  while (gate.active >= max) {
    const left = deadline - Date.now();
    if (left <= 0) throw busyError(`all ${max} browser slots are in use`);
    await new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const i = gate.waiters.indexOf(wake);
        if (i >= 0) gate.waiters.splice(i, 1);
        resolve();
      }, Math.min(left, 2 ** 31 - 1));
      gate.waiters.push(wake);
    });
  }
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
  // Anonymous post permalinks render the post itself inside a role="dialog" whose header also says
  // "Đăng nhập": never close or remove a dialog that holds the post.
  const holdsPost = (el) => Boolean(el && el.querySelector('[role="article"], div[aria-posinset]'));
  let clicked = false;
  for (const sel of closeSelectors) {
    const btn = document.querySelector(sel);
    if (btn && typeof btn.click === 'function' && !holdsPost(btn.closest('[role="dialog"]'))) {
      btn.click();
      clicked = true;
    }
  }
  for (const dlg of Array.from(document.querySelectorAll('[role="dialog"], #login_popup_cta_form'))) {
    if (holdsPost(dlg)) continue;
    const hasLogin = Boolean(
      dlg.querySelector('form[action*="login"], input[name="email"], input[name="pass"]') ||
      /đăng nhập|log in/i.test(dlg.innerText || '')
    );
    if (hasLogin) {
      const layer = dlg.closest('div[class]')?.parentElement || dlg;
      if (layer && layer !== document.body && !holdsPost(layer)) layer.remove();
      else dlg.remove();
    }
  }
  // The login modal leaves a fixed full-screen translucent backdrop that washes out the post in screenshots.
  for (const el of Array.from(document.querySelectorAll('body *'))) {
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' || holdsPost(el)) continue;
    const b = el.getBoundingClientRect();
    if (b.width < innerWidth * 0.9 || b.height < innerHeight * 0.9) continue;
    const alpha = Number((cs.backgroundColor.match(/rgba\\([^)]*,\\s*([\\d.]+)\\)/) || [])[1] ?? 1);
    if (alpha > 0 && alpha < 1) el.style.display = 'none';
  }
  // Fixed/sticky top bars (login banner, group name header) cover the post's author line once scrolled to it.
  for (const el of Array.from(document.querySelectorAll('body *'))) {
    const cs = getComputedStyle(el);
    if ((cs.position !== 'fixed' && cs.position !== 'sticky') || holdsPost(el)) continue;
    const b = el.getBoundingClientRect();
    if (b.top <= 1 && b.height > 0 && b.height < innerHeight * 0.3) el.style.display = 'none';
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
  launchBrowser,
  holdProfile,
  releaseProfile,
  getHeldProfiles,
  assertNotHeld,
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
