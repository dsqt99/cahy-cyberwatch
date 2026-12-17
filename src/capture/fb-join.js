// Human-like "Join group" request for a private Facebook group over FoxProfile/Camoufox.
// Opens the home feed first like a person, scrolls a little, opens the group, reads it for a few seconds,
// then clicks the real "Join group" button with a trusted mouse event (Camoufox humanize moves the cursor
// along a curve). When `answer_questions` is enabled and `llm` is configured, it extracts any membership
// questions / rules agreement dialog, asks vLLM one question at a time, types/clicks the answers, and submits.
// Hard limits (per profile): MAX_JOINS_PER_DAY requests in 24h and MIN_GAP_MS between two requests.
const { recordJobStart, recordJobEnd } = require('./telemetry');
const {
  sleep,
  authHeaders,
  enqueue,
  sessions,
  keepSessionWarm,
  launchBrowser,
  acquire,
  release,
  markJobFinished,
  AUTH_PROBE_SCRIPT,
  checkAuthProbe,
  assertNotBlocked,
} = require('./sessions');
const { resolveProfileId } = require('./engine');
const { detectGroupAccess } = require('./fb-feed');

const MAX_JOINS_PER_DAY = 3;
const MIN_GAP_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const joinLog = new Map(); // profileId -> [timestamps of clicked requests]

function randInt(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

let delayScale = 1;
function setJoinDelayScale(x) {
  delayScale = x;
}
const pause = (lo, hi) => sleep(Math.round(randInt(lo, hi) * delayScale));

function normalizeGroupUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw Object.assign(new Error('url must be a Facebook group URL'), { status: 400 });
  }
  if (u.protocol !== 'https:' || !/^(www\.|m\.|web\.)?facebook\.com$/i.test(u.hostname) || !/^\/groups\/[^/]+/i.test(u.pathname)) {
    throw Object.assign(new Error('url must be a Facebook group URL'), { status: 400 });
  }
  const id = u.pathname.split('/')[2];
  return `https://www.facebook.com/groups/${id}`;
}

// Throws 429 when the per-profile joining budget is used up. `now` is injectable for tests.
function checkJoinBudget(profileId, now = Date.now()) {
  const recent = (joinLog.get(profileId) || []).filter((t) => now - t < DAY_MS);
  joinLog.set(profileId, recent);
  if (recent.length >= MAX_JOINS_PER_DAY) {
    throw Object.assign(new Error(`join limit reached: ${MAX_JOINS_PER_DAY} requests per 24h for ${profileId}`), { status: 429 });
  }
  if (recent.length && now - recent[recent.length - 1] < MIN_GAP_MS) {
    throw Object.assign(new Error(`join too soon: wait ${Math.ceil((MIN_GAP_MS - (now - recent[recent.length - 1])) / 60000)} min`), {
      status: 429,
    });
  }
}
function recordJoin(profileId, now = Date.now()) {
  joinLog.set(profileId, [...(joinLog.get(profileId) || []), now]);
}
function resetJoinBudget() {
  joinLog.clear();
}

function stripThinking(text) {
  const raw = String(text || '');
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/gi, '').trim();
}

function parseOptionIndex(text, count) {
  if (!(count > 0)) return 0;
  const clean = stripThinking(text);
  const m = clean.match(/\b(\d+)\b/);
  if (!m) return 0;
  const idx = Number(m[1]);
  return Number.isInteger(idx) && idx >= 0 && idx < count ? idx : 0;
}

function parseOptionIndices(text, count) {
  if (!(count > 0)) return [];
  const clean = stripThinking(text);
  const arrMatch = clean.match(/\[[\s\d,]*\]/);
  if (arrMatch) {
    try {
      const parsed = JSON.parse(arrMatch[0]);
      if (Array.isArray(parsed)) {
        const valid = [...new Set(parsed.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < count))];
        if (valid.length) return valid;
      }
    } catch {
      // fall through to regex fallback
    }
  }
  const nums = [...clean.matchAll(/\b(\d+)\b/g)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isInteger(n) && n >= 0 && n < count);
  const unique = [...new Set(nums)];
  return unique.length ? unique : [0];
}

