'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createDatabase } = require('../db/database');
const { fixture } = require('./helpers/session-host-fixture');
const { createManagerWork } = require('../services/managerWork');
const { managerHostCall } = require('../services/managerWorkHost');
const { fixture: appFixture, request, COOKIE, TOKEN } = require('./helpers/session-hub-fixture.cjs');
const { serviceFixture } = require('./helpers/session-hub-service-fixture.cjs');
const cwd = require('node:fs').realpathSync(process.cwd());
const noop = () => {};
function host(t) {
  const f = fixture(t, { manual: true });
  const service = {
    list: async () => ({ host: 'running', ...f.core.listSessions() }),
    lookup: async (key) => ({ host: 'running', result: f.core.lookup(key) }),
    snapshot: async (id) => ({ host: 'running', ...f.core.snapshot(id) }),
    transcript: async (...args) => ({ host: 'running', ...f.core.transcript(...args) }),
    settingsPreview: (dir) => f.core.settingsPreview(dir),
    submit: async (command) => {
      const receipt = f.core.submitWithReceipt(command);
      await f.settle();
      return {
        acceptance: receipt.durable ? 'accepted' : 'rejected',
        code: receipt.code,
        result: f.core.lookup(command.request_key),
      };
    },
  };
  return { f, service };
}
function setup(t, options = {}) {
  const database = createDatabase(':memory:');
  database.migrate();
  t.after(database.close);
  const { db } = database;
  db.prepare("INSERT INTO assistant_threads(id,title,created_at) VALUES ('thread','Manager','now')").run();
  db.prepare("INSERT OR REPLACE INTO assistant_active_thread VALUES(1,'thread')").run();
  db.prepare(
    "INSERT INTO nodes(id,name,kind,ssh_user,ssh_host,exposed_roots,reachable) VALUES ('remote','ocr1','ssh','user','ocr1','[]',1)"
  ).run();
  const project = db.prepare('INSERT INTO projects(id,name,directory,node_id) VALUES(?,?,?,?)');
  project.run('p1', 'same', cwd, 'local');
  project.run('p2', 'same', cwd, 'remote');
  const local = host(t),
    remote = host(t);
  const peer = {
    assertWithinRoots: async (dir) => dir,
    managerWork: (script, data) => managerHostCall(remote.service, data),
  };
  const work = createManagerWork({
    db,
    owned: local.service,
    nodeService: { pickExecutor: () => peer },
    peers: { remote: '/app/peer.cjs' },
    ...options,
    clock: () => local.f.time,
  });
  const turn = { thread_id: 'thread', turn_id: 'turn-1' };
  async function propose(project, extra = {}) {
    const { binding } = await work.sessions(project);
    return work.propose(turn, { project, instruction: '독립 작업', ...extra }, noop, binding);
  }
  async function start(project) {
    const row = await propose(project),
      preview = await work.preview('thread', row.id);
    return (await work.execute('thread', row.id, preview.confirmation)).work;
  }
  return { db, local, remote, work, propose, start, peer, turn };
}
test('same folder on two devices starts and sends separate work, reports only the corresponding result', async (t) => {
  const { start, work, local, remote } = setup(t);
  const [a, b] = await Promise.all([start('p1'), start('p2')]);
  assert.equal(a.stage, 'delivered');
  assert.equal(b.stage, 'delivered');
  assert.notEqual(a.session_id, b.session_id);
  assert.equal(local.f.adapter.log.received.length, 1);
  assert.equal(remote.f.adapter.log.received.length, 1);
  const delivery = remote.f.core.snapshot(b.session_id).state.deliveries[0];
  remote.f.adapter.events.emit('event', {
    incarnation_id: b.incarnation_id,
    type: 'result',
    user_message_uuids: [delivery.message_uuid],
    subtype: 'success',
    is_error: false,
    result_preview: 'OCR 검증 완료',
  });
  remote.f.adapter.events.emit('event', {
    incarnation_id: b.incarnation_id,
    type: 'lifecycle',
    command_uuid: delivery.message_uuid,
    state: 'completed',
  });
  await remote.f.settle();
  const result = (await work.inspect('thread', b.id)).work;
  assert.equal(result.stage, 'finished');
  assert.equal(result.summary, 'OCR 검증 완료');
  assert.equal((await work.inspect('thread', a.id)).work.summary, null);
  const history = await work.conversation('thread', b.id);
  assert.equal(JSON.parse(history.prompts[0].text), '독립 작업');
});
test('unknown transport acceptance reconciles by key even after a retry, never submits on read', async (t) => {
  const { peer, work, remote, propose, start } = setup(t);
  const parent = await start('p2');
  const spec = { session: parent.session_id, incarnation: parent.incarnation_id, instruction: '다음 작업' };
  const row = await propose('p2', spec);
  assert.equal((await propose('p2', spec)).id, row.id);
  const call = peer.managerWork;
  let drop = true;
  peer.managerWork = async (script, data) => {
    const result = await call(script, data);
    if (drop && data.op === 'prompt') {
      drop = false;
      throw Error('connection lost');
    }
    return result;
  };
  assert.equal((await work.execute('thread', row.id)).work.stage, 'sending');
  assert.equal(work.list('thread')[0].stage, 'sending');
  assert.equal((await work.inspect('thread', row.id)).work.stage, 'delivered');
  await work.execute('thread', row.id);
  const prompts = remote.f.core
    .snapshot(parent.session_id)
    .state.deliveries.filter((d) => d.kind === 'prompt');
  assert.equal(prompts.length, 2);
});
test('binding, incarnation, settings, archived thread and offline checks prevent wrong delivery', async (t) => {
  const { db, work, local, propose, start, turn } = setup(t);
  const row = await propose('p1');
  await assert.rejects(work.execute('thread', row.id, 'changed'), { code: 'settings_confirmation_required' });
  const old = await work.sessions('p1');
  db.prepare("UPDATE projects SET directory=? WHERE id='p1'").run(path.dirname(cwd));
  await assert.rejects(work.preview('thread', row.id), { code: 'project_binding_changed' });
  await assert.rejects(work.propose(turn, { project: 'p1', instruction: 'x' }, noop, old.binding), {
    code: 'project_binding_changed',
  });
  assert.equal(local.f.adapter.log.starts.length, 0);
  const b = await start('p2');
  await assert.rejects(propose('p2', { session: b.session_id, incarnation: 'wrong' }), {
    code: 'target_changed',
  });
  const another = await propose('p2', {
    session: b.session_id,
    incarnation: b.incarnation_id,
    instruction: 'more',
  });
  db.prepare("UPDATE nodes SET reachable=0,last_heartbeat_at='now' WHERE id='remote'").run();
  await assert.rejects(work.execute('thread', another.id), { code: 'node_offline' });
  db.prepare("UPDATE assistant_threads SET archived_at='now' WHERE id='thread'").run();
  await assert.rejects(work.execute('thread', another.id), { code: 'thread_not_active' });
});
test('session question and followup require original target and idempotent user input', async (t) => {
  const { work, local, start } = setup(t);
  const row = await start('p1');
  local.f.adapter.toolRequest(row.incarnation_id, 'question-1', 'AskUserQuestion', {
    questions: [{ question: '언어?', options: [{ label: '한국어' }] }],
  });
  await local.f.settle();
  const { questions } = await work.inspect('thread', row.id);
  assert.equal(questions[0].id, 'question-1');
  const answer = { question: 'question-1', answer: { '언어?': '한국어' } };
  await work.answer('thread', row.id, answer);
  await work.answer('thread', row.id, answer);
  await assert.rejects(work.answer('thread', row.id, { ...answer, answer: { '언어?': 'English' } }), {
    code: 'fingerprint_conflict',
  });
  assert.equal(local.f.adapter.log.decisions.length, 1);
  const next = { instruction: '후속 작업', request_id: 'request-12345678' };
  const follow = await work.followup('thread', row.id, next);
  assert.equal((await work.followup('thread', row.id, next)).work.id, follow.work.id);
  await assert.rejects(work.followup('thread', row.id, { ...next, instruction: '다른 지시' }), {
    code: 'request_conflict',
  });
});
test('real API exposes capabilities only in enabled mode and only the active broker turn may propose', async (t) => {
  const fx = appFixture(t),
    proc = serviceFixture(t),
    managed = host(t);
  const app = fx.app({
    managerWorkEnabled: true,
    ownedSessionService: { ...managed.service, shutdown: async () => {} },
    sessionHubServiceOptions: { ...proc.options, store: undefined },
  });
  const hub = app.sessionHubService;
  const api = request(app),
    base = '/api/session-hub/work',
    human = (call) => call.set('Cookie', COOKIE).set('Origin', 'http://localhost');
  assert.equal((await human(api.get('/api/session-hub/chat/state'))).body.manager_work, true);
  await hub.start();
  const auth = (call) => call.set('Authorization', 'Bearer ' + hub.current());
  const inactive = await auth(api.get(base + '/targets'));
  assert.ok(inactive.status >= 400);
  const thread = hub.state().thread_id;
  await hub.message({ thread_id: thread, request_id: 'request-1', text: '작업 제안', delegate: false });
  assert.equal((await auth(api.get(base + '/targets'))).status, 200);
  assert.equal(
    (await auth(api.post(base + '/proposals')).send({ project: 'unknown', instruction: 'x' })).status,
    409
  );
  assert.equal((await auth(api.post(base + '/threads/' + thread + '/x/send')).send({})).status, 403);
  assert.equal(
    (
      await api
        .post(base + '/threads/' + thread + '/x/send')
        .set('Cookie', COOKIE)
        .send({})
    ).status,
    403
  );
  assert.equal(
    (await api.get(base + '/threads/' + thread).set('Authorization', 'Bearer ' + TOKEN)).status,
    403
  );
});

