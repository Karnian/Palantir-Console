'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createPreactEnv, flushEffects, transformComponentSource } = require('./helpers/jsdom-preact');

const base = '/api/session-hub/work/threads/thread';
const row = { id: 'work', session: 'session', provider: 'claude', node: 'local', machine: 'Mac',
  project: 'Project', project_id: 'project', incarnation_id: 'inc', directory: '/project',
  instruction: '지시', stage: 'proposed' };
const conversation = { events: [], prompts: [], can_send: true };
const tick = () => flushEffects(55);
const failure = (code) => Object.assign(new Error(code), { data: { error: code }, status: 409 });

function setup(t, apiFetch) {
  const env = createPreactEnv();
  t.after(env.cleanup);
  env.context.apiFetch = apiFetch;
  env.context.TextEncoder = TextEncoder;
  env.context.useEscape = () => {};
  env.loadComponent('Modal');
  env.loadComponent('owned/format');
  env.loadComponent('owned/OwnedQuestion');
  const source = fs.readFileSync(path.join(__dirname, '../public/app/components/ManagerWork.js'), 'utf8');
  vm.runInContext('(function () {\n' + transformComponentSource(source) +
    '\nObject.assign(this, {ManagerWorkCards, ManagerInventory, ManagerWorkDetail});\n}).call(this)', env.context);
  const root = env.document.getElementById('root');
  const mount = (name, props) => env.render(env.h(env.context[name], props), root);
  const button = (label) => [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
  const input = (value) => {
    const textarea = root.querySelector('textarea');
    textarea.value = value;
    textarea.dispatchEvent(new env.window.Event('input', { bubbles: true }));
  };
  const submit = async () => {
    root.querySelector('form').dispatchEvent(new env.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
  };
  const detail = (props = {}) => mount('ManagerWorkDetail', { selection: { thread: 'thread', work: row, ...props } });
  const cards = () => mount('ManagerWorkCards', { thread: 'thread', onOpen() {} });
  return { ...env, root, button, input, submit, detail, cards, mount };
}

test('F1 sending retains the instruction and request key even while the session is busy, then delivered clears', async (t) => {
  const requests = [];
  const e = setup(t, async (url, opts) => {
    if (!opts) return { ...conversation, can_send: requests.length === 0 };
    requests.push(JSON.parse(opts.body));
    return { work: { stage: requests.length === 1 ? 'sending' : 'delivered' } };
  });
  e.detail();
  await tick();
  e.input('그대로 유지할 지시');
  await tick();
  await e.submit();
  assert.equal(e.root.querySelector('textarea').value, '그대로 유지할 지시');
  assert.match(e.root.textContent, /전달 확인 중 — 다시 보내도 같은 요청으로 처리합니다/);
  assert.equal(e.button('같은 요청 다시 확인').disabled, false);
  await e.submit();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].request_id, requests[0].request_id);
  assert.equal(requests[1].instruction, requests[0].instruction);
  assert.ok(!e.root.querySelector('textarea')?.value);
});

test('F1 failed retains the instruction and the next human send gets a new key, then finished clears', async (t) => {
  const requests = [];
  const e = setup(t, async (url, opts) => {
    if (!opts) return conversation;
    requests.push(JSON.parse(opts.body));
    return { work: requests.length === 1 ? { stage: 'failed', outcome: 'session_busy' } : { stage: 'finished' } };
  });
  e.detail();
  await tick();
  e.input('다시 시도할 지시');
  await tick();
  await e.submit();
  assert.equal(e.root.querySelector('textarea').value, '다시 시도할 지시');
  assert.match(e.root.textContent, /이 세션의 앞선 작업이 진행 중입니다/);
  await e.submit();
  assert.notEqual(requests[1].request_id, requests[0].request_id);
  assert.equal(e.root.querySelector('textarea').value, '');
});

test('F1 a lost HTTP reply keeps the same request key, and a confirmed failure retains a visible draft while busy', async (t) => {
  const requests = [];
  const e = setup(t, async (url, opts) => {
    if (!opts) return { ...conversation, can_send: requests.length < 2 };
    requests.push(JSON.parse(opts.body));
    if (requests.length === 1) throw new TypeError('Failed to fetch');
    return { work: { stage: 'failed', outcome: 'session_busy' } };
  });
  e.detail();
  await tick();
  e.input('초안');
  await tick();
  await e.submit();
  assert.equal(e.root.querySelector('textarea').readOnly, true);
  assert.ok(e.button('같은 요청 다시 확인'));
  await e.submit();
  assert.equal(requests[0].request_id, requests[1].request_id);
  assert.equal(e.root.querySelector('textarea').value, '초안');
  assert.equal(e.button('세션에 전달').disabled, true);
});

