'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createPreactEnv, flushEffects, transformComponentSource } = require('./helpers/jsdom-preact');

const app = path.join(__dirname, '../public/app');
const notice = '배포 중입니다. 잠시 뒤 같은 요청으로 다시 시도합니다';
const c1DraftStorageKey = 'palantir.c1.pending-draft.v1';
const response = (data, status = 200) => ({ status, ok: status === 200, json: async () => data });
const restarting = () => response({ error: 'restarting', reason: 'restarting' }, 503);
const snapshot = (epoch, version = 0, state = 'running') => ({
  epoch, version, state, thread_id: 'chat', messages: [], turnInProgress: false,
});
const tick = () => flushEffects(45);

function load(env, name, expose = '', parameters = '') {
  const source = fs.readFileSync(path.join(app, name), 'utf8').replace(/^export /gm, '');
  const code = transformComponentSource(source);
  vm.runInContext(expose
    ? '(function (' + parameters + ') {\n' + code + '\nObject.assign(this, {' + expose + '});\n}).call(this, reloadLocation);'
    : code, env.context);
}

// Keep Preact's rendering timers real and advance application delays explicitly.
function installClock(context) {
  let now = 0, id = 0;
  const tasks = new Map();
  const realSet = context.setTimeout.bind(context), realClear = context.clearTimeout.bind(context);
  context.Date = class extends Date { static now() { return now; } };
  context.setTimeout = (fn, ms, ...args) => {
    if (ms < 1000 || !ms) return realSet(fn, ms, ...args);
    const token = --id;
    tasks.set(token, { at: now + ms, fn, args });
    return token;
  };
  context.clearTimeout = token => token < 0 ? tasks.delete(token) : realClear(token);
  return {
    delays: () => [...tasks.values()].map(task => task.at - now),
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...tasks.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        const [token, task] = next;
        tasks.delete(token);
        now = task.at;
        task.fn(...task.args);
        await tick();
      }
      now = end;
    },
  };
}

function setup(t) {
  const env = createPreactEnv();
  const root = env.document.getElementById('root'), streams = [];
  t.after(() => { env.render(null, root); env.cleanup(); });
  const clock = installClock(env.context);
  env.context.TextEncoder = TextEncoder;
  env.context.EventSource = class {
    static CLOSED = 2;
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      streams.push(this);
    }
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    emit(name, data) {
      const event = { data: JSON.stringify(data) };
      this['on' + name]?.(event);
      this.listeners.get(name)?.(event);
    }
    close() { this.closed = true; }
  };
  const reloads = [];
  env.context.reloadLocation = { reload: () => reloads.push(env.context.Date.now()) };
  load(env, 'lib/api.js');
  load(env, 'lib/toast.js');
  const mount = (Component, props) => env.render(env.h('div', null,
    Component && env.h(Component, props), env.h(env.context.ToastContainer)), root);
  const status = () => [...root.querySelectorAll('[role="status"]')].some(node => node.textContent === notice);
  return { ...env, root, streams, clock, mount, status, reloads };
}

function loadChat(env) {
  env.context.useAssistantMemory = () => ({ data: { proposals: [] } });
  env.loadComponent('SessionHubChat');
}

async function sendChat(env, value) {
  const input = env.root.querySelector('textarea');
  input.value = value;
  input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
  await tick();
  env.root.querySelector('button[type=submit]').click();
  await tick();
  return input;
}

test('keyed C1 send announces restarting and retries the identical body with backoff', async t => {
  const env = setup(t), requests = [];
  loadChat(env);
  env.context.fetch = async (url, options) => {
    if (!url.endsWith('/message')) return response(snapshot('boot'));
    requests.push(options.body);
    return requests.length < 6 ? restarting() : response(snapshot('boot', 1));
  };
  env.mount(env.context.SessionHubChat);
  await tick();
  const input = await sendChat(env, '같은 질문');
  assert.ok(env.status());
  assert.equal(input.value, '같은 질문');
  assert.equal(env.context.hasPendingSubmissions(), true);
  assert.ok(JSON.parse(requests[0]).request_id);
  for (const delay of [1000, 2000, 4000, 8000, 8000]) {
    assert.deepEqual(env.clock.delays(), [delay]);
    await env.clock.advance(delay);
  }
  assert.equal(requests.length, 6);
  assert.ok(requests.every(body => body === requests[0]));
  assert.equal(input.value, '');
  assert.equal(env.status(), false);
  assert.equal(env.context.hasPendingSubmissions(), false);
});