function shouldDisableThinking(llm) {
  const flag = String(llm?.disableThinking ?? '').trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(flag)) return false;
  if (['1', 'true', 'yes', 'on'].includes(flag)) return true;
  return !String(llm?.baseUrl || '').includes('api.openai.com');
}

async function askVllmForQuestion(q, { groupName = '', llm }) {
  if (q.kind === 'rules') {
    return { kind: 'rules', prompt: q.prompt || 'Đồng ý quy tắc nhóm', answer: true, label: 'Đồng ý nội quy' };
  }

  const baseUrl = String(llm?.baseUrl || '').replace(/\/+$/, '');
  const apiKey = String(llm?.apiKey || '').trim();
  const model = String(llm?.model || '').trim();
  if (!baseUrl || !model) {
    throw new Error('LLM baseUrl and model are required to answer membership questions');
  }

  const groupLabel = groupName ? `"${groupName}"` : 'nhóm Facebook này';
  let messages;

  if (q.kind === 'text') {
    messages = [
      {
        role: 'system',
        content:
          `Bạn là người dùng Facebook bình thường đang xin vào nhóm ${groupLabel}. ` +
          'Trả lời CỰC NGẮN GỌN như người thật nhắn nhanh: chỉ 1 cụm từ hoặc 1 câu rất ngắn (2 đến 12 chữ, tối đa 60 ký tự, ví dụ: "Ở Hưng Yên", "Đồng ý ạ", "Xem tin tức", "Hóng tin địa phương"). ' +
          'KHÔNG trình bày dài dòng, KHÔNG văn phong trang trọng, KHÔNG giải thích thêm, KHÔNG ngoặc kép hay markdown, KHÔNG nhắc tới AI, bot, giám sát hay công an.',
      },
      {
        role: 'user',
        content: `Câu hỏi:\n${q.prompt || 'Vì sao bạn muốn tham gia nhóm?'}`,
      },
    ];
  } else if (q.kind === 'radio') {
    const optsText = (q.options || []).map((o, i) => `${i}: ${o.text}`).join('\n');
    messages = [
      {
        role: 'system',
        content:
          `Bạn đang trả lời câu hỏi trắc nghiệm (chọn 1 đáp án) để xin tham gia ${groupLabel}. ` +
          'Chọn phương án lịch sự, hợp lý nhất và thể hiện đồng ý với nội quy nhóm. ' +
          'CHỈ trả về DUY NHẤT 1 số nguyên là chỉ số của phương án (ví dụ: 0), không giải thích thêm.',
      },
      {
        role: 'user',
        content: `Câu hỏi: ${q.prompt || 'Chọn một phương án'}\nCác lựa chọn:\n${optsText}`,
      },
    ];
  } else {
    const optsText = (q.options || []).map((o, i) => `${i}: ${o.text}`).join('\n');
    messages = [
      {
        role: 'system',
        content:
          `Bạn đang trả lời câu hỏi nhiều lựa chọn (checkbox) để xin tham gia ${groupLabel}. ` +
          'Chọn các phương án phù hợp, lịch sự và đồng ý với nội quy nhóm. ' +
          'CHỈ trả về một mảng JSON các chỉ số nguyên (ví dụ: [0] hoặc [0, 1]), không giải thích thêm.',
      },
      {
        role: 'user',
        content: `Câu hỏi: ${q.prompt || 'Chọn các phương án phù hợp'}\nCác lựa chọn:\n${optsText}`,
      },
    ];
  }

  const payload = {
    model,
    messages,
    temperature: 0.4,
    max_tokens: q.kind === 'text' ? 60 : 220,
    ...(shouldDisableThinking(llm) ? { chat_template_kwargs: { enable_thinking: false } } : {}),
  };

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`vLLM ${res.status}: ${data?.error?.message || data?.detail || 'request failed'}`);
  }
  const rawContent = stripThinking(data?.choices?.[0]?.message?.content || '');

  if (q.kind === 'text') {
    const cleaned = rawContent
      .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const answer = cleaned || 'Đồng ý ạ';
    return { kind: 'text', prompt: q.prompt, answer };
  }

  if (q.kind === 'radio') {
    const idx = parseOptionIndex(rawContent, (q.options || []).length);
    return { kind: 'radio', prompt: q.prompt, index: idx, label: q.options?.[idx]?.text || String(idx) };
  }

  const indices = parseOptionIndices(rawContent, (q.options || []).length);
  return {
    kind: 'checkbox',
    prompt: q.prompt,
    indices,
    label: indices.map((i) => q.options?.[i]?.text || String(i)).join(', '),
  };
}