test('review 2 unreadable HTTP 200 response keeps the original follow-up key and locks the draft', async (t) => {
  const requests = [];
  const e = setup(t, async (url, opts) => {
    if (!opts) return conversation;
    requests.push(JSON.parse(opts.body));
    if (requests.length === 1) throw Object.assign(new Error('Request failed: 200'), { status: 200 });
    return { work: { stage: 'delivered' } };
  });
  e.detail();
  await tick();
  e.input('성공 응답의 본문이 끊긴 지시');
  await tick();
  await e.submit();
  assert.equal(e.root.querySelector('textarea').readOnly, true);
  assert.ok(e.button('같은 요청 다시 확인'));
  await e.submit();
  assert.deepEqual(requests, [requests[0], requests[0]]);
  assert.equal(e.root.querySelector('textarea').value, '');
});

for (const stage of ['finished', 'failed']) {
  test('review 2 reopening restores the scoped pending draft and clears storage on ' + stage, async (t) => {
    const requests = [];
    const e = setup(t, async (url, opts) => {
      if (!opts) return conversation;
      requests.push(JSON.parse(opts.body));
      return { work: { stage: requests.length === 1 ? 'sending' : stage, outcome: 'session_busy' } };
    });
    e.detail();
    await tick();
    e.input('닫았다 다시 열 지시');
    await tick();
    await e.submit();
    e.render(null, e.root);
    e.detail({ projectId: 'project', binding: 'binding', incarnation: 'other' });
    await tick();
    assert.equal(e.root.querySelector('textarea').value, '');
    e.render(null, e.root);
    e.detail({ projectId: 'project', binding: 'binding', incarnation: 'inc' });
    await tick();
    assert.equal(e.root.querySelector('textarea').value, requests[0].instruction);
    assert.equal(e.root.querySelector('textarea').readOnly, true);
    await e.submit();
    assert.deepEqual(requests, [requests[0], requests[0]]);
    if (stage === 'failed') assert.equal(e.root.querySelector('textarea').value, requests[0].instruction);
    e.render(null, e.root);
    e.detail();
    await tick();
    assert.equal(e.root.querySelector('textarea').value, '');
    assert.equal(e.button('같은 요청 다시 확인'), undefined);
  });
}

test('round 4.5 a failure received with the detail closed restores an editable draft and a fresh key', async (t) => {
  const requests = [];
  let rejectDelivery;
  const failed = new Promise((resolve) => { rejectDelivery = resolve; });
  const e = setup(t, async (url, opts) => {
    if (!opts) return conversation;
    requests.push(JSON.parse(opts.body));
    return requests.length === 1 ? failed : { work: { stage: 'delivered' } };
  });
  e.detail();
  await tick();
  e.input('패널을 닫은 동안 실패할 지시');
  await tick();
  await e.submit();
  e.render(null, e.root);
  rejectDelivery({ work: { stage: 'failed', outcome: 'session_busy' } });
  await tick();
  e.detail();
  await tick();
  const draft = e.root.querySelector('textarea');
  assert.equal(draft.value, requests[0].instruction);
  assert.equal(draft.readOnly, false);
  assert.match(e.root.textContent, /이 세션의 앞선 작업이 진행 중입니다/);
  e.input('수정한 지시');
  await tick();
  await e.submit();
  assert.equal(requests[1].instruction, '수정한 지시');
  assert.notEqual(requests[1].request_id, requests[0].request_id);
  assert.equal(e.window.sessionStorage.length, 0);
});

for (const outcome of ['409', 'delivered', 'failed']) {
  test(`a late follow-up ${outcome} cannot settle a newer attempt with the same request ID`, async t => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const posts = [];
    const e = setup(t, async (url, opts) => {
      if (!opts) return conversation;
      posts.push(JSON.parse(opts.body));
      if (posts.length === 1) return first.promise;
      if (posts.length === 2) return second.promise;
      return { work: { stage: 'delivered' } };
    });
    e.detail();
    await tick();
    e.input('확인 중인 후속 작업');
    await tick();
    await e.submit();
    const storage = e.window.sessionStorage;
    const key = storage.key(0);
    const original = JSON.parse(storage.getItem(key));
    e.render(null, e.root);
    e.detail();
    await tick();
    await e.submit();
    const current = JSON.parse(storage.getItem(key));
    assert.deepEqual(posts, [posts[0], posts[0]]);
    if (outcome === '409') first.reject(failure('request_conflict'));
    else first.resolve({ work: { stage: outcome, outcome: 'session_busy' } });
    await tick();
    assert.deepEqual(JSON.parse(storage.getItem(key)), current);
    assert.equal(e.context.hasPendingSubmissions(), true);
    assert.ok(current.attempt_token);
    assert.notEqual(current.attempt_token, original.attempt_token);
    assert.equal(Object.hasOwn(posts[0], 'attempt_token'), false);
    second.resolve({ work: { stage: 'sending' } });
    await tick();
    e.render(null, e.root);
    e.detail();
    await tick();
    assert.ok(e.button('같은 요청 다시 확인'));
    await e.submit();
    assert.deepEqual(posts, [posts[0], posts[0], posts[0]]);
    assert.equal(storage.getItem(key), null);
  });
}