for (const delegate of [false, true])
  test('active model work proposal through API, delegate=' + delegate, async (t) => {
    const fx = appFixture(t),
      proc = serviceFixture(t),
      managed = host(t);
    const app = fx.app({
      managerWorkEnabled: true,
      ownedSessionService: { ...managed.service, shutdown: async () => {} },
      sessionHubServiceOptions: { ...proc.options, store: undefined },
    });
    const project = app.services.projectService.createProject({ name: 'workspace', directory: cwd });
    managed.f.advance(Date.now() - managed.f.time);
    const started = await managed.service.submit({ kind: 'start', cwd, request_key: managed.f.key() });
    const session = started.result.session_id,
      incarnation = started.result.incarnation_id;
    const hub = app.sessionHubService,
      api = request(app);
    await hub.start();
    const thread = hub.state().thread_id;
    await hub.message({
      thread_id: thread,
      request_id: 'delegate-test',
      text: '이 프로젝트에 작업을 맡겨',
      delegate,
    });
    const auth = (call) => call.set('Authorization', 'Bearer ' + hub.current());
    const base = '/api/session-hub/work',
      spec = { project: project.id, session, incarnation, instruction: 'verify' };
    const targets = await auth(api.get(base + '/targets?project=' + project.id));
    assert.equal(targets.status, 200);
    assert.equal(targets.body.sessions[0].session, session);
    const sent = await auth(api.post(base + '/proposals')).send(spec);
    assert.equal(sent.status, 200);
    const repeat = await auth(api.post(base + '/proposals')).send(spec);
    assert.equal(repeat.body.id, sent.body.id);
    assert.equal(sent.body.stage, delegate ? 'delivered' : 'proposed');
    assert.equal(managed.f.adapter.log.received.length, delegate ? 1 : 0);
    const human = (call) => call.set('Cookie', COOKIE).set('Origin', 'http://localhost');
    const inventory = await human(api.get(base + '/projects/' + project.id + '/sessions'));
    assert.equal(inventory.status, 200);
    const query = new URLSearchParams({ incarnation, binding: inventory.body.binding });
    const address = base + '/projects/' + project.id + '/sessions/' + session;
    const conversation = await human(api.get(address + '/conversation?' + query));
    assert.equal(conversation.status, 200);
    assert.equal(conversation.body.prompts.length, delegate ? 1 : 0);
  });