// Runs in the page. Reads the group's membership state and the bounding box of Join / Answer buttons.
const GROUP_STATE_SCRIPT = `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const JOIN = ['join group', 'tham gia nhóm'];
  const PENDING = ['cancel request', 'huỷ yêu cầu', 'hủy yêu cầu', 'requested', 'đã yêu cầu'];
  const JOINED = ['joined', 'đã tham gia'];
  const ANSWER = ['answer questions', 'trả lời câu hỏi'];
  const dlg = document.querySelector('[role="dialog"]');
  const inDialog = (el) => !!dlg && dlg.contains(el);
  const els = Array.from(document.querySelectorAll('[role="button"], button')).filter((el) => !inDialog(el));
  // Facebook renders a second (sticky-header) copy of the button that can sit above the viewport, so prefer a
  // button that is fully visible and only fall back to any matching one.
  const find = (words) => {
    const all = els.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 14 && words.includes(norm(el.innerText || el.textContent));
    });
    const shown = all.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    });
    return shown[0] || all[0];
  };
  const rectOf = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height, vw: window.innerWidth, vh: window.innerHeight };
  };
  let dialogNeedsInput = false;
  let dialogText = '';
  if (dlg) {
    dialogText = norm(dlg.innerText).slice(0, 300);
    dialogNeedsInput =
      !!dlg.querySelector('textarea, input[type="radio"], input[type="checkbox"], input[type="text"], [role="radio"], [role="checkbox"]') ||
      /(answer|câu hỏi|trả lời|rules|quy tắc|agree|đồng ý|nội quy)/.test(dialogText);
  }
  const joinBtn = find(JOIN);
  const pendingBtn = find(PENDING);
  const joinedBtn = find(JOINED);
  const answerBtn = find(ANSWER);
  const state = joinBtn ? 'not_joined' : pendingBtn ? 'pending' : joinedBtn ? 'joined' : 'unknown';
  return {
    href: location.href,
    title: document.title || '',
    state,
    rect: rectOf(joinBtn),
    answerRect: rectOf(answerBtn),
    hasDialog: !!dlg,
    dialogNeedsInput,
    dialogText,
    text: (document.body && document.body.innerText || '').slice(0, 2500),
  };
})()`;