test('apiFetch starts GET and retryable POST synchronously', async t => {
  const env = setup(t);
  const started = [];
  env.context.fetch = async (url, options) => {
    started.push([url, options.method ?? 'GET']);
    return response({ ok: true });
  };
  const get = env.context.apiFetch('/api/read');
  assert.deepEqual(started, [['/api/read', 'GET']]);
  const post = env.context.apiFetch('/api/keyed', {
    method: 'POST', restartRetry: true, body: '{"request_id":"stable"}',
  });
  assert.deepEqual(started, [['/api/read', 'GET'], ['/api/keyed', 'POST']]);
  assert.deepEqual(await Promise.all([get, post]), [{ ok: true }, { ok: true }]);
});

test('a non-keyed restart response announces the notice and only sends once', async t => {
  const env = setup(t);
  let calls = 0;
  env.context.fetch = async () => { calls++; return restarting(); };
  env.mount();
  await assert.rejects(env.context.apiFetch('/api/unkeyed', { method: 'POST', body: '{}' }), { status: 503 });
  await tick();
  assert.ok(env.status());
  await env.clock.advance(5000);
  assert.equal(calls, 1);
  assert.equal(env.status(), false);
  assert.equal(env.context.hasPendingSubmissions(), false);
});

test('the retry chain cannot wait for more than 60 seconds', async t => {
  const env = setup(t), attemptedAt = [];
  env.context.fetch = async () => { attemptedAt.push(env.context.Date.now()); return restarting(); };
  const request = env.context.apiFetch('/api/keyed', {
    method: 'POST', body: '{"request_id":"stable"}', restartRetry: true,
  });
  const failed = assert.rejects(request, { status: 503 });
  await tick();
  await env.clock.advance(60000);
  await failed;
  assert.deepEqual(attemptedAt, [0, 1000, 3000, 7000, 15000, 23000, 31000, 39000, 47000, 55000, 60000]);
});

for (const ending of ['unmount', 'navigation']) test(ending + ' aborts a retry waiting on deployment', async t => {
  const env = setup(t), requests = [];
  loadChat(env);
  env.context.fetch = async (url, options) => {
    if (!url.endsWith('/message')) return response(snapshot('boot'));
    requests.push(options);
    return restarting();
  };
  env.mount(env.context.SessionHubChat);
  await tick();
  await sendChat(env, '중단할 질문');
  assert.ok(env.status());
  if (ending === 'unmount') env.mount();
  else env.window.dispatchEvent(new env.window.HashChangeEvent('hashchange'));
  await tick();
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(env.context.hasPendingSubmissions(), false);
  assert.equal(env.status(), false);
  await env.clock.advance(10000);
  assert.equal(requests.length, 1);
});

test('an epoch change preserves an in-flight C1 draft and reuses the key on manual resend', async t => {
  const env = setup(t), requests = [];
  loadChat(env);
  let state = snapshot('old'), releaseOld, releaseNew;
  env.context.fetch = async (url, options) => {
    if (!url.endsWith('/message')) return response(state);
    requests.push(options);
    return new Promise(resolve => {
      if (requests.length === 1) releaseOld = resolve;
      else releaseNew = resolve;
    });
  };
  env.mount(env.context.SessionHubChat);
  await tick();
  const input = await sendChat(env, '보존할 질문');
  state = snapshot('new', 0, 'idle');
  env.streams[0].emit('snapshot', state);
  await tick();
  assert.equal(input.value, '보존할 질문');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(env.context.hasPendingSubmissions(), true);
  state = snapshot('new', 1);
  env.streams[1].emit('snapshot', state);
  await tick();
  assert.equal(requests.length, 1);
  releaseOld(response(snapshot('old', 99)));
  await tick();
  assert.equal(input.value, '보존할 질문');
  assert.equal(env.context.hasPendingSubmissions(), true);
  assert.match(env.root.querySelector('.session-hub-note[role="status"]').textContent, /다시 보내 주세요/);
  env.root.querySelector('button[type=submit]').click();
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body, requests[0].body);
  releaseNew(response(snapshot('new', 2)));
  await tick();
  assert.equal(input.value, '');
  assert.equal(env.context.hasPendingSubmissions(), false);
});