test('F2 Claude settings preview lists the settings and warnings and requires checkbox consent', async (t) => {
  const settings = { ok: true, hooks: [{ event: 'PermissionRequest', paths: ['/hook-settings'] }],
    mcp_servers: [{ name: 'files-mcp', paths: ['/mcp-settings'] }], source_paths: ['/settings-source'],
    warnings: ['permission_request_hook'] };
  const starts = [];
  const e = setup(t, async (url, opts) => {
    if (!opts) return { work: [{ ...row, session: null }] };
    if (url.endsWith('/preview')) return {
      confirmation: 'preview-token', settings, work: { ...row, session: null, instruction: '다시 불러온 지시' },
    };
    starts.push(JSON.parse(opts.body));
    return { work: { ...row, stage: 'ready' } };
  });
  e.cards();
  await tick();
  e.button('새 세션 설정 확인').click();
  await tick();
  for (const text of ['/hook-settings', 'files-mcp', '/mcp-settings', '/settings-source', '프로젝트 설정', '~/.claude', '먼저 허용·거부']) {
    assert.ok(e.root.textContent.includes(text), text);
  }
  assert.match(e.root.textContent, /새 세션/);
  assert.match(e.root.textContent, /다시 불러온 지시/);
  const start = e.button('설정 확인 후 승인하고 전송');
  assert.equal(start.disabled, true);
  start.click();
  assert.equal(starts.length, 0);
  e.root.querySelector('input[type=checkbox]').click();
  await tick();
  assert.equal(start.disabled, false);
  start.click();
  await tick();
  assert.deepEqual(starts, [{ approval: 'preview-token' }]);
  assert.equal(e.button('설정 확인 후 승인하고 전송'), undefined);
});

test('F2 unsuccessful preview shows the reason and stale Codex consent is discarded after settings change', async (t) => {
  let previews = 0;
  const e = setup(t, async (url, opts) => {
    if (!opts) return { work: [{ ...row, provider: 'codex', session: null }] };
    if (!url.endsWith('/preview')) throw failure('settings_confirmation_required');
    return ++previews === 1
      ? { confirmation: null, settings: { ok: false, reason: 'settings_auth_override' } }
      : { confirmation: 'codex-token', settings: { ok: true, provider: 'codex', version: '1.2.3',
          cwd: '/codex/project', approval_policy: 'never', sandbox: 'workspace-write' } };
  });
  e.cards();
  await tick();
  e.button('새 세션 설정 확인').click();
  await tick();
  assert.match(e.root.textContent, /구독 인증을 덮어쓰는 환경 변수/);
  assert.ok(e.button('설정 확인 후 승인하고 전송')?.disabled !== false);
  e.button('새 세션 설정 확인').click();
  await tick();
  assert.match(e.root.textContent, /never.*명령을 묻지 않고 실행/);
  assert.match(e.root.textContent, /workspace-write.*프로젝트 폴더와 임시 폴더에만 쓰기/);
  assert.match(e.root.textContent, /1\.2\.3/);
  assert.match(e.root.textContent, /\/codex\/project/);
  e.root.querySelector('input[type=checkbox]').click();
  await tick();
  e.button('설정 확인 후 승인하고 전송').click();
  await tick();
  assert.equal(e.button('설정 확인 후 승인하고 전송'), undefined);
  assert.match(e.root.textContent, /프로젝트 설정을 다시 확인/);
});

for (const direct of [false, true]) {
  test('F3 ' + (direct ? 'direct Codex conversation' : 'Codex work card') + ' confirms an uncertain turn before resolving it', async (t) => {
    let resolved = false;
    const writes = [];
    const work = { ...row, provider: 'codex', stage: 'finished', outcome: 'outcome_unknown' };
    const e = setup(t, async (url, opts) => {
      if (opts) {
        writes.push([url, JSON.parse(opts.body)]);
        resolved = true;
        return { work: { ...work, outcome: 'outcome_resolved' } };
      }
      if (direct) return { ...conversation, can_send: resolved, resolvable_turn: resolved ? null : 17 };
      return url === base ? { work: [work] } : { work };
    });
    let confirm = false;
    e.window.confirm = (message) => {
      assert.match(message, /일부.*실행/);
      assert.match(message, /원격.*실행 중/);
      assert.match(message, /다시 보내지 않/);
      return confirm;
    };
    if (direct) e.detail({ work, projectId: 'project', binding: 'bound', incarnation: 'inc' });
    else e.cards();
    await tick();
    assert.match(e.root.textContent, /결과 불명/);
    e.button('종료된 것으로 처리').click();
    await tick();
    assert.equal(writes.length, 0);
    confirm = true;
    e.button('종료된 것으로 처리').click();
    await tick();
    assert.deepEqual(writes, direct
      ? [['/api/session-hub/work/projects/project/sessions/session/resolve?binding=bound&incarnation=inc', { seq: 17 }]]
      : [[base + '/work/resolve', {}]]);
    assert.equal(e.button('종료된 것으로 처리'), undefined);
  });
}