// Inspects the open membership dialog, tags questions/options/submit with temporary attributes, and returns structured questions.
const EXTRACT_QUESTIONS_SCRIPT = `(() => {
  const dlg = document.querySelector('[role="dialog"]');
  if (!dlg) return { questions: [], hasSubmit: false, submitDisabled: false };

  for (const attr of ['data-cahy-q', 'data-cahy-opt', 'data-cahy-submit']) {
    dlg.querySelectorAll('[' + attr + ']').forEach((el) => el.removeAttribute(attr));
  }

  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 10 && r.height > 10;
  };
  const isChecked = (el) =>
    Boolean(el.checked) || el.getAttribute('aria-checked') === 'true';

  const SUBMIT_WORDS = ['submit', 'gửi', 'gửi câu trả lời', 'join group', 'tham gia nhóm', 'xác nhận'];
  const SKIP_LINES = /^(write an answer\\.{0,3}|viết câu trả lời\\.{0,3}|nhập câu trả lời\\.{0,3}|answer questions|trả lời câu hỏi|submit|gửi|cancel|hủy|huỷ|optional|tùy chọn)$/i;
  const RULES_RE = /(đồng ý|quy tắc|nội quy|agree|rules|cam kết)/i;
  const INPUT_SEL = 'textarea, input[type="text"], [role="radio"], input[type="radio"], [role="checkbox"], input[type="checkbox"]';

  const extractPrompt = (el, excludedTexts = []) => {
    const excluded = new Set(excludedTexts.map((t) => norm(t).toLowerCase()).filter(Boolean));
    let cur = el.parentElement;
    let best = '';
    while (cur && cur !== dlg) {
      const inputsInside = cur.querySelectorAll(INPUT_SEL).length;
      if (inputsInside > 1 && el.getAttribute('role') !== 'radiogroup' && !el.closest('[role="radiogroup"]')) {
        // Allow climbing past options of the same radiogroup/checkbox group if no outer label yet
        if (best) break;
      }
      const lines = (cur.innerText || '')
        .split(/\\r?\\n+/)
        .map(norm)
        .filter((l) => l && !SKIP_LINES.test(l) && !excluded.has(l.toLowerCase()));
      if (lines.length) {
        best = lines.slice(0, 4).join(' ');
        if (inputsInside <= 1 || el.getAttribute('role') === 'radiogroup') break;
      }
      cur = cur.parentElement;
    }
    return best;
  };

  const questions = [];
  const handledNodes = new Set();
  let qIdx = 0;
  let optIdx = 0;

  // 1. Text / textarea inputs
  for (const el of dlg.querySelectorAll('textarea, input[type="text"]')) {
    if (!isVisible(el)) continue;
    handledNodes.add(el);
    const qAttr = 'q-' + (qIdx++);
    el.setAttribute('data-cahy-q', qAttr);
    const placeholder = norm(el.getAttribute('placeholder') || '');
    const prompt = extractPrompt(el, [placeholder, el.value || '']) || placeholder || 'Câu hỏi thành viên';
    questions.push({
      kind: 'text',
      qAttr,
      prompt,
      value: norm(el.value || ''),
      top: el.getBoundingClientRect().top,
    });
  }

  // 2. Radio groups
  for (const group of dlg.querySelectorAll('[role="radiogroup"]')) {
    const radios = Array.from(group.querySelectorAll('[role="radio"], input[type="radio"]')).filter(isVisible);
    if (!radios.length) continue;
    radios.forEach((r) => handledNodes.add(r));
    const qAttr = 'q-' + (qIdx++);
    group.setAttribute('data-cahy-q', qAttr);
    const options = radios.map((r) => {
      const optAttr = 'opt-' + (optIdx++);
      r.setAttribute('data-cahy-opt', optAttr);
      const text = norm(r.innerText || r.textContent || r.getAttribute('aria-label') || r.parentElement?.innerText || '');
      return { optAttr, text: text || optAttr, checked: isChecked(r) };
    });
    const prompt = extractPrompt(group, options.map((o) => o.text)) || norm(group.getAttribute('aria-label') || '') || 'Chọn một phương án';
    questions.push({
      kind: 'radio',
      qAttr,
      prompt,
      options,
      top: group.getBoundingClientRect().top,
    });
  }

  // Standalone radios not inside a radiogroup
  const looseRadios = Array.from(dlg.querySelectorAll('[role="radio"], input[type="radio"]')).filter((r) => !handledNodes.has(r) && isVisible(r));
  if (looseRadios.length) {
    looseRadios.forEach((r) => handledNodes.add(r));
    const qAttr = 'q-' + (qIdx++);
    looseRadios[0].setAttribute('data-cahy-q', qAttr);
    const options = looseRadios.map((r) => {
      const optAttr = 'opt-' + (optIdx++);
      r.setAttribute('data-cahy-opt', optAttr);
      const text = norm(r.innerText || r.textContent || r.getAttribute('aria-label') || r.parentElement?.innerText || '');
      return { optAttr, text: text || optAttr, checked: isChecked(r) };
    });
    const prompt = extractPrompt(looseRadios[0], options.map((o) => o.text)) || 'Chọn một phương án';
    questions.push({
      kind: 'radio',
      qAttr,
      prompt,
      options,
      top: looseRadios[0].getBoundingClientRect().top,
    });
  }

  // 3. Checkboxes (separate rules-agreement from multi-select questions)
  const checkboxes = Array.from(dlg.querySelectorAll('[role="checkbox"], input[type="checkbox"]')).filter((c) => !handledNodes.has(c) && isVisible(c));
  const nonRulesCheckboxes = [];
  for (const cb of checkboxes) {
    handledNodes.add(cb);
    const labelText = norm(cb.innerText || cb.textContent || cb.getAttribute('aria-label') || cb.parentElement?.innerText || '');
    const containerText = extractPrompt(cb, []) || labelText;
    const isRules = RULES_RE.test(labelText) || (RULES_RE.test(containerText) && checkboxes.length === 1);
    if (isRules) {
      const qAttr = 'q-' + (qIdx++);
      const optAttr = 'opt-' + (optIdx++);
      cb.setAttribute('data-cahy-q', qAttr);
      cb.setAttribute('data-cahy-opt', optAttr);
      questions.push({
        kind: 'rules',
        qAttr,
        optAttr,
        prompt: labelText || containerText || 'Đồng ý quy tắc nhóm',
        checked: isChecked(cb),
        top: cb.getBoundingClientRect().top,
      });
    } else {
      nonRulesCheckboxes.push({ cb, labelText, containerText });
    }
  }

  if (nonRulesCheckboxes.length) {
    const qAttr = 'q-' + (qIdx++);
    nonRulesCheckboxes[0].cb.setAttribute('data-cahy-q', qAttr);
    const options = nonRulesCheckboxes.map(({ cb, labelText }) => {
      const optAttr = 'opt-' + (optIdx++);
      cb.setAttribute('data-cahy-opt', optAttr);
      return { optAttr, text: labelText || optAttr, checked: isChecked(cb) };
    });
    const prompt = extractPrompt(nonRulesCheckboxes[0].cb, options.map((o) => o.text)) || 'Chọn các phương án phù hợp';
    questions.push({
      kind: 'checkbox',
      qAttr,
      prompt,
      options,
      top: nonRulesCheckboxes[0].cb.getBoundingClientRect().top,
    });
  }

  questions.sort((a, b) => a.top - b.top);

  // 4. Submit button inside dialog
  const btns = Array.from(dlg.querySelectorAll('[role="button"], button')).filter(isVisible);
  const submitBtn = btns.find((el) => SUBMIT_WORDS.includes(norm(el.innerText || el.textContent).toLowerCase()));
  if (submitBtn) submitBtn.setAttribute('data-cahy-submit', '1');
  const submitDisabled = submitBtn ? submitBtn.getAttribute('aria-disabled') === 'true' || !!submitBtn.disabled : false;

  return {
    questions,
    hasSubmit: !!submitBtn,
    submitDisabled,
  };
})()`;