test('a saved proposal older than the host key window can still start exactly once', async (t) => {
  const { local, work, propose } = setup(t);
  const row = await propose('p1');
  local.f.advance(3 * 86400000);
  const preview = await work.preview('thread', row.id);
  const calls = await Promise.all([
    work.execute('thread', row.id, preview.confirmation),
    work.execute('thread', row.id, preview.confirmation),
  ]);
  assert.deepEqual(
    calls.map((r) => r.work.stage),
    ['delivered', 'delivered']
  );
  assert.equal(local.f.adapter.log.starts.length, 1);
  assert.equal(local.f.adapter.log.received.length, 1);
});
test('MCP offers work tools only when enabled and validates the proposal before contacting the broker', async () => {
  const { dispatch } = require('../../scripts/session-hub-mcp.cjs');
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  assert.ok(!(await dispatch(list)).result.tools.some((tool) => tool.name === 'propose_work'));
  const enabled = await dispatch(list, { managerWork: true });
  assert.ok(enabled.result.tools.some((tool) => tool.name === 'list_work_targets'));
  let contacts = 0;
  const opts = {
    managerWork: true,
    get: async (name) => {
      contacts++;
      return { text: name, isError: false };
    },
  };
  const call = (args) =>
    dispatch({ ...list, method: 'tools/call', params: { name: 'propose_work', arguments: args } }, opts);
  assert.ok((await call({ instruction: 'x', directory: '/elsewhere' })).result.isError);
  assert.equal((await call({ instruction: 'x', project: 'p1' })).result.content[0].text, 'propose_work');
  assert.equal(contacts, 1);
});