for (const direct of [false, true]) {
  test('review 3 remote ' + (direct ? 'conversation' : 'card') + ' requires both resolution checkboxes', async (t) => {
    const writes = [];
    const work = { ...row, node: 'ssh-machine', provider: 'codex', stage: 'finished', outcome: 'outcome_unknown' };
    const e = setup(t, async (url, opts) => {
      if (opts) {
        writes.push(JSON.parse(opts.body));
        return { work: { ...work, outcome: 'outcome_resolved' } };
      }
      if (direct) return { ...conversation, can_send: false, resolvable_turn: writes.length ? null : 17 };
      return { work: [work] };
    });
    e.window.confirm = () => true;
    if (direct) e.detail({ work, projectId: 'project', binding: 'bound', incarnation: 'inc' });
    else e.cards();
    await tick();
    e.button('종료된 것으로 처리').click();
    await tick();
    assert.equal(writes.length, 0);
    const dialog = e.root.querySelector('[role=dialog]');
    assert.match(dialog.textContent, /두 실행이 같은 대화를 동시에/);
    const checks = [...dialog.querySelectorAll('input[type=checkbox]')];
    assert.equal(checks.length, 2);
    assert.match(checks[1].closest('label').textContent, /원격 기기에서 codex 작업이 끝난 것을 확인했습니다/);
    checks[0].click();
    await tick();
    assert.equal(e.button('확인하고 종료 처리').disabled, true);
    checks[1].click();
    await tick();
    e.button('확인하고 종료 처리').click();
    await tick();
    assert.deepEqual(writes, [direct ? { seq: 17, remote_stopped_confirmed: true }
      : { remote_stopped_confirmed: true }]);
  });
}

test('round 4.1 local Codex requires a second checkbox only when the server cannot verify exit', async (t) => {
  const work = { ...row, provider: 'codex', stage: 'finished', outcome: 'outcome_unknown' };
  const writes = [];
  const e = setup(t, async (url, opts) => {
    if (!opts) return { work: [work] };
    writes.push(JSON.parse(opts.body));
    if (writes.length === 1) {
      const err = failure('turn_maybe_running');
      err.data.local_confirmation_required = true;
      throw err;
    }
    return { work: { ...work, outcome: 'outcome_resolved' } };
  });
  e.window.confirm = () => true;
  e.cards();
  await tick();
  e.button('종료된 것으로 처리').click();
  await tick();
  assert.match(e.root.textContent, /이전 Codex 실행이 아직 이 기기에서 돌고 있습니다/);
  const dialog = e.root.querySelector('[role=dialog]');
  assert.ok(dialog);
  const checks = [...dialog.querySelectorAll('input[type=checkbox]')];
  assert.equal(checks.length, 2);
  assert.match(checks[1].closest('label').textContent, /이 기기에서 Codex 작업이 끝난 것을 확인했습니다/);
  checks[0].click();
  await tick();
  assert.equal(e.button('확인하고 종료 처리').disabled, true);
  checks[1].click();
  await tick();
  e.button('확인하고 종료 처리').click();
  await tick();
  assert.deepEqual(writes, [{}, { local_stopped_confirmed: true }]);
});

test('review 4 archived cards allow human resolution while keeping send controls read-only', async (t) => {
  const work = { ...row, provider: 'codex', stage: 'finished', outcome: 'outcome_unknown' };
  const writes = [];
  const e = setup(t, async (url, opts) => {
    if (!opts) return { work: [work] };
    writes.push(url);
    return { work: { ...work, outcome: 'outcome_resolved' } };
  });
  e.window.confirm = () => true;
  e.mount('ManagerWorkCards', { thread: 'thread', readOnly: true, onOpen() {} });
  await tick();
  assert.equal(e.button('이 세션에 전달'), undefined);
  e.button('종료된 것으로 처리').click();
  await tick();
  assert.deepEqual(writes, [base + '/work/resolve']);
});

test('F4 work errors explain the failure and unknown codes use a generic request message', async (t) => {
  const samples = new Map([
    ['invalid_request', /8000바이트/], ['invalid_stage', /작업 상태/],
    ['invalid_answer', /답변.*확인/], ['proposal_limit', /작업안.*한도/],
    ['work_not_found', /작업을 찾을 수 없/], ['work_changed', /작업 상태.*바뀌/],
    ['project_unavailable', /프로젝트를.*사용할 수 없/], ['answer_rejected', /답변.*거부/],
    ['codex_thread_unavailable', /Codex.*이어서 실행할 수 없/], ['turn_running', /아직.*실행 중/],
    ['request_conflict', /다른 지시/], ['unmapped_failure', /요청을 처리하지 못했습니다/],
  ]);
  let code;
  const e = setup(t, async (url, opts) => {
    if (!opts) return conversation;
    throw failure(code);
  });
  e.detail();
  await tick();
  e.input('지시');
  await tick();
  for (const [value, message] of samples) {
    code = value;
    await e.submit();
    assert.match(e.root.querySelector('[role=status]').textContent, message, value);
  }
});