test('the global stream reconnects, refreshes its snapshot, and defers boot reload until settlement', async t => {
  const env = setup(t);
  load(env, 'lib/hooks/sse.js', 'useSSE', 'location');
  let refreshes = 0, settle;
  const App = () => { env.context.useSSE({}, () => refreshes++); return null; };
  env.context.fetch = () => new Promise(resolve => { settle = resolve; });
  env.mount(App);
  await tick();
  env.streams[0].emit('server_session', { server_session_id: 'old' });
  const pending = env.context.apiFetch('/api/submission', { method: 'POST' });
  env.streams[0].emit('restarting', { reason: 'restarting' });
  assert.equal(env.streams[0].closed, true);
  assert.equal(env.streams.length, 1);
  await env.clock.advance(1000);
  assert.equal(env.streams[1].url, '/api/events');
  env.streams[1].emit('open');
  env.streams[1].emit('server_session', { server_session_id: 'new' });
  assert.equal(refreshes, 1);
  assert.deepEqual(env.reloads, []);
  await env.clock.advance(1000);
  assert.deepEqual(env.reloads, []);
  settle(response({ accepted: true }));
  await pending;
  await env.clock.advance(1000);
  assert.deepEqual(env.reloads, [3000]);
});

test('boot reload is forced at 120 seconds even with an unconfirmed submission', async t => {
  const env = setup(t);
  load(env, 'lib/hooks/sse.js', 'useSSE', 'location');
  const App = () => { env.context.useSSE({}); return null; };
  env.mount(App);
  await tick();
  env.context.setSubmissionPending('work:unconfirmed', true);
  env.streams[0].emit('server_session', { bootId: 'old' });
  env.streams[0].emit('server_session', { bootId: 'new' });
  // Simulate an inactive tab where timers cannot run until the cap.
  const deadline = env.context.Date.now() + 120000;
  env.context.Date.now = () => deadline;
  await env.clock.advance(1000);
  assert.deepEqual(env.reloads, [120000]);
});

test('a C1 restarting frame recreates the stream and refetches the snapshot', async t => {
  const env = setup(t);
  loadChat(env);
  const reads = [];
  env.context.fetch = async url => {
    reads.push(url);
    return response(snapshot(reads.length === 1 ? 'old' : 'new'));
  };
  env.mount(env.context.SessionHubChat);
  await tick();
  env.streams[0].emit('restarting', { reason: 'restarting' });
  assert.equal(env.streams[0].closed, true);
  assert.equal(reads.length, 1);
  await env.clock.advance(1000);
  assert.equal(env.streams[1].url, '/api/session-hub/chat/stream');
  assert.deepEqual(reads, Array(2).fill('/api/session-hub/chat/state'));
});

test('a C1 restarting frame leaves keyed retry active while the epoch is unchanged', async t => {
  const env = setup(t), posts = [];
  loadChat(env);
  env.context.fetch = async (url, options) => {
    if (!url.endsWith('/message')) return response(snapshot('old'));
    posts.push(options);
    return posts.length <= 2 ? restarting() : response(snapshot('old', 1));
  };
  env.mount(env.context.SessionHubChat);
  await tick();
  const input = await sendChat(env, '같은 서버에서 다시 시도할 질문');
  env.streams[0].emit('restarting', { reason: 'restarting' });
  await env.clock.advance(1000);
  assert.equal(env.streams.length, 2);
  assert.equal(posts[0].signal.aborted, false);
  assert.equal(input.disabled, true);
  await env.clock.advance(2000);
  assert.equal(posts.length, 3);
  assert.ok(posts.every(post => post.body === posts[0].body));
  assert.equal(input.value, '');
});