test('past execution conversation stays readable without exposing new execution history or controls', async () => {
  const state = {
    session: { id: 'session', cwd, state: 'closed' },
    incarnations: [
      { id: 'old', state: 'exited' },
      { id: 'new', state: 'alive' },
    ],
    current_incarnation_id: 'new',
    deliveries: [
      { kind: 'prompt', incarnation_id: 'old', body: 'old prompt' },
      { kind: 'prompt', incarnation_id: 'new', body: 'new prompt' },
    ],
  };
  const service = {
    snapshot: async () => ({ host: 'running', state }),
    transcript: async () => ({
      host: 'running',
      events: [{ incarnation_id: 'old' }, { incarnation_id: 'new' }],
    }),
  };
  const target = { directory: cwd, session: 'session', incarnation: 'old' };
  const history = await managerHostCall(service, { ...target, op: 'conversation' });
  assert.equal(history.can_send, false);
  assert.deepEqual(history.events, [{ incarnation_id: 'old' }]);
  assert.deepEqual(
    history.prompts.map((p) => p.text),
    ['old prompt']
  );
  await assert.rejects(managerHostCall(service, { ...target, op: 'prompt', instruction: 'new' }), {
    code: 'target_changed',
  });
});

function syntheticCodex(t) {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const { randomUUID } = require('node:crypto');
  const calls = [];
  function launch({ args, node, directory }) {
    const child = new EventEmitter();
    for (const name of ['stdin', 'stdout', 'stderr']) child[name] = new PassThrough();
    child.kill = () => child.emit('close', null, 'SIGTERM');
    if (args[0] === '--version') {
      child.stdin.resume();
      setImmediate(() => {
        child.stdout.write('codex-cli 1.2.3\n');
        child.emit('close', 0);
      });
    } else {
      const input = [];
      child.stdin.on('data', (chunk) => input.push(chunk));
      const thread = args.includes('resume') ? args[args.indexOf('resume') + 1] : randomUUID();
      const emit = (event) => child.stdout.write(JSON.stringify(event) + '\n');
      calls.push({
        args,
        node: node.node,
        directory,
        thread,
        child,
        input,
        complete(text) {
          emit({ type: 'thread.started', thread_id: thread });
          emit({ type: 'turn.started' });
          emit({
            type: 'item.completed',
            item: { type: 'agent_message', text },
          });
          emit({ type: 'turn.completed' });
          child.emit('close', 0);
        },
      });
    }
    return child;
  }
  t.after(() => calls.forEach((c) => c.child.removeAllListeners()));
  return { launch, calls };
}

test('Claude and Codex proposals in the same folder stay distinct and Codex follow-ups resume only the recorded thread', async (t) => {
  const cli = syntheticCodex(t);
  const { work, local, propose } = setup(t, { codexLaunch: cli.launch });
  const a = await propose('p2'),
    b = await propose('p2', { provider: 'codex' });
  assert.notEqual(a.id, b.id);
  assert.equal(b.provider, 'codex');
  assert.equal(a.provider, 'claude');
  const preview = await work.preview('thread', b.id);
  assert.equal(preview.settings.provider, 'codex');
  assert.equal(preview.settings.sandbox, 'workspace-write');
  const first = (await work.execute('thread', b.id, preview.confirmation)).work;
  assert.equal(first.stage, 'delivered');
  assert.match(first.session_id, /^cx_/);
  assert.equal(cli.calls.length, 1);
  assert.equal(cli.calls[0].node, 'remote');
  assert.equal(cli.calls[0].directory, cwd);
  assert.equal(cli.calls[0].input.join(''), '독립 작업');
  assert.ok(!cli.calls[0].args.includes('--dangerously-bypass-approvals-and-sandbox'));
  await work.execute('thread', b.id);
  const busy = await work.sessions('p2', 'codex');
  assert.equal(busy.sessions[0].state, 'busy');
  assert.equal(
    (
      await work.directConversation('p2', {
        binding: busy.binding,
        session: first.session_id,
        incarnation: first.incarnation_id,
      })
    ).can_send,
    false
  );
  cli.calls[0].complete('OCR 완료');
  assert.equal((await work.inspect('thread', b.id)).work.summary, 'OCR 완료');
  const next = {
    instruction: '두 번째 작업',
    request_id: 'different-run-1234',
  };
  const scope = { binding: busy.binding, session: first.session_id, incarnation: first.incarnation_id };
  await work.directFollowup('thread', 'p2', scope, next);
  await work.directFollowup('thread', 'p2', scope, next);
  assert.equal(cli.calls.length, 2);
  assert.equal(cli.calls[1].thread, cli.calls[0].thread);
  assert.ok(cli.calls[1].args.includes('resume'));
  cli.calls[1].complete('다음 결과');
  const chat = await work.conversation('thread', b.id);
  assert.equal(chat.events.length, 4);
  assert.ok(chat.events.some((e) => e.text === 'OCR 완료'));
  assert.ok(chat.can_send);
  assert.equal((await work.sessions('p1', 'codex')).sessions.length, 0);
  assert.equal(local.f.adapter.log.received.length, 0);
});