test('F4 counts UTF-8 bytes and blocks over-limit follow-ups, including submit events', async (t) => {
  let writes = 0;
  const e = setup(t, async (url, opts) => {
    if (!opts) return conversation;
    writes++;
    return { work: { stage: 'delivered' } };
  });
  e.detail();
  await tick();
  e.input('한'.repeat(2667));
  await tick();
  assert.match(e.root.textContent, /8001\s*\/\s*8000/);
  assert.equal(e.button('세션에 전달').disabled, true);
  await e.submit();
  assert.equal(writes, 0);
  e.input('한'.repeat(2666) + 'ab');
  await tick();
  assert.equal(e.button('세션에 전달').disabled, false);
  await e.submit();
  assert.equal(writes, 1);
});

test('round 5.2 collapsing a Claude event restores the previously visible result and exact rendering', async (t) => {
  const report = '전문이 있는 Claude 보고서';
  const assistant = JSON.stringify({ message: { type: 'assistant', message: { content: [{ type: 'text', text: report }] } } });
  const result = JSON.stringify({ message: { type: 'result', result: report } });
  const distinct = JSON.stringify({ message: { type: 'result', result: '별도 결과' } });
  let reads = 0;
  const e = setup(t, async (url) => {
    if (url === base + '/work/conversation/events/1') {
      reads++;
      return { text: assistant };
    }
    return { ...conversation, events: [
      { seq: 3, created_at: 3, preview: distinct },
      { seq: 2, created_at: 2, preview: result }, { seq: 1, created_at: 1, truncated: true },
    ] };
  });
  e.detail();
  await tick();
  assert.equal(reads, 0);
  const before = e.root.innerHTML;
  assert.deepEqual([...e.root.querySelectorAll('.owned-message p')].map((node) => node.textContent),
    ['긴 세션 기록 · 일부 생략', report, '별도 결과']);
  e.button('전문 보기').click();
  await tick();
  assert.equal(reads, 1);
  const messages = [...e.root.querySelectorAll('.owned-message p')].map((node) => node.textContent);
  assert.deepEqual(messages, [report, '별도 결과']);
  e.button('전문 닫기').click();
  await tick();
  assert.equal(e.root.innerHTML, before);
  e.button('전문 보기').click();
  await tick();
  assert.equal(reads, 1);
  assert.deepEqual([...e.root.querySelectorAll('.owned-message p')].map((node) => node.textContent), messages);
});

test('F5 shows a non-truncated result that repeats the last Claude assistant report only once', async (t) => {
  const report = '한 번만 표시할 보고서';
  const e = setup(t, async () => ({ ...conversation, events: [
    { seq: 2, created_at: 1, preview: JSON.stringify({ message: { type: 'result', result: report } }) },
    { seq: 1, created_at: 1, preview: JSON.stringify({ message: {
      type: 'assistant', message: { content: [{ type: 'text', text: report }] },
    } }) },
  ] }));
  e.detail();
  await tick();
  assert.equal([...e.root.querySelectorAll('.owned-message p')].filter((node) => node.textContent === report).length, 1);
});

test('review 6 a Claude result matching the previous turn stays visible after a new delivery', async (t) => {
  const report = '완료';
  const assistant = JSON.stringify({ message: { type: 'assistant', message: { content: [{ type: 'text', text: report }] } } });
  const result = JSON.stringify({ message: { type: 'result', result: report } });
  const e = setup(t, async () => ({
    ...conversation,
    prompts: [
      { id: 'first', at: 1, text: '첫 작업', state: 'completed' },
      { id: 'second', at: 3, text: '두 번째 작업', state: 'completed' },
    ],
    events: [
      { seq: 3, created_at: 5, preview: result },
      { seq: 2, created_at: 4, truncated: true },
      { seq: 1, created_at: 2, preview: assistant },
    ],
  }));
  e.detail();
  await tick();
  const messages = [...e.root.querySelectorAll('.owned-message p')].map((node) => node.textContent);
  assert.deepEqual(messages, ['첫 작업', report, '두 번째 작업', '긴 세션 기록 · 일부 생략', report]);
});

for (const state of ['queued', 'completed']) {
  test('round 4.4 queued prompt timestamp does not break prior-turn deduplication (' + state + ')', async (t) => {
    const report = '첫 작업 보고서';
    const event = (seq, created_at, message) => ({ seq, created_at, preview: JSON.stringify({ message }) });
    const e = setup(t, async () => ({
      ...conversation,
      prompts: [
        { id: 'first', at: 1, text: '첫 작업', state: 'completed' },
        { id: 'second', at: 3, text: '대기열의 작업', state, message_uuid: 'second-command' },
      ],
      events: [
        ...(state === 'completed' ? [
          event(3, 5, { type: 'command_lifecycle', state: 'started', command_uuid: 'second-command' }),
        ] : []),
        event(2, 4, { type: 'result', result: report }),
        event(1, 2, { type: 'assistant', message: { content: [{ type: 'text', text: report }] } }),
      ],
    }));
    e.detail();
    await tick();
    const messages = [...e.root.querySelectorAll('.owned-message p')].map((node) => node.textContent);
    assert.deepEqual(messages, ['첫 작업', report, '대기열의 작업']);
  });
}

