const test = require('node:test');
const assert = require('node:assert');
const {
  runFbJoinGroup,
  normalizeGroupUrl,
  checkJoinBudget,
  recordJoin,
  resetJoinBudget,
  setJoinDelayScale,
  MAX_JOINS_PER_DAY,
  MIN_GAP_MS,
  stopAllSessions,
  unblockProfile,
} = require('../src/capture');

setJoinDelayScale(0);
const realFetch = global.fetch;
const OPTS = { api: 'http://fox.test/api/v1', token: 't', defaultProfile: 'fb-hungyen-main' };
const RECT = { x: 400, y: 300, w: 120, h: 36, vw: 1280, vh: 800 };

// Stubs FoxProfile: `states` is the sequence of GROUP_STATE_SCRIPT results; records clicks and key presses.
function stubFox(states) {
  const calls = { clicks: [], presses: [], navigations: [] };
  let i = 0;
  global.fetch = async (url, init = {}) => {
    const p = new URL(String(url)).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    const json = async () => {
      if (p.endsWith('/page/evaluate')) {
        if (body.script.includes('dialogNeedsInput')) return { result: states[Math.min(i++, states.length - 1)] };
        return { result: { href: 'https://www.facebook.com/', title: 'Facebook', hasLoginForm: false } };
      }
      if (p.endsWith('/page/click-at')) calls.clicks.push(body);
      if (p.endsWith('/page/press')) calls.presses.push(body.key);
      if (p.endsWith('/page/navigate')) calls.navigations.push(body.url);
      return { ok: true };
    };
    return { ok: true, status: 200, json };
  };
  return calls;
}
const st = (over) => ({ href: 'https://www.facebook.com/groups/g1', title: 'Nhóm Kín | Facebook', state: 'not_joined', rect: RECT, hasDialog: false, dialogNeedsInput: false, dialogText: '', ...over });
const join = (body = {}) => runFbJoinGroup({ url: 'https://www.facebook.com/groups/g1?x=1', ...body }, OPTS);

test.afterEach(async () => {
  resetJoinBudget();
  unblockProfile('fb-hungyen-main');
  await stopAllSessions();
  global.fetch = realFetch;
});

test('normalizeGroupUrl keeps only facebook group URLs', () => {
  assert.strictEqual(normalizeGroupUrl('https://m.facebook.com/groups/123/?a=b'), 'https://www.facebook.com/groups/123');
  assert.throws(() => normalizeGroupUrl('https://www.facebook.com/somepage'), (e) => e.status === 400);
  assert.throws(() => normalizeGroupUrl('https://evil.com/groups/1'), (e) => e.status === 400);
  assert.throws(() => normalizeGroupUrl('not a url'), (e) => e.status === 400);
});

test('join budget: min gap and daily cap', () => {
  const t0 = Date.parse('2026-12-05T03:00:00Z');
  checkJoinBudget('p', t0);
  recordJoin('p', t0);
  assert.throws(() => checkJoinBudget('p', t0 + MIN_GAP_MS - 1000), (e) => e.status === 429);
  checkJoinBudget('p', t0 + MIN_GAP_MS + 1000);
  for (let n = 1; n < MAX_JOINS_PER_DAY; n++) recordJoin('p', t0 + n * MIN_GAP_MS * 2);
  assert.throws(() => checkJoinBudget('p', t0 + 10 * MIN_GAP_MS), (e) => e.status === 429 && /limit/.test(e.message));
  checkJoinBudget('p', t0 + 25 * 3600e3);
});

test('clicks Join group inside the button box and reports requested', async () => {
  const calls = stubFox([st(), st(), st({ state: 'pending', rect: null })]);
  const res = await join();
  assert.strictEqual(res.status, 'requested');
  assert.strictEqual(res.clicked, true);
  assert.strictEqual(res.group_name, 'Nhóm Kín');
  assert.strictEqual(calls.clicks.length, 1);
  const { x, y } = calls.clicks[0];
  assert.ok(x >= RECT.x && x <= RECT.x + RECT.w && y >= RECT.y && y <= RECT.y + RECT.h);
  assert.notStrictEqual(x, RECT.x + RECT.w / 2 + 0.5); // not pinned to a constant spot
  assert.ok(calls.navigations[0] === 'https://www.facebook.com/' && calls.navigations[1] === 'https://www.facebook.com/groups/g1');
});