test('Codex stream loss preserves unknown receipt, blocks overlapping follow-up and never repeats execution', async (t) => {
  const cli = syntheticCodex(t),
    { work, propose } = setup(t, { codexLaunch: cli.launch });
  const row = await propose('p1', { provider: 'codex' }),
    preview = await work.preview('thread', row.id);
  await work.execute('thread', row.id, preview.confirmation);
  cli.calls[0].child.emit('close', 255);
  const info = await work.inspect('thread', row.id);
  assert.equal(info.work.outcome, 'outcome_unknown');
  assert.equal(info.work.summary, null);
  assert.equal((await work.conversation('thread', row.id)).can_send, false);
  const follow = await work.followup('thread', row.id, {
    instruction: 'next',
    request_id: 'same-target-followup',
  });
  assert.equal(follow.work.outcome, 'session_busy');
  assert.equal(cli.calls.length, 1);
});

test('closed owned sessions appear in the project inventory and open read-only', async (t) => {
  const { work, local, start } = setup(t);
  const row = await start('p1');
  const snapshot = await local.service.snapshot(row.session_id);
  snapshot.state.session.state = 'closed';
  local.service.snapshot = async () => snapshot;
  local.service.list = async () => ({
    host: 'running',
    sessions: [
      {
        id: row.session_id,
        state: 'closed',
        cwd,
        incarnation: { id: row.incarnation_id, state: 'exited' },
      },
    ],
  });
  const list = await work.sessions('p1');
  assert.equal(list.sessions[0].state, 'closed');
  const scope = {
    binding: list.binding,
    session: row.session_id,
    incarnation: row.incarnation_id,
  };
  assert.equal((await work.directConversation('p1', scope)).can_send, false);
  await assert.rejects(
    work.directFollowup('thread', 'p1', scope, {
      instruction: 'x',
      request_id: 'test-follow-1234',
    }),
    { code: 'target_changed' }
  );
});

test('Codex-only SSH projects work without a Claude bridge', async (t) => {
  const cli = syntheticCodex(t);
  const { work, propose } = setup(t, { peers: {}, codexLaunch: cli.launch });
  assert.deepEqual(work.targets().find((p) => p.project === 'p2').providers, ['codex']);
  assert.deepEqual((await work.sessions('p2')).sessions, []);
  await assert.rejects(propose('p2', { provider: 'claude' }), {
    code: 'project_unavailable',
  });
  const row = await propose('p2', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  await work.execute('thread', row.id, preview.confirmation);
  cli.calls[0].complete('OCR 완료');
  assert.equal((await work.inspect('thread', row.id)).work.summary, 'OCR 완료');
});

test('an unexpected Codex resume thread never supplies a result for the original session', async (t) => {
  const cli = syntheticCodex(t);
  const { work, propose } = setup(t, { codexLaunch: cli.launch });
  const row = await propose('p1', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  await work.execute('thread', row.id, preview.confirmation);
  cli.calls[0].complete('원래 대화');
  const next = await work.followup('thread', row.id, { request_id: 'follow-wrong-uuid', instruction: '후속 지시' });
  const child = cli.calls[1].child;
  child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: require('node:crypto').randomUUID() }) + '\n');
  cli.calls[1].complete('다른 대화의 응답');
  const detail = await work.inspect('thread', next.work.id);
  assert.equal(detail.work.outcome, 'outcome_unknown');
  assert.equal(detail.work.summary, null);
  const history = await work.conversation('thread', row.id);
  assert.equal(history.can_send, false);
  assert.ok(history.events.some((event) => event.text === '원래 대화'));
  assert.ok(!history.events.some((event) => event.text === '다른 대화의 응답'));
});