test('review 7 full Claude events retain mixed tool input and tool result content', async (t) => {
  const longInput = 'a'.repeat(4500) + ' long-input-tail';
  const longResult = 'b'.repeat(4500) + ' long-result-tail';
  const documents = {
    1: { message: { type: 'assistant', message: { content: [
      { type: 'text', text: '도구를 사용합니다' },
      { type: 'tool_use', name: 'tool', input: { payload: longInput } },
    ] } } },
    2: { message: { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tool-id', content: [{ type: 'text', text: longResult }] },
    ] } } },
  };
  let reads = 0;
  const e = setup(t, async (url) => {
    const seq = /events\/(\d+)$/.exec(url)?.[1];
    if (seq) {
      reads++;
      return { text: JSON.stringify(documents[seq]) };
    }
    return { ...conversation, events: [{ seq: 2, created_at: 2, truncated: true }, { seq: 1, created_at: 1, truncated: true }] };
  });
  e.detail();
  await tick();
  e.button('전문 보기').click();
  await tick();
  assert.match(e.root.textContent, /long-input-tail/);
  e.button('전문 보기').click();
  await tick();
  assert.match(e.root.textContent, /long-result-tail/);
  assert.match(e.root.textContent, /도구를 사용합니다/);
  e.button('전문 닫기').click();
  await tick();
  assert.doesNotMatch(e.root.textContent, /long-input-tail/);
  e.button('전문 보기').click();
  await tick();
  assert.match(e.root.textContent, /long-input-tail/);
  assert.equal(reads, 2);
});

test('round 4.7 a text event keeps the same focused toggle through loading, expansion and collapse', async (t) => {
  let complete;
  const eventRead = new Promise((resolve) => { complete = resolve; });
  const report = '긴 응답의 마지막 문장';
  const e = setup(t, async (url) => url.endsWith('/events/1') ? eventRead : {
    ...conversation, events: [{ seq: 1, created_at: 1, truncated: true }],
  });
  e.detail();
  await tick();
  const toggle = e.button('전문 보기');
  toggle.focus();
  toggle.click();
  await tick();
  assert.equal(toggle.disabled, false);
  assert.equal(e.document.activeElement, toggle);
  complete({ text: JSON.stringify({ message: { type: 'assistant', message: { content: [
    { type: 'text', text: report },
  ] } } }) });
  await tick();
  assert.equal(e.button('전문 닫기'), toggle);
  assert.equal(e.document.activeElement, toggle);
  assert.match(e.root.textContent, new RegExp(report));
  toggle.click();
  await tick();
  assert.equal(e.button('전문 보기'), toggle);
  assert.equal(e.document.activeElement, toggle);
  assert.doesNotMatch(e.root.textContent, new RegExp(report));
  toggle.click();
  await tick();
  assert.equal(e.button('전문 닫기'), toggle);
  assert.equal(e.document.activeElement, toggle);
});

function scheduledTimers(e) {
  const scheduled = new Map();
  const set = e.window.setTimeout.bind(e.window), clear = e.window.clearTimeout.bind(e.window);
  let id = -1;
  e.window.setTimeout = (callback, ms, ...args) => {
    if (!(ms >= 5000)) return set(callback, ms, ...args);
    scheduled.set(id, { callback, ms });
    return id--;
  };
  e.window.clearTimeout = (id) => id < 0 ? scheduled.delete(id) : clear(id);
  return scheduled;
}

async function waitFor(condition, description) {
  const maxTicks = 200;
  let result = condition();
  for (let i = 0; !result && i < maxTicks; i++) {
    await tick();
    result = condition();
  }
  assert.ok(result, `Timed out after ${maxTicks} ticks waiting for ${description}`);
  return result;
}

function waitForCardPoll(timers) {
  return waitFor(
    () => [...timers.entries()].find(([, timer]) => timer.ms !== 8000),
    'a work card poll timer (the 8000 ms timer refreshes the list)',
  );
}