async function scrollAndRect(call, attr, val) {
  const res = await call('POST', '/page/evaluate', {
    script: `(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const root = dlg || document;
      const el = root.querySelector('[${attr}="${val}"]');
      if (!el) return null;
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height, vw: window.innerWidth, vh: window.innerHeight };
    })()`,
  });
  return res?.result || null;
}

async function clickRect(call, rect) {
  const x = Math.round(rect.x + rect.w * (0.3 + Math.random() * 0.4));
  const y = Math.round(rect.y + rect.h * (0.3 + Math.random() * 0.4));
  await call('POST', '/page/click-at', { x, y });
}

async function answerAndSubmitDialog({ call, groupName, llm }) {
  const extracted = (await call('POST', '/page/evaluate', { script: EXTRACT_QUESTIONS_SCRIPT }))?.result || {};
  const questions = Array.isArray(extracted.questions) ? extracted.questions : [];
  if (!questions.length && !extracted.hasSubmit) {
    return { submitted: false, reason: 'no_questions_detected', answered: [] };
  }

  const answered = [];
  for (const q of questions) {
    if (q.kind === 'rules') {
      if (!q.checked) {
        const rect = await scrollAndRect(call, 'data-cahy-opt', q.optAttr);
        if (rect) {
          await pause(600, 1200);
          await clickRect(call, rect);
        }
      }
      answered.push({ kind: 'rules', prompt: q.prompt, answer: 'Đồng ý' });
      await pause(900, 2000);
      continue;
    }

    const decision = await askVllmForQuestion(q, { groupName, llm });

    if (q.kind === 'text') {
      if (!q.value) {
        const rect = await scrollAndRect(call, 'data-cahy-q', q.qAttr);
        if (rect) {
          await pause(700, 1400);
          await clickRect(call, rect);
          await pause(400, 900);
          await call('POST', '/page/keyboard', { text: decision.answer });
        }
      }
      answered.push({ kind: 'text', prompt: q.prompt, answer: decision.answer });
    } else if (q.kind === 'radio') {
      const opt = q.options?.[decision.index];
      if (opt && !opt.checked) {
        const rect = await scrollAndRect(call, 'data-cahy-opt', opt.optAttr);
        if (rect) {
          await pause(600, 1300);
          await clickRect(call, rect);
        }
      }
      answered.push({ kind: 'radio', prompt: q.prompt, answer: decision.label });
    } else if (q.kind === 'checkbox') {
      for (const idx of decision.indices || []) {
        const opt = q.options?.[idx];
        if (opt && !opt.checked) {
          const rect = await scrollAndRect(call, 'data-cahy-opt', opt.optAttr);
          if (rect) {
            await pause(500, 1100);
            await clickRect(call, rect);
          }
        }
      }
      answered.push({ kind: 'checkbox', prompt: q.prompt, answer: decision.label });
    }

    await pause(900, 2200);
  }

  if (!extracted.hasSubmit) {
    return { submitted: false, reason: 'submit_button_not_found', answered };
  }

  await pause(1200, 2500);
  const submitState = (
    await call('POST', '/page/evaluate', {
      script: `(() => {
        const dlg = document.querySelector('[role="dialog"]');
        const btn = dlg && dlg.querySelector('[data-cahy-submit="1"]');
        if (!btn) return null;
        btn.scrollIntoView({ block: 'center', behavior: 'smooth' });
        const r = btn.getBoundingClientRect();
        return {
          disabled: btn.getAttribute('aria-disabled') === 'true' || !!btn.disabled,
          rect: { x: r.left, y: r.top, w: r.width, h: r.height, vw: window.innerWidth, vh: window.innerHeight },
        };
      })()`,
    })
  )?.result;

  if (!submitState || submitState.disabled || !submitState.rect) {
    return { submitted: false, reason: submitState?.disabled ? 'submit_button_disabled' : 'submit_button_not_found', answered };
  }

  await pause(1500, 3000);
  await clickRect(call, submitState.rect);
  await pause(3500, 6500);

  return { submitted: true, answered };
}