test('header unmounted after scrolling (unknown state) -> scrolls back to top, re-reads and still clicks', async () => {
  const calls = stubFox([st(), st({ state: 'unknown', rect: null }), st(), st({ state: 'pending', rect: null })]);
  const res = await join();
  assert.strictEqual(res.status, 'requested');
  assert.strictEqual(calls.clicks.length, 1);
});

test('dry_run reports dry_run_ready without clicking or using the budget', async () => {
  const calls = stubFox([st()]);
  const res = await join({ dry_run: true });
  assert.strictEqual(res.status, 'dry_run_ready');
  assert.strictEqual(calls.clicks.length, 0);
  checkJoinBudget('fb-hungyen-main');
});

test('already member / pending groups are never clicked', async () => {
  let calls = stubFox([st({ state: 'joined', rect: null })]);
  assert.strictEqual((await join()).status, 'already_member');
  assert.strictEqual(calls.clicks.length, 0);
  calls = stubFox([st({ state: 'pending', rect: null })]);
  assert.strictEqual((await join()).status, 'pending');
  assert.strictEqual(calls.clicks.length, 0);
});

test('membership questions are not answered: dialog closed with Escape and reported', async () => {
  const calls = stubFox([st(), st(), st({ hasDialog: true, dialogNeedsInput: true, dialogText: 'answer these questions' })]);
  const res = await join();
  assert.strictEqual(res.status, 'questions_required');
  assert.strictEqual(calls.clicks.length, 1);
  assert.deepStrictEqual(calls.presses, ['Escape']);
});

test('no join button -> no click; anonymous profile refused; 4th request in a day refused', async () => {
  let calls = stubFox([st({ state: 'unknown', rect: null })]);
  assert.strictEqual((await join()).status, 'no_join_button');
  assert.strictEqual(calls.clicks.length, 0);
  await assert.rejects(() => join({ profile_id: 'fb-public-anon' }), (e) => e.status === 400);

  stubFox([st(), st(), st({ state: 'pending', rect: null })]);
  const now = Date.now();
  for (let n = 0; n < MAX_JOINS_PER_DAY; n++) recordJoin('fb-hungyen-main', now - (n + 1) * MIN_GAP_MS * 2);
  await assert.rejects(() => join(), (e) => e.status === 429);
});

const LLM_OPTS = {
  ...OPTS,
  llm: { baseUrl: 'https://vllm.test/v1', apiKey: 'test-key', model: 'qwen-4-35b-a3b', disableThinking: 'true' },
};

function stubFoxAndVllm({ states, extracted, vllmHandler }) {
  const calls = { clicks: [], presses: [], keyboards: [], navigations: [], llmBodies: [] };
  let i = 0;
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : {};
    if (u === 'https://vllm.test/v1/chat/completions') {
      calls.llmBodies.push(body);
      return vllmHandler(body, calls.llmBodies.length - 1);
    }
    const p = new URL(u).pathname;
    const json = async () => {
      if (p.endsWith('/page/evaluate')) {
        if (body.script.includes('EXTRACT_QUESTIONS_SCRIPT') || body.script.includes('SKIP_LINES')) return { result: extracted };
        if (body.script.includes('data-cahy-submit') && body.script.includes('scrollIntoView')) return { result: { disabled: false, rect: RECT } };
        if (body.script.includes('scrollIntoView')) return { result: RECT };
        if (body.script.includes('dialogNeedsInput')) return { result: states[Math.min(i++, states.length - 1)] };
        return { result: { href: 'https://www.facebook.com/', title: 'Facebook', hasLoginForm: false } };
      }
      if (p.endsWith('/page/click-at')) calls.clicks.push(body);
      if (p.endsWith('/page/press')) calls.presses.push(body.key);
      if (p.endsWith('/page/keyboard')) calls.keyboards.push(body.text);
      if (p.endsWith('/page/navigate')) calls.navigations.push(body.url);
      return { ok: true };
    };
    return { ok: true, status: 200, json };
  };
  return calls;
}