test('F6 terminal work cards stop polling after a finished summary and after a failure', async (t) => {
  const reads = [];
  const e = setup(t, async (url) => {
    if (url === base) return { work: ['work', 'other'].map((id) => ({ ...row, id, stage: 'delivered' })) };
    reads.push(url);
    return { work: url.endsWith('/work')
      ? { ...row, stage: 'finished', summary: '보고서' }
      : { ...row, id: 'other', stage: 'failed', outcome: 'session_busy' } };
  });
  const timers = scheduledTimers(e);
  e.cards();
  await waitFor(
    () => reads.length >= 2 && e.root.textContent.includes('보고서'),
    'both card reads and the finished summary',
  );
  assert.equal(reads.length, 2);
  assert.match(e.root.textContent, /보고서/);
  assert.equal([...timers.values()].filter((timer) => timer.ms === 5000).length, 0);

  // The list can already contain a terminal uncertainty when the card mounts.
  e.render(null, e.root);
  let terminalReads = 0;
  const terminal = setup(t, async (url) => {
    if (url === base) return { work: [
      { ...row, provider: 'codex', stage: 'finished', outcome: 'outcome_unknown' },
      { ...row, id: 'other', stage: 'delivered' },
    ] };
    if (url.endsWith('/other')) return { work: { ...row, id: 'other', stage: 'finished', summary: '다른 작업 결과' } };
    terminalReads++;
    return { work: { ...row, stage: 'finished', outcome: 'outcome_unknown' } };
  });
  terminal.cards();
  // The sibling's result shows that the cards' mount effects have run.
  await waitFor(() => terminal.root.textContent.includes('다른 작업 결과'), 'the sibling card poll result');
  assert.equal(terminalReads, 0);
  assert.match(terminal.root.textContent, /결과 불명/);
  assert.doesNotMatch(terminal.root.textContent, /기기에서 상태를 확인하지 못했습니다/);
});

test('review 5 a late Claude receipt replaces the unknown result and stops polling', async (t) => {
  let reads = 0;
  const unknown = { ...row, stage: 'finished', outcome: 'outcome_unknown' };
  const e = setup(t, async (url) => {
    if (url === base) return { work: [unknown] };
    const work = ++reads === 1 ? unknown : { ...unknown, outcome: 'completed', summary: '늦게 도착한 결과' };
    return { work };
  });
  const timers = scheduledTimers(e);
  e.cards();
  const [id, pending] = await waitForCardPoll(timers);
  assert.equal(reads, 1);
  assert.match(e.root.textContent, /결과 불명/);
  assert.equal(pending.ms, 5000);
  timers.delete(id);
  await pending.callback();
  await waitFor(() => e.root.textContent.includes('늦게 도착한 결과'), 'the late Claude receipt to render');
  assert.equal(reads, 2);
  assert.match(e.root.textContent, /늦게 도착한 결과/);
  assert.doesNotMatch(e.root.textContent, /결과 불명/);
  assert.ok([...timers.values()].every(({ ms }) => ms === 8000));
});

test('round 4.6 late-result polling uses server age with a skewed browser clock', async (t) => {
  let now = 1_000_000;
  const work = { ...row, stage: 'finished', outcome: 'outcome_unknown', outcome_unknown_age_ms: 400_000 };
  const e = setup(t, async (url) => url === base ? { work: [{ ...work, outcome_unknown_age_ms: undefined }] } : { work });
  e.window.Date.now = () => 9_000_000_000 + now;
  e.window.performance.now = () => now;
  const timers = scheduledTimers(e);
  e.cards();
  for (const ms of [5000, 10000, 20000, 40000, 60000, 60000]) {
    const [id, pending] = await waitForCardPoll(timers);
    assert.equal(pending.ms, ms);
    timers.delete(id);
    now += ms;
    await pending.callback();
  }
  assert.ok([...timers.values()].every(({ ms }) => ms === 8000));
});

test('F6 repeated card errors back off up to 60 seconds', async (t) => {
  const e = setup(t, async (url) => {
    if (url === base) return { work: [{ ...row, stage: 'delivered' }] };
    throw failure('target_changed');
  });
  const timers = scheduledTimers(e);
  e.cards();
  for (const ms of [5000, 10000, 20000, 40000, 60000, 60000]) {
    const [id, pending] = await waitForCardPoll(timers);
    assert.equal(pending.ms, ms);
    timers.delete(id);
    await pending.callback();
  }
  await waitForCardPoll(timers);
});

test('F6 earlier history pauses live updates and the latest button resumes at the head', async (t) => {
  const reads = [];
  const e = setup(t, async (url) => {
    reads.push(url);
    return { ...conversation, before: url.includes('?') ? null : 21 };
  });
  const timers = scheduledTimers(e);
  e.detail();
  await waitFor(() => timers.size > 0 && e.button('이전 기록'), 'the initial conversation poll and history button');
  assert.equal(timers.size, 1);
  e.button('이전 기록').click();
  await waitFor(() => reads.length >= 2, 'the earlier conversation request');
  assert.equal(reads.at(-1), base + '/work/conversation?before=21');
  assert.equal(timers.size, 0);
  assert.match(e.root.textContent, /실시간.*일시 중지/);
  e.button('최신으로').click();
  await waitFor(() => timers.size > 0, 'the resumed conversation poll');
  assert.equal(reads.at(-1), base + '/work/conversation');
  assert.equal(timers.size, 1);
});