test('an owned restarting frame refreshes state and transcript while keeping a keyed submission', async t => {
  const env = setup(t), reads = [], posts = [];
  for (const name of ['format', 'state', 'client', 'pending', 'useOwnedSessions']) env.loadComponent('owned/' + name);
  let owned;
  const timers = { setTimeout: env.context.setTimeout, clearTimeout: env.context.clearTimeout };
  const App = () => { owned = env.context.useOwnedSessions('session', { timers }); return null; };
  env.context.fetch = async (url, options) => {
    if (options.method === 'POST') {
      posts.push(options.body);
      return posts.length === 1 ? restarting() : response({ acceptance: 'accepted', result: { state: 'done' } });
    }
    reads.push(url);
    return response(url.includes('/transcript') ? { host: 'running', events: [] } : {
      host: 'running', seq_high: 5, state: {
        session: { id: 'session', state: 'active' }, current_incarnation_id: 'inc',
        incarnations: [{ id: 'inc', state: 'alive' }], deliveries: [], tool_requests: [], controls: [],
      },
    });
  };
  env.mount(App);
  await tick();
  env.streams[0].emit('open');
  await tick();
  const pending = owned.execute('/api/owned-sessions/session/stop', { incarnation_id: 'inc' });
  await tick();
  assert.ok(env.status());
  assert.equal(env.context.hasPendingSubmissions(), true);
  const before = reads.length;
  env.streams[0].emit('restarting', { reason: 'restarting' });
  assert.equal(env.streams[0].closed, true);
  await env.clock.advance(1000);
  assert.equal(env.streams[1].url, '/api/owned-sessions/stream?since=5');
  env.streams[1].emit('open');
  await pending;
  await tick();
  assert.ok(reads.slice(before).includes('/api/owned-sessions/session'));
  assert.ok(reads.slice(before).includes('/api/owned-sessions/session/transcript?limit=50'));
  assert.equal(posts.length, 2);
  assert.ok(JSON.parse(posts[0]).request_key);
  assert.equal(posts[1], posts[0]);
  assert.equal(env.context.hasPendingSubmissions(), false);
});

test('forced boot reload saves the pending C1 draft and key for a manual resend', async t => {
  const env = setup(t), posts = [];
  loadChat(env);
  load(env, 'lib/hooks/sse.js', 'useSSE', 'location');
  const App = () => {
    env.context.useSSE({});
    return env.h(env.context.SessionHubChat);
  };
  let state = snapshot('old'), settleOld;
  env.context.fetch = async (url, options) => {
    if (!url.endsWith('/message')) return response(state);
    posts.push(options.body);
    if (posts.length === 1) return new Promise(resolve => { settleOld = resolve; });
    return response(state);
  };
  let savedAtReload;
  env.context.reloadLocation.reload = () => {
    savedAtReload = env.window.sessionStorage.getItem(c1DraftStorageKey);
    env.reloads.push(env.context.Date.now());
  };
  env.mount(App);
  await tick();
  const events = env.streams.find(stream => stream.url === '/api/events');
  const chat = env.streams.find(stream => stream.url === '/api/session-hub/chat/stream');
  events.emit('server_session', { bootId: 'old' });
  const draft = '새로고침 후 다시 보낼 질문';
  await sendChat(env, draft);
  state = snapshot('new');
  chat.emit('snapshot', state);
  events.emit('server_session', { bootId: 'new' });
  settleOld(response(snapshot('old', 10)));
  await tick();
  await env.clock.advance(1000);
  assert.equal(posts.length, 1);
  assert.deepEqual(env.reloads, []);
  assert.equal(env.window.sessionStorage.getItem(c1DraftStorageKey), null);
  env.context.Date.now = () => 120000;
  await env.clock.advance(1000);
  assert.deepEqual(env.reloads, [120000]);
  assert.deepEqual(JSON.parse(savedAtReload), JSON.parse(posts[0]));

  env.mount();
  env.mount(App);
  await tick();
  const input = env.root.querySelector('textarea');
  assert.equal(input.value, draft);
  assert.equal(posts.length, 1);
  assert.match(env.root.querySelector('.session-hub-note[role="status"]').textContent, /다시 보내 주세요/);
  env.root.querySelector('button[type=submit]').click();
  await tick();
  assert.equal(posts.length, 2);
  assert.equal(posts[1], posts[0]);
  assert.equal(input.value, '');
  assert.equal(env.context.hasPendingSubmissions(), false);
  assert.equal(env.window.sessionStorage.getItem(c1DraftStorageKey), null);
});