async function runJoinInBrowser({
  api,
  token,
  profileId,
  groupUrl,
  dryRun = false,
  answerQuestions = false,
  llm = null,
  keepAliveMs = 0,
}) {
  const warm = sessions.get(profileId);
  if (warm) clearTimeout(warm.timer);

  let ok = false;
  let launched = false;
  const base = `${api}/browser/${encodeURIComponent(profileId)}`;
  const call = async (method, p, data, qs) => {
    const res = await fetch(base + p + (qs ? '?' + new URLSearchParams(qs) : ''), {
      method,
      headers: authHeaders(token),
      body: data && JSON.stringify(data),
      signal: AbortSignal.timeout(120000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(`${method} ${p}: ${res.status} ${json.detail ?? json.message ?? ''}`.trim()), {
        status: res.status,
      });
    }
    return json;
  };
  const navigate = async (target) => {
    for (let tries = 60; ; tries--) {
      try {
        await call('POST', '/page/navigate', { url: target, wait_until: 'domcontentloaded' });
        return;
      } catch (e) {
        if (e.status !== 503 || tries <= 1) throw e;
        await sleep(1000);
      }
    }
  };
  const assertAuthenticated = async () =>
    checkAuthProbe(profileId, (await call('POST', '/page/evaluate', { script: AUTH_PROBE_SCRIPT }).catch(() => ({}))).result);
  const readState = async () => (await call('POST', '/page/evaluate', { script: GROUP_STATE_SCRIPT })).result || {};
  const scrollBy = (dy) =>
    call('POST', '/page/evaluate', {
      script: `(() => { window.scrollBy({ top: ${Math.round(dy)}, left: 0, behavior: 'smooth' }); return window.scrollY; })()`,
    }).catch(() => ({}));

  try {
    if (!warm) await launchBrowser(call, profileId);
    launched = true;

    // Home feed first, like a person opening Facebook, with a short scroll.
    await navigate('https://www.facebook.com/');
    await pause(3500, 6500);
    await assertAuthenticated();
    await scrollBy(randInt(350, 800));
    await pause(2500, 5000);

    await navigate(groupUrl);
    await pause(3500, 6500);
    await assertAuthenticated();

    let st = await readState();
    // Read the group's About card for a while before deciding anything.
    await scrollBy(randInt(150, 380));
    await pause(4000, 9000);
    st = await readState();
    if (st.state === 'unknown') {
      // The header can be unmounted after scrolling: go back to the top and read it again.
      await call('POST', '/page/evaluate', { script: "(() => { window.scrollTo({ top: 0, behavior: 'smooth' }); return 0; })()" }).catch(() => ({}));
      await pause(1500, 2800);
      st = await readState();
    }

    const base_out = {
      group_url: groupUrl,
      final_url: st.href || groupUrl,
      group_name: String(st.title || '').split('|')[0].trim() || null,
      group_access: detectGroupAccess(st.text, st.title)?.access || null,
    };
    if (st.state === 'joined') {
      ok = true;
      return { ...base_out, status: 'already_member', clicked: false };
    }

    let after = null;
    if (st.state === 'pending') {
      if (answerQuestions && st.answerRect) {
        if (dryRun) {
          ok = true;
          return { ...base_out, status: 'dry_run_ready', clicked: false };
        }
        await pause(1200, 2500);
        await clickRect(call, st.answerRect);
        recordJoin(profileId);
        await pause(2500, 5000);
        after = await readState();
      } else {
        ok = true;
        return { ...base_out, status: 'pending', clicked: false };
      }
    } else if (st.state !== 'not_joined' || !st.rect) {
      ok = true;
      return { ...base_out, status: 'no_join_button', clicked: false };
    } else if (dryRun) {
      ok = true;
      return { ...base_out, status: 'dry_run_ready', clicked: false };
    } else {
      // Bring the button into the middle of the viewport if needed, then re-read its position.
      let rect = st.rect;
      if (rect.y < 90 || rect.y + rect.h > rect.vh - 70) {
        await scrollBy(rect.y - rect.vh / 3);
        await pause(1200, 2200);
        st = await readState();
        rect = st.rect;
        if (st.state !== 'not_joined' || !rect) {
          ok = true;
          return { ...base_out, status: 'no_join_button', clicked: false };
        }
      }
      // A person hovers/aims for a moment and never hits the exact centre.
      await pause(1200, 3000);
      await clickRect(call, rect);
      recordJoin(profileId);
      await pause(3500, 6500);
      after = await readState();
    }

    if (after.hasDialog && after.dialogNeedsInput) {
      const canAnswer = answerQuestions && llm?.baseUrl && llm?.model;
      if (canAnswer) {
        let answered = [];
        try {
          const outcome = await answerAndSubmitDialog({ call, groupName: base_out.group_name, llm });
          answered = outcome.answered || [];
          const finalState = await readState();
          if (outcome.submitted && !finalState.hasDialog) {
            ok = true;
            if (finalState.state === 'joined') {
              return {
                ...base_out,
                group_access: 'private_member',
                status: 'joined',
                clicked: true,
                answered_questions: answered,
              };
            }
            return {
              ...base_out,
              group_access: 'private_pending',
              status: 'requested',
              clicked: true,
              answered_questions: answered,
            };
          }
          await call('POST', '/page/press', { key: 'Escape' }).catch(() => {});
          await pause(800, 1600);
          ok = true;
          return {
            ...base_out,
            group_access: 'private_pending',
            status: 'questions_required',
            clicked: true,
            answered_questions: answered,
            detail: outcome.reason || String(finalState.dialogText || after.dialogText || '').slice(0, 160),
          };
        } catch (llmErr) {
          await call('POST', '/page/press', { key: 'Escape' }).catch(() => {});
          await pause(800, 1600);
          ok = true;
          return {
            ...base_out,
            group_access: 'private_pending',
            status: 'questions_required',
            clicked: true,
            answered_questions: answered,
            detail: String(llmErr.message || llmErr).slice(0, 160),
          };
        }
      }

      // Never answer questions automatically unless answer_questions is enabled and LLM is configured.
      await call('POST', '/page/press', { key: 'Escape' }).catch(() => {});
      await pause(800, 1600);
      ok = true;
      return { ...base_out, group_access: 'private_pending', status: 'questions_required', clicked: true, detail: String(after.dialogText || '').slice(0, 160) };
    }

    ok = true;
    if (after.state === 'pending') return { ...base_out, group_access: 'private_pending', status: 'requested', clicked: true };
    if (after.state === 'joined') return { ...base_out, group_access: 'private_member', status: 'joined', clicked: true };
    return { ...base_out, status: 'clicked_unverified', clicked: true };
  } finally {
    if (launched) {
      if (ok && keepAliveMs > 0) keepSessionWarm(profileId, api, token, keepAliveMs);
      else {
        sessions.delete(profileId);
        await call('POST', '/stop').catch(() => {});
      }
    }
  }
}

async function runFbJoinGroup(body = {}, { api, token, defaultProfile = '', autoProfile = true, maxConcurrent = 1, llm = null }) {
  const groupUrl = normalizeGroupUrl(body?.url);
  const dryRun = body?.dry_run === true || String(body?.dry_run || '').toLowerCase() === 'true';
  const answerQuestions = body?.answer_questions === true || String(body?.answer_questions || '').toLowerCase() === 'true';
  let profileId = String(body?.profile_id || defaultProfile || '').trim();
  if (!profileId && autoProfile) {
    profileId = await resolveProfileId({ api, token, type: 'fb', profileId: '', defaultProfile, autoCreateNews: false });
  }
  if (!profileId) throw Object.assign(new Error('profile_id is required'), { status: 400 });
  if (profileId === 'fb-public-anon') throw Object.assign(new Error('joining needs a logged-in profile'), { status: 400 });

  const startedAt = Date.now();
  const tracker = recordJobStart({ kind: 'fb_join', type: 'fb_join_group', profile_id: profileId, url: groupUrl });
  try {
    const out = await enqueue(profileId, async () => {
      assertNotBlocked(profileId);
      if (!dryRun) checkJoinBudget(profileId);
      const held = await acquire(maxConcurrent);
      try {
        return await runJoinInBrowser({ api, token, profileId, groupUrl, dryRun, answerQuestions, llm });
      } finally {
        if (held) release();
        markJobFinished(profileId);
      }
    });
    recordJobEnd(tracker, 'success', { status: out.status, answered: out.answered_questions?.length || 0 });
    return { ok: true, profile_id: profileId, dry_run: dryRun, duration_ms: Date.now() - startedAt, ...out };
  } catch (err) {
    recordJobEnd(tracker, 'error', { error: err.message });
    throw err;
  }
}

module.exports = {
  runFbJoinGroup,
  normalizeGroupUrl,
  checkJoinBudget,
  recordJoin,
  resetJoinBudget,
  setJoinDelayScale,
  askVllmForQuestion,
  parseOptionIndex,
  parseOptionIndices,
  stripThinking,
  MAX_JOINS_PER_DAY,
  MIN_GAP_MS,
};