test('answer_questions uses vLLM per question, types text, clicks radio/rules/submit and returns requested', async () => {
  const extracted = {
    questions: [
      { kind: 'text', qAttr: 'q-0', prompt: 'Bạn đến từ đâu và vì sao muốn vào nhóm?', value: '', top: 100 },
      {
        kind: 'radio',
        qAttr: 'q-1',
        prompt: 'Bạn có cam kết không đăng tin rác?',
        options: [
          { optAttr: 'opt-0', text: 'Không chắc', checked: false },
          { optAttr: 'opt-1', text: 'Tôi đồng ý tuân thủ', checked: false },
        ],
        top: 220,
      },
      { kind: 'rules', qAttr: 'q-2', optAttr: 'opt-2', prompt: 'Tôi đồng ý với quy tắc nhóm', checked: false, top: 340 },
    ],
    hasSubmit: true,
    submitDisabled: false,
  };
  const calls = stubFoxAndVllm({
    states: [
      st(),
      st(),
      st({ hasDialog: true, dialogNeedsInput: true, dialogText: 'answer these questions' }),
      st({ state: 'pending', rect: null, hasDialog: false, dialogNeedsInput: false }),
    ],
    extracted,
    vllmHandler: async (body, idx) => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: idx === 0 ? '<think>ok</think>Mình ở Hưng Yên, muốn vào nhóm cập nhật tin tức địa phương ạ.' : '1' } }],
      }),
    }),
  });

  const res = await runFbJoinGroup({ url: 'https://www.facebook.com/groups/g1', answer_questions: true }, LLM_OPTS);
  assert.strictEqual(res.status, 'requested');
  assert.strictEqual(res.clicked, true);
  assert.strictEqual(calls.llmBodies.length, 2, 'calls vLLM once per non-rules question');
  assert.strictEqual(calls.llmBodies[0].chat_template_kwargs.enable_thinking, false);
  assert.deepStrictEqual(calls.keyboards, ['Mình ở Hưng Yên, muốn vào nhóm cập nhật tin tức địa phương ạ.']);
  // Clicks: Join button + text box + radio opt-1 + rules opt-2 + Submit
  assert.strictEqual(calls.clicks.length, 5);
  assert.strictEqual(res.answered_questions.length, 3);
  assert.strictEqual(res.answered_questions[1].answer, 'Tôi đồng ý tuân thủ');
});

test('pending group with answerRect + answer_questions opens questions, answers with vLLM, and submits', async () => {
  const extracted = {
    questions: [{ kind: 'text', qAttr: 'q-0', prompt: 'Mục đích tham gia nhóm?', value: '', top: 100 }],
    hasSubmit: true,
    submitDisabled: false,
  };
  const calls = stubFoxAndVllm({
    states: [
      st({ state: 'pending', rect: null, answerRect: RECT }),
      st({ state: 'pending', rect: null, answerRect: RECT }),
      st({ state: 'pending', rect: null, hasDialog: true, dialogNeedsInput: true, dialogText: 'trả lời câu hỏi' }),
      st({ state: 'pending', rect: null, hasDialog: false, dialogNeedsInput: false }),
    ],
    extracted,
    vllmHandler: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'Mình muốn theo dõi thông tin cộng đồng và tuân thủ nội quy.' } }] }),
    }),
  });

  const res = await runFbJoinGroup({ url: 'https://www.facebook.com/groups/g1', answer_questions: true }, LLM_OPTS);
  assert.strictEqual(res.status, 'requested');
  assert.strictEqual(calls.llmBodies.length, 1);
  assert.deepStrictEqual(calls.keyboards, ['Mình muốn theo dõi thông tin cộng đồng và tuân thủ nội quy.']);
});

test('vLLM HTTP 500 during answer_questions closes dialog with Escape and falls back to questions_required', async () => {
  const extracted = {
    questions: [{ kind: 'text', qAttr: 'q-0', prompt: 'Giới thiệu bản thân?', value: '', top: 100 }],
    hasSubmit: true,
    submitDisabled: false,
  };
  const calls = stubFoxAndVllm({
    states: [st(), st(), st({ hasDialog: true, dialogNeedsInput: true, dialogText: 'answer these questions' })],
    extracted,
    vllmHandler: async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: { message: 'vLLM offline' } }),
    }),
  });

  const res = await runFbJoinGroup({ url: 'https://www.facebook.com/groups/g1', answer_questions: true }, LLM_OPTS);
  assert.strictEqual(res.status, 'questions_required');
  assert.deepStrictEqual(calls.presses, ['Escape']);
  assert.ok(/500/.test(res.detail));
});