test('a forced reload also retains a C1 draft waiting for its initial start', async t => {
  const env = setup(t), posts = [];
  loadChat(env);
  load(env, 'lib/hooks/sse.js', 'useSSE', 'location');
  const App = () => {
    env.context.useSSE({});
    return env.h(env.context.SessionHubChat);
  };
  let state = snapshot('old', 0, 'idle'), releaseStart;
  env.context.fetch = async (url, options) => {
    if (url.endsWith('/start') && state.epoch === 'old') {
      return new Promise(resolve => { releaseStart = resolve; });
    }
    if (url.endsWith('/message')) posts.push(JSON.parse(options.body));
    return response(state);
  };
  env.mount(App);
  await tick();
  const events = env.streams.find(stream => stream.url === '/api/events');
  events.emit('server_session', { bootId: 'old' });
  await sendChat(env, '시작 대기 중인 초안');
  assert.deepEqual(posts, []);
  events.emit('server_session', { bootId: 'new' });
  env.context.Date.now = () => 120000;
  await env.clock.advance(1000);
  const saved = JSON.parse(env.window.sessionStorage.getItem(c1DraftStorageKey));
  assert.equal(saved.text, '시작 대기 중인 초안');
  assert.match(saved.request_id, /\w/);
  assert.deepEqual(env.reloads, [120000]);
  env.mount();
  releaseStart(response(snapshot('old', 1)));
  state = snapshot('new');
  env.mount(App);
  await tick();
  assert.deepEqual(posts, []);
  env.root.querySelector('button[type=submit]').click();
  await tick();
  assert.deepEqual(posts, [saved]);
});

test('manager proposal send and answer replay their existing work and question identities', async t => {
  const env = setup(t), posts = [];
  const base = '/api/session-hub/work/threads/chat';
  const row = { id: 'work', machine: 'local', project: 'project', provider: 'claude', session: 'session',
    incarnation_id: 'incarnation', instruction: '작업 요청', stage: 'proposed', approval: 'reviewed-version' };
  let sent = false, answered = false;
  load(env, 'components/owned/format.js');
  load(env, 'components/ManagerWork.js', 'ManagerWorkCards');
  env.context.fetch = async (url, options) => {
    if (url === base) return response({ work: [row] });
    const work = { ...row, stage: sent ? 'delivered' : 'proposed' };
    if (url === base + '/work') {
      const questions = answered ? [] : [{ id: 'q1', tool: 'Bash', input: '{}' }];
      return response({ work, questions });
    }
    posts.push([url, options.body]);
    if (posts.filter(([address]) => address === url).length === 1) return restarting();
    if (url.endsWith('/send')) {
      sent = true;
      return response({ work: { ...work, stage: 'delivered' } });
    }
    answered = true;
    return response({ acceptance: 'accepted' });
  };
  env.mount(env.context.ManagerWorkCards, { thread: 'chat' });
  const button = label => [...env.root.querySelectorAll('button')].find(node => node.textContent.trim() === label);
  await tick();
  button('승인하고 전송').click();
  await tick();
  assert.ok(env.status());
  await env.clock.advance(1000);
  assert.deepEqual(posts[1], posts[0]);
  assert.deepEqual(JSON.parse(posts[0][1]), { approval: row.approval });
  button('허용').click();
  await tick();
  assert.ok(env.status());
  await env.clock.advance(1000);
  assert.deepEqual(posts[3], posts[2]);
  assert.deepEqual(JSON.parse(posts[2][1]), { question: 'q1', behavior: 'allow' });
  assert.equal(env.context.hasPendingSubmissions(), false);
});