test('F7 card group is labelled accessibly, shows a named approval section, and uses 거부', async (t) => {
  const work = { ...row, stage: 'delivered' };
  const e = setup(t, async (url) => url === base ? { work: [work] } : {
    work, questions: [{ id: 'decision', tool: 'Bash', input: '{}' }],
  });
  e.cards();
  await tick();
  assert.ok(e.root.querySelector('[role=group][aria-label="이 대화에서 맡긴 작업"]'));
  assert.ok([...e.root.querySelectorAll('h2, h3, h4')].some((heading) => /승인/.test(heading.textContent)));
  assert.ok(e.button('거부'));
  assert.equal(e.button('거절'), undefined);
});

test('F7 shows one uncertainty label and maps failed card outcomes', async (t) => {
  const e = setup(t, async (url) => url === base ? { work: [
    { ...row, provider: 'codex', stage: 'finished', outcome: 'outcome_unknown' },
    { ...row, id: 'failed', stage: 'failed', outcome: 'target_changed' },
  ] } : { work: { ...row, provider: 'codex', stage: 'finished', outcome: 'outcome_unknown' } });
  e.cards();
  await tick();
  const [unknown, failed] = [...e.root.querySelectorAll('article')];
  assert.equal((unknown.textContent.match(/결과 불명/g) || []).length, 1);
  assert.doesNotMatch(unknown.textContent, /실행 결과 미확인|받음·결과 불명/);
  assert.match(failed.textContent, /세션 실행이 바뀌었습니다/);
  assert.doesNotMatch(failed.textContent, /불명/);
});

test('F7 cordoned inventory names the state, labels the CLI filter, and disables proposing', async (t) => {
  const e = setup(t, async (url) => url.endsWith('/projects') ? { projects: [
    { project: 'project', providers: ['claude', 'codex'], cordoned: true, machine: 'Mac', name: 'Project', directory: '/project' },
  ] } : { sessions: [] });
  const proposed = [];
  e.mount('ManagerInventory', { context: {}, onPrepare: (...args) => proposed.push(args) });
  e.button('관리 세션 ▸').click();
  await tick();
  const project = e.root.querySelector('.session-hub-nav');
  assert.match(project.textContent, /중지됨/);
  project.click();
  await tick();
  assert.match(e.root.querySelector('label').textContent, /^CLI/);
  const propose = e.button('Codex로 새 작업');
  assert.equal(propose.disabled, true);
  propose.click();
  assert.equal(proposed.length, 0);
});

test('work card shows the original request, assistant authorship, fixed target and full instruction before approval', async (t) => {
  const instruction = '첫 줄\n' + '긴 지시 본문 '.repeat(100) + '마지막 줄';
  const work = { ...row, session: 'session-full-identifier', incarnation_id: 'incarnation-full-identifier',
    original_request: '로그를 확인해 줘', assistant_authored: true, instruction, approval: 'fixed-approval' };
  const sends = [];
  const e = setup(t, async (url, opts) => {
    if (url === base) return { work: [work] };
    if (opts?.method !== 'POST')
      return { work: { ...work, instruction: '갱신된 지시', approval: 'new-approval' } };
    sends.push(JSON.parse(opts.body));
    throw failure('approval_stale');
  });
  e.cards();
  await tick();
  const review = e.root.querySelector('[aria-label="전송 승인 검토"]');
  assert.ok(review);
  for (const text of ['로그를 확인해 줘', '비서가 작성한 지시', 'Mac', 'Project', 'Claude',
    work.session, work.incarnation_id, instruction]) {
    assert.ok(review.textContent.includes(text), text);
  }
  const approve = e.button('승인하고 전송');
  assert.ok(approve);
  approve.click();
  await tick();
  assert.deepEqual(sends, [{ approval: 'fixed-approval' }]);
  assert.match(e.root.textContent, /다시 검토.*승인/);
  assert.match(e.root.textContent, /갱신된 지시/);
  assert.equal(e.button('승인하고 전송').disabled, false);
});

test('a work card switches from checking a legacy request to explicit approval after approval_required', async t => {
  const work = { ...row, stage: 'sending', approval: 'legacy-draft', approval_recorded: false };
  const sends = [];
  const e = setup(t, async (url, opts) => {
    if (url === base) return { work: [work] };
    if (opts?.method !== 'POST') return { work };
    sends.push(JSON.parse(opts.body));
    if (sends.length === 1) throw failure('approval_required');
    return { work: { ...work, stage: 'delivered', approval_recorded: true } };
  });
  e.cards();
  await tick();
  e.button('같은 요청 다시 확인').click();
  await tick();
  assert.deepEqual(sends, [{ approval: 'legacy-draft' }]);
  assert.match(e.root.textContent, /지시와 대상을 확인한 뒤 승인/);
  e.button('승인하고 전송').click();
  await tick();
  assert.deepEqual(sends, [{ approval: 'legacy-draft' }, { approval: 'legacy-draft', approve: true }]);
});
