const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  enqueue,
  acquire,
  release,
  sessions,
  launchBrowser,
  holdProfile,
  releaseProfile,
  getHeldProfiles,
  sleep,
} = require('../src/capture/sessions');

test('a queued job that waits longer than its budget gets 503 agent_busy and is never run late', async () => {
  let ranSecond = false;
  const first = enqueue('q1', () => sleep(250), { maxWaitMs: 0 });
  const second = enqueue(
    'q1',
    async () => {
      ranSecond = true;
    },
    { maxWaitMs: 60 },
  );
  await assert.rejects(second, (err) => err.status === 503 && /agent_busy/.test(err.message));
  await first;
  await sleep(20);
  assert.equal(ranSecond, false);
  // the queue is not poisoned: the next job still runs after the dropped one
  assert.equal(await enqueue('q1', async () => 'third', { maxWaitMs: 500 }), 'third');
});

test('a job that starts within its budget keeps running past it', async () => {
  const res = await enqueue('q2', async () => {
    await sleep(120);
    return 'done';
  }, { maxWaitMs: 50 });
  assert.equal(res, 'done');
});

test('waiting for a browser slot is bounded by the same budget', async () => {
  assert.equal(await acquire(1), true); // slot taken
  try {
    const t0 = Date.now();
    await assert.rejects(
      enqueue('q3', async () => acquire(1), { maxWaitMs: 80 }),
      (err) => err.status === 503 && /browser slots/.test(err.message),
    );
    assert.ok(Date.now() - t0 < 1000);
  } finally {
    release();
  }
  // slot free again: a normal job gets it
  assert.equal(await enqueue('q3', async () => acquire(1), { maxWaitMs: 500 }), true);
  release();
});

test('QUEUE_WAIT_SECONDS sets the default wait budget (0 = wait forever)', async () => {
  const prev = process.env.QUEUE_WAIT_SECONDS;
  try {
    process.env.QUEUE_WAIT_SECONDS = '0.05';
    const slow = enqueue('q4', () => sleep(200), { maxWaitMs: 0 });
    await assert.rejects(enqueue('q4', async () => 'x'), (err) => err.status === 503);
    await slow;
    process.env.QUEUE_WAIT_SECONDS = '0';
    const slow2 = enqueue('q4', () => sleep(150), { maxWaitMs: 0 });
    assert.equal(await enqueue('q4', async () => 'ok'), 'ok'); // no budget: waits for slow2
    await slow2;
  } finally {
    if (prev === undefined) delete process.env.QUEUE_WAIT_SECONDS;
    else process.env.QUEUE_WAIT_SECONDS = prev;
  }
});

test('a profile opened by an admin is never launched or stopped by jobs until released', async () => {
  const calls = [];
  const call = async (method, p) => {
    calls.push(`${method} ${p}`);
    if (p === '/launch') throw Object.assign(new Error('409 Browser already running'), { status: 409 });
    return { ok: true };
  };
  holdProfile('manual-login');
  try {
    assert.ok(getHeldProfiles()['manual-login']);
    await assert.rejects(
      () => launchBrowser(call, 'manual-login'),
      (err) => err.status === 423 && /profile_in_manual_use/.test(err.message),
    );
    assert.deepEqual(calls, []); // neither launch nor stop reached FoxProfile
    // other profiles are unaffected: an orphan there is still recovered
    await launchBrowser(
      async (method, p) => {
        calls.push(`${method} ${p}`);
        if (p === '/launch' && calls.filter((c) => c === 'POST /launch').length === 1) {
          throw Object.assign(new Error('409'), { status: 409 });
        }
        return {};
      },
      'other-profile',
    );
    assert.deepEqual(calls, ['POST /launch', 'POST /stop', 'POST /launch']);
  } finally {
    releaseProfile('manual-login');
  }
  assert.equal(getHeldProfiles()['manual-login'], undefined);
  calls.length = 0;
  await assert.rejects(() => launchBrowser(call, 'manual-login'), /409/); // released: normal recovery path again
});

test('holding a warm profile cancels its idle-stop timer so the browser is not closed under the admin', () => {
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
  }, 30);
  sessions.set('warm-held', { api: 'http://x', token: '', timer });
  holdProfile('warm-held');
  assert.equal(sessions.has('warm-held'), false);
  return sleep(80).then(() => {
    assert.equal(fired, false);
    releaseProfile('warm-held');
  });
});

test('a hold expires on its own', async () => {
  holdProfile('short-hold', 40);
  assert.ok(getHeldProfiles()['short-hold']);
  await sleep(80);
  assert.equal(getHeldProfiles()['short-hold'], undefined);
});