test('manager follow-up keeps its request ID through a restart and an interrupted connection', async t => {
  const env = setup(t), bodies = [];
  load(env, 'components/ManagerWork.js', 'ManagerWorkDetail');
  env.context.fetch = async (url, options) => {
    if (options.method !== 'POST') return response({ can_send: true, events: [], prompts: [] });
    bodies.push(options.body);
    if (bodies.length === 1) return restarting();
    if (bodies.length === 2) throw new env.window.TypeError('connection closed');
    return response({ work: { stage: 'delivered' } });
  };
  env.mount(env.context.ManagerWorkDetail, { selection: { thread: 'chat', work: { id: 'work', session: 'session' } } });
  await tick();
  const input = env.root.querySelector('textarea');
  input.value = '후속 지시';
  input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
  await tick();
  env.root.querySelector('form').dispatchEvent(new env.window.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  assert.ok(env.status());
  assert.equal(env.context.hasPendingSubmissions(), true);
  await env.clock.advance(3000);
  assert.equal(bodies.length, 3);
  assert.ok(bodies.every(body => body === bodies[0]));
  assert.ok(JSON.parse(bodies[0]).request_id);
  assert.equal(input.value, '');
  assert.equal(env.context.hasPendingSubmissions(), false);
});

for (const [ending, stage] of [['unmount', 'delivered'], ['navigation', 'failed']]) {
  test(`direct manager follow-up settles its stored receipt after ${ending}`, async t => {
    const env = setup(t);
    load(env, 'components/ManagerWork.js', 'ManagerWorkDetail');
    const attempts = [];
    const pending = Promise.withResolvers();
    env.context.fetch = async (url, options) => {
      if (options.method !== 'POST') return response({ can_send: true, events: [], prompts: [] });
      attempts.push(options);
      if (ending === 'navigation' && attempts.length === 1) return restarting();
      options.signal?.addEventListener('abort', () => pending.reject(options.signal.reason), { once: true });
      return pending.promise;
    };
    const selection = { thread: 'chat', projectId: 'project', binding: 'bound', incarnation: 'inc',
      work: { id: 'work', session: 'session' } };
    env.mount(env.context.ManagerWorkDetail, { selection });
    await tick();
    const input = env.root.querySelector('textarea');
    input.value = '후속 작업';
    input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    await tick();
    env.root.querySelector('form').dispatchEvent(new env.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    if (ending === 'navigation') await env.clock.advance(1000);
    const storage = env.window.sessionStorage;
    const key = storage.key(0);
    const draft = JSON.parse(storage.getItem(key));
    assert.equal(draft.instruction, '후속 작업');
    if (ending === 'navigation') env.window.dispatchEvent(new env.window.HashChangeEvent('hashchange'));
    env.mount();
    await tick();
    assert.equal(attempts.at(-1).signal?.aborted ?? false, false);
    assert.equal(env.context.hasPendingSubmissions(), true);

    pending.resolve(response({ work: { stage, outcome: 'session_busy' } }));
    await tick();
    assert.equal(env.context.hasPendingSubmissions(), false);
    if (stage === 'delivered') assert.equal(storage.getItem(key), null);
    else assert.deepEqual(JSON.parse(storage.getItem(key)), {
      ...draft, failed: true, outcome: 'session_busy',
    });
    assert.equal(attempts.length, ending === 'navigation' ? 2 : 1);
  });
}

test('closing a manager follow-up while waiting cancels only the next retry', async t => {
  const env = setup(t);
  load(env, 'components/ManagerWork.js', 'ManagerWorkDetail');
  const attempts = [];
  env.context.fetch = async (url, options) => {
    if (options.method !== 'POST') return response({ can_send: true, events: [], prompts: [] });
    attempts.push(options);
    return restarting();
  };
  env.mount(env.context.ManagerWorkDetail, { selection: { thread: 'chat', work: { id: 'work', session: 'session' } } });
  await tick();
  const input = env.root.querySelector('textarea');
  input.value = '같은 요청';
  input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
  await tick();
  env.root.querySelector('form').dispatchEvent(new env.window.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  assert.ok(env.status());
  env.mount();
  await tick();
  await env.clock.advance(10000);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].signal?.aborted ?? false, false);
  assert.equal(env.status(), false);
  assert.equal(env.context.hasPendingSubmissions(), true);
});
