'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createDatabase } = require('../db/database');
const { fixture } = require('./helpers/session-host-fixture');
const { createManagerWork } = require('../services/managerWork');
const { managerHostCall } = require('../services/managerWorkHost');
const { createManagerWorkRouter } = require('../routes/managerWork');
const { redactSecrets } = require('../services/memorySanitize');
const { createAuthMiddleware } = require('../middleware/auth');
const { fixture: appFixture, request, COOKIE, TOKEN } = require('./helpers/session-hub-fixture.cjs');
const { serviceFixture } = require('./helpers/session-hub-service-fixture.cjs');
const cwd = require('node:fs').realpathSync(process.cwd());
const noop = () => {};
const cookieActor = 'cookie_operator';
function host(t) {
  const f = fixture(t, { manual: true });
  const service = {
    list: async () => ({ host: 'running', ...f.core.listSessions() }),
    lookup: async (key) => ({ host: 'running', result: f.core.lookup(key) }),
    snapshot: async (id) => ({ host: 'running', ...f.core.snapshot(id) }),
    transcript: async (...args) => ({ host: 'running', ...f.core.transcript(...args) }),
    chunk: async (...args) => ({ host: 'running', ...f.core.chunk(...args) }),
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
    managerWork: (script, data) => managerHostCall(remote.service, data, { clock: () => remote.f.time }),
  };
  const openWork = () => createManagerWork({
    db,
    owned: local.service,
    nodeService: { pickExecutor: () => peer },
    peers: { remote: '/app/peer.cjs' },
    ...options,
    clock: () => local.f.time,
  });
  const work = openWork();
  const turn = { thread_id: 'thread', turn_id: 'turn-1' };
  async function propose(project, extra = {}) {
    const { binding } = await work.sessions(project);
    return work.propose(turn, { project, instruction: '독립 작업', ...extra }, noop, binding);
  }
  async function start(project) {
    const row = await propose(project),
      preview = await work.preview('thread', row.id);
    return (await work.execute('thread', row.id, preview.confirmation, cookieActor)).work;
  }
  return { db, local, remote, work, openWork, propose, start, peer, turn };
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
  assert.equal(history.prompts[0].message_uuid, delivery.message_uuid);
});
test('round 4.6 Claude unknown receipts expose age computed by the peer and reconcile a late result', async (t) => {
  const { start, work, remote } = setup(t);
  const row = await start('p2');
  const [delivery] = remote.f.core.snapshot(row.session_id).state.deliveries;
  remote.f.core.onEvent({
    incarnation_id: row.incarnation_id, type: 'lifecycle', command_uuid: delivery.message_uuid, state: 'completed',
  });
  const address = workBase + '/threads/thread/' + row.id;
  const api = workApi(work);
  remote.f.advance(5000);
  const unknown = (await human(api.get(address))).body.work;
  assert.equal(unknown.outcome, 'outcome_unknown');
  assert.equal(unknown.outcome_unknown_age_ms, 5000);
  assert.equal(unknown.outcome_unknown_at, undefined);
  remote.f.advance(5000);
  remote.f.core.onEvent({
    incarnation_id: row.incarnation_id, type: 'result', user_message_uuids: [delivery.message_uuid],
    subtype: 'success', is_error: false, result_preview: '결과 도착',
  });
  const late = (await human(api.get(address))).body.work;
  assert.equal(late.outcome, 'completed');
  assert.equal(late.summary, '결과 도착');
});

test('round 4.3 late results reconcile a Claude delivery left unknown by child exit', async () => {
  const request = { directory: cwd, op: 'lookup', key: 'prompt-key' };
  for (const isError of [false, true]) {
    const delivery = {
      state: 'unknown', outcome: 'outcome_unknown', reason: 'child_exit',
      result_json: JSON.stringify({ is_error: isError, result_preview: 'done' }),
    };
    const lookup = async () => ({ host: 'running', result: delivery });
    const receipt = await managerHostCall({ lookup }, request);
    assert.equal(receipt.outcome, isError ? 'errored' : 'completed');
    assert.equal(receipt.summary, 'done');
    delivery.tainted = true;
    assert.equal((await managerHostCall({ lookup }, request)).outcome, 'outcome_unknown');
  }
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
  assert.equal((await work.execute('thread', row.id, work.review(row).approval, cookieActor)).work.stage, 'sending');
  assert.equal(work.list('thread')[0].stage, 'sending');
  assert.equal((await work.inspect('thread', row.id)).work.stage, 'delivered');
  await work.execute('thread', row.id, work.review(row).approval, cookieActor);
  const prompts = remote.f.core
    .snapshot(parent.session_id)
    .state.deliveries.filter((d) => d.kind === 'prompt');
  assert.equal(prompts.length, 2);
});
test('binding, incarnation, settings, archived thread and offline checks prevent wrong delivery', async (t) => {
  const { db, work, local, propose, start, turn } = setup(t);
  const row = await propose('p1');
  await assert.rejects(work.execute('thread', row.id, 'changed', cookieActor), { code: 'approval_stale' });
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
  await assert.rejects(work.execute('thread', another.id, work.review(another).approval, cookieActor), { code: 'node_offline' });
  db.prepare("UPDATE assistant_threads SET archived_at='now' WHERE id='thread'").run();
  await assert.rejects(work.execute('thread', another.id, work.review(another).approval, cookieActor), { code: 'thread_not_active' });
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
  await work.answer('thread', row.id, answer, cookieActor);
  await work.answer('thread', row.id, answer, cookieActor);
  await assert.rejects(work.answer('thread', row.id, { ...answer, answer: { '언어?': 'English' } }, cookieActor), {
    code: 'fingerprint_conflict',
  });
  assert.equal(local.f.adapter.log.decisions.length, 1);
  const next = { instruction: '후속 작업', request_id: 'request-12345678', target: work.review(row).followup_target };
  const follow = await work.followup('thread', row.id, next, cookieActor);
  assert.equal((await work.followup('thread', row.id, next, cookieActor)).work.id, follow.work.id);
  await assert.rejects(work.followup('thread', row.id, { ...next, instruction: '다른 지시' }, cookieActor), {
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
  test(delegate ? 'assistant proposal never submits a prompt despite legacy delegate:true' : 'active model work proposal through API, delegate=false', async (t) => {
    const fx = appFixture(t),
      proc = serviceFixture(t),
      managed = host(t);
    const promptSubmissions = [];
    const app = fx.app({
      managerWorkEnabled: true,
      ownedSessionService: {
        ...managed.service, shutdown: async () => {},
        submit: (command) => {
          if (command.kind === 'prompt') promptSubmissions.push(command);
          return managed.service.submit(command);
        },
      },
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
    const human = (call) => call.set('Cookie', COOKIE).set('Origin', 'http://localhost');
    const message = await human(api.post('/api/session-hub/chat/message')).send({
      thread_id: thread,
      request_id: 'delegate-test',
      text: '이 프로젝트에 작업을 맡겨',
      delegate,
    });
    assert.equal(message.status, 200);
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
    assert.equal(promptSubmissions.length, 0);
    assert.equal(sent.body.stage, 'proposed');
    assert.equal(managed.f.adapter.log.received.length, 0);
    const inventory = await human(api.get(base + '/projects/' + project.id + '/sessions'));
    assert.equal(inventory.status, 200);
    const query = new URLSearchParams({ incarnation, binding: inventory.body.binding });
    const address = base + '/projects/' + project.id + '/sessions/' + session;
    const conversation = await human(api.get(address + '/conversation?' + query));
    assert.equal(conversation.status, 200);
    assert.equal(conversation.body.prompts.length, 0);
    if (delegate) {
      const { body } = await human(api.get(base + '/threads/' + thread));
      assert.equal(body.work.find((card) => card.id === sent.body.id)?.original_request, '이 프로젝트에 작업을 맡겨');
    }
  });

test('a saved proposal older than the host key window can still start exactly once', async (t) => {
  const { local, work, db, propose } = setup(t);
  const row = await propose('p1');
  local.f.advance(3 * 86400000);
  const preview = await work.preview('thread', row.id);
  const settingsPreview = local.service.settingsPreview;
  local.service.settingsPreview = async (directory) => ({
    ...await settingsPreview(directory), warnings: ['permission_request_hook'],
  });
  await assert.rejects(work.execute('thread', row.id, preview.confirmation, cookieActor), { code: 'approval_stale' });
  assert.equal(local.f.adapter.log.starts.length, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM manager_work_approvals').get().n, 0);
  local.service.settingsPreview = settingsPreview;
  const calls = await Promise.all([
    work.execute('thread', row.id, preview.confirmation, cookieActor),
    work.execute('thread', row.id, preview.confirmation, cookieActor),
  ]);
  assert.deepEqual(
    calls.map((r) => r.work.stage),
    ['delivered', 'delivered']
  );
  assert.equal(local.f.adapter.log.starts.length, 1);
  assert.equal(local.f.adapter.log.received.length, 1);
  const approval = db.prepare('SELECT * FROM manager_work_approvals WHERE work_id=?').get(row.id);
  assert.match(approval.settings_hash, /^[a-f0-9]{64}$/);
  assert.equal(approval.version_hash, preview.confirmation);
  assert.equal(approval.session_id, calls[0].work.session_id);
  assert.equal(approval.incarnation_id, calls[0].work.incarnation_id);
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
  const identities = new Map();
  const identityProbe = {
    readStartTime: (pid) => ({ status: 'ok', startedAt: identities.get(pid) }),
    check: (pid, startedAt) => identities.get(pid) === startedAt ? 'match' : 'mismatch_confirmed',
  };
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
      child.pid = 80000 + calls.length;
      const pid = child.pid;
      identities.set(pid, randomUUID());
      const exited = () => identities.delete(pid);
      child.once('exit', exited);
      child.once('close', exited);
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
  return { launch, calls, identityProbe };
}

test('Claude and Codex proposals in the same folder stay distinct and Codex follow-ups resume only the recorded thread', async (t) => {
  const cli = syntheticCodex(t);
  const { work, local, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const a = await propose('p2'),
    b = await propose('p2', { provider: 'codex' });
  assert.notEqual(a.id, b.id);
  assert.equal(b.provider, 'codex');
  assert.equal(a.provider, 'claude');
  const preview = await work.preview('thread', b.id);
  assert.equal(preview.settings.provider, 'codex');
  assert.equal(preview.settings.sandbox, 'workspace-write');
  const first = (await work.execute('thread', b.id, preview.confirmation, cookieActor)).work;
  assert.equal(first.stage, 'delivered');
  assert.match(first.session_id, /^cx_/);
  assert.equal(cli.calls.length, 1);
  assert.equal(cli.calls[0].node, 'remote');
  assert.equal(cli.calls[0].directory, cwd);
  assert.equal(cli.calls[0].input.join(''), '독립 작업');
  assert.ok(!cli.calls[0].args.includes('--dangerously-bypass-approvals-and-sandbox'));
  await work.execute('thread', b.id, preview.confirmation, cookieActor);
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
  await work.directFollowup('thread', 'p2', scope, next, cookieActor);
  await work.directFollowup('thread', 'p2', scope, next, cookieActor);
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
    { work, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const row = await propose('p1', { provider: 'codex' }),
    preview = await work.preview('thread', row.id);
  const { work: started } = await work.execute('thread', row.id, preview.confirmation, cookieActor);
  cli.calls[0].child.emit('close', 255);
  const info = await work.inspect('thread', row.id);
  assert.equal(info.work.outcome, 'outcome_unknown');
  assert.equal(info.work.summary, null);
  assert.equal((await work.conversation('thread', row.id)).can_send, false);
  const follow = await work.followup('thread', row.id, {
    instruction: 'next',
    request_id: 'same-target-followup',
    target: work.review(started).followup_target,
  }, cookieActor);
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
    }, cookieActor),
    { code: 'approval_stale' }
  );
});

test('Codex-only SSH projects work without a Claude bridge', async (t) => {
  const cli = syntheticCodex(t);
  const { work, propose } = setup(t, { peers: {}, codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  assert.deepEqual(work.targets().find((p) => p.project === 'p2').providers, ['codex']);
  assert.deepEqual((await work.sessions('p2')).sessions, []);
  await assert.rejects(propose('p2', { provider: 'claude' }), {
    code: 'project_unavailable',
  });
  const row = await propose('p2', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  await work.execute('thread', row.id, preview.confirmation, cookieActor);
  cli.calls[0].complete('OCR 완료');
  assert.equal((await work.inspect('thread', row.id)).work.summary, 'OCR 완료');
});

test('an unexpected Codex resume thread never supplies a result for the original session', async (t) => {
  const cli = syntheticCodex(t);
  const { work, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const row = await propose('p1', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  const { work: started } = await work.execute('thread', row.id, preview.confirmation, cookieActor);
  cli.calls[0].complete('원래 대화');
  const next = await work.followup('thread', row.id, {
    request_id: 'follow-wrong-uuid', instruction: '후속 지시', target: work.review(started).followup_target,
  }, cookieActor);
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

const workBase = '/api/session-hub/work';
function workApi(work) {
  const app = require('express')();
  app.use(createAuthMiddleware({ token: TOKEN }));
  app.use(workBase, createManagerWorkRouter({ work }));
  return request(app);
}
const human = (call) => call.set('Cookie', COOKIE).set('Origin', 'http://localhost');

test('B1 work resolution after shutdown unblocks the recorded Codex thread and persists without replay', async (t) => {
  const cli = syntheticCodex(t);
  const { work, openWork, db, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const row = await propose('p2', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  const { work: started } = await work.execute('thread', row.id, preview.confirmation, cookieActor);
  const first = cli.calls[0];
  first.child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: first.thread }) + '\n');
  work.shutdown();

  const recovered = openWork();
  const api = workApi(recovered);
  const address = workBase + '/threads/thread/' + row.id;
  assert.equal((await human(api.get(address))).body.work.outcome, 'outcome_unknown');
  const history = await human(api.get(address + '/conversation'));
  assert.equal(history.body.can_send, false);
  assert.equal((await api.post(address + '/resolve').set('Authorization', 'Bearer ' + TOKEN).send({})).status, 403);
  assert.equal((await api.post(address + '/resolve').set('Cookie', COOKIE).set('Origin', 'http://other').send({})).status, 403);
  const resolved = await human(api.post(address + '/resolve')).send({
    actor: 'forged', resolved_by: 'forged', remote_stopped_confirmed: true,
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.work.outcome, 'outcome_resolved');
  const audit = db.prepare('SELECT state, resolved_at, resolved_by, owner_pid, owner_boot_id FROM manager_codex_turns').get();
  assert.equal(audit.state, 'uncertain');
  assert.ok(audit.resolved_at > 0);
  assert.ok(audit.resolved_by && audit.resolved_by !== 'forged');
  assert.equal(audit.owner_pid, process.pid);
  assert.match(audit.owner_boot_id, /^[a-f\d-]{36}$/);
  assert.equal(cli.calls.length, 1);

  recovered.shutdown();
  const reopened = openWork();
  assert.equal(reopened.list('thread').find((item) => item.id === row.id).outcome, 'outcome_resolved');
  const conversation = await reopened.conversation('thread', row.id);
  assert.equal(conversation.can_send, true);
  assert.ok(conversation.events.some((event) => event.text === '결과 불명 — 사람이 종료 처리'));
  await reopened.followup('thread', started.id, {
    instruction: '다음 지시', request_id: 'after-resolve-001', target: reopened.review(started).followup_target,
  }, cookieActor);
  assert.equal(cli.calls.length, 2);
  assert.equal(cli.calls[1].thread, first.thread);
  assert.ok(cli.calls[1].args.includes('resume'));
  reopened.shutdown();
});

test('B1 direct resolution rejects running and stale scopes, and ends a Codex session without a vendor thread', async (t) => {
  const cli = syntheticCodex(t);
  const { db, work, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const row = await propose('p1', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  const { work: started } = await work.execute('thread', row.id, preview.confirmation, cookieActor);
  const api = workApi(work);
  const id = started.session_id;
  const address = workBase + '/projects/p1/sessions/' + id;
  const workAddress = workBase + '/threads/thread/' + row.id;
  const query = new URLSearchParams({ binding: row.binding, incarnation: started.incarnation_id });
  const running = await human(api.post(workAddress + '/resolve')).send({});
  assert.equal(running.status, 409);
  assert.equal(running.body.error, 'turn_running');
  const { seq } = db.prepare('SELECT seq FROM manager_codex_turns WHERE session_id=?').get(id);
  const runningDirect = await human(api.post(address + '/resolve?' + query)).send({ seq });
  assert.equal(runningDirect.status, 409);
  assert.equal(runningDirect.body.error, 'turn_running');

  cli.calls[0].child.emit('close', 255);
  const conversation = await human(api.get(address + '/conversation?' + query));
  assert.ok(Number.isSafeInteger(conversation.body.resolvable_turn));
  const resolve = (scope, seq) => human(api.post(address + '/resolve?' + scope)).send({ seq });
  assert.equal((await resolve(new URLSearchParams({ ...Object.fromEntries(query), binding: 'stale' }), conversation.body.resolvable_turn)).body.error, 'project_binding_changed');
  assert.equal((await resolve(new URLSearchParams({ ...Object.fromEntries(query), incarnation: 'stale' }), conversation.body.resolvable_turn)).body.error, 'target_changed');
  assert.equal((await resolve(query, conversation.body.resolvable_turn + 1)).status, 409);
  assert.equal((await resolve(query, conversation.body.resolvable_turn)).status, 200);
  assert.equal((await resolve(query, conversation.body.resolvable_turn)).status, 409);
  assert.equal((await work.sessions('p1', 'codex')).sessions[0].state, 'closed');
  const ended = (await human(api.get(address + '/conversation?' + query))).body;
  assert.equal(ended.can_send, false);
  assert.equal(ended.send_reason, 'codex_thread_unavailable');
  assert.equal(ended.resolvable_turn, null);
  assert.equal(work.list('thread')[0].outcome, 'outcome_resolved');
  assert.equal(cli.calls.length, 1);
});

test('round 4.1 local resolution refuses a live identity and requires confirmation when the probe fails', async (t) => {
  const cli = syntheticCodex(t);
  const pid = 81234;
  const startedAt = 'test-start-identity';
  let identityStatus = 'match';
  const codexIdentityProbe = {
    readStartTime: (actualPid) => {
      assert.equal(actualPid, pid);
      return { status: 'ok', startedAt };
    },
    check: (actualPid, actualStart) => {
      assert.deepEqual([actualPid, actualStart], [pid, startedAt]);
      return identityStatus;
    },
  };
  const { db, work, openWork, propose } = setup(t, {
    codexIdentityProbe,
    codexLaunch: (input) => Object.assign(cli.launch(input), { pid }),
  });
  const row = await propose('p1', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  const { work: started } = await work.execute('thread', row.id, preview.confirmation, cookieActor);
  await work.shutdown();
  const recovered = openWork();
  const api = workApi(recovered);
  const query = new URLSearchParams({ binding: row.binding, incarnation: started.incarnation_id });
  const seq = (await recovered.conversation('thread', row.id)).resolvable_turn;
  const direct = (confirmed) => human(api.post(workBase + '/projects/p1/sessions/' + started.session_id + '/resolve?' + query))
    .send({ seq, local_stopped_confirmed: confirmed });
  const card = (confirmed) => human(api.post(workBase + '/threads/thread/' + row.id + '/resolve'))
    .send({ local_stopped_confirmed: confirmed });
  for (const resolve of [direct, card]) {
    const denied = await resolve(true);
    assert.equal(denied.status, 409);
    assert.equal(denied.body.error, 'turn_maybe_running');
    assert.equal(denied.body.local_confirmation_required, undefined);
  }
  assert.deepEqual(db.prepare('SELECT child_pid, child_started_at FROM manager_codex_turns').get(), {
    child_pid: pid, child_started_at: startedAt,
  });
  identityStatus = 'query_failed';
  for (const resolve of [direct, card]) {
    const denied = await resolve('true');
    assert.equal(denied.status, 409);
    assert.equal(denied.body.error, 'turn_maybe_running');
    assert.equal(denied.body.local_confirmation_required, true);
  }
  assert.equal((await direct(true)).status, 200);
});

test('round 4.1 shutdown waits for a killed local Codex child to exit', async (t) => {
  const cli = syntheticCodex(t);
  const { work, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const row = await propose('p1', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  await work.execute('thread', row.id, preview.confirmation, cookieActor);
  const { child } = cli.calls[0];
  let killed = false, settled = false;
  child.kill = () => { killed = true; };
  const stopped = Promise.resolve(work.shutdown()).then(() => { settled = true; });
  await new Promise(setImmediate);
  assert.equal(killed, true);
  assert.equal(settled, false);
  child.emit('exit', null, 'SIGTERM');
  await stopped;
  assert.equal(settled, true);
});

test('round 4.1 shutdown stops waiting after five seconds when a local child does not exit', async (t) => {
  const cli = syntheticCodex(t);
  const { work, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const row = await propose('p1', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  await work.execute('thread', row.id, preview.confirmation, cookieActor);
  cli.calls[0].child.kill = () => {};
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const stopped = work.shutdown().then(() => { settled = true; });
  t.mock.timers.tick(4999);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await stopped;
  assert.equal(settled, true);
});

test('round 4.1 migration 101 adds nullable child identity to a database at migration 100', (t) => {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'manager-migrations-'));
  const migrations = path.join(__dirname, '../db/migrations');
  const database = createDatabase(':memory:');
  t.after(() => { database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const file of fs.readdirSync(migrations).filter((name) => /^\d+_.+\.sql$/.test(name) && Number(name.split('_')[0]) <= 100)) {
    fs.symlinkSync(path.join(migrations, file), path.join(dir, file));
  }
  database.migrate(dir);
  const { db } = database;
  assert.equal(db.prepare('SELECT max(version) AS version FROM schema_version').get().version, 100);
  db.prepare(`INSERT INTO manager_codex_sessions
    (id,incarnation,binding,directory,start_key,created_at) VALUES('cx_old','old','binding',?,'start-old',1)`).run(cwd);
  db.prepare(`INSERT INTO manager_codex_turns(request_key,session_id,instruction,state,owner_pid,created_at)
    VALUES('old-turn','cx_old','work','uncertain',1,1)`).run();
  database.migrate();
  assert.deepEqual(db.prepare('SELECT state, child_pid, child_started_at FROM manager_codex_turns').get(),
    { state: 'uncertain', child_pid: null, child_started_at: null });
});

test('review 3 both SSH Codex resolution routes require a boolean remote stop confirmation', async (t) => {
  const cli = syntheticCodex(t);
  const { work, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const api = workApi(work);
  for (const direct of [false, true]) {
    const row = await propose('p2', { provider: 'codex', instruction: direct ? 'direct' : 'card' });
    const preview = await work.preview('thread', row.id);
    const { work: started } = await work.execute('thread', row.id, preview.confirmation, cookieActor);
    cli.calls.at(-1).child.emit('close', 255);
    const scope = new URLSearchParams({ binding: row.binding, incarnation: started.incarnation_id });
    const address = direct ? workBase + '/projects/p2/sessions/' + started.session_id
      : workBase + '/threads/thread/' + row.id;
    const path = address + '/resolve' + (direct ? '?' + scope : '');
    const result = await work.conversation('thread', row.id);
    const body = direct ? { seq: result.resolvable_turn } : {};
    for (const flag of [undefined, false, 'true']) {
      const denied = await human(api.post(path)).send({ ...body, remote_stopped_confirmed: flag });
      assert.equal(denied.status, 409);
      assert.equal(denied.body.error, 'remote_confirmation_required');
    }
    assert.equal((await human(api.post(path)).send({ ...body, remote_stopped_confirmed: true })).status, 200);
  }
});

test('review 4 an archived work card can resolve its uncertain Codex turn', async (t) => {
  const cli = syntheticCodex(t);
  const { db, work, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const row = await propose('p1', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  await work.execute('thread', row.id, preview.confirmation, cookieActor);
  cli.calls[0].child.emit('close', 255);
  db.prepare("UPDATE assistant_threads SET archived_at='now' WHERE id='thread'").run();

  const api = workApi(work);
  const path = workBase + '/threads/thread/' + row.id;
  assert.equal((await human(api.post(path + '/send')).send({})).body.error, 'thread_not_active');
  const resolved = await human(api.post(path + '/resolve')).send({});
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.work.outcome, 'outcome_resolved');
});

test('review 4 direct resolution and follow-up find an older Codex session outside the recent 50', async (t) => {
  const cli = syntheticCodex(t);
  const { db, work, propose } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const row = await propose('p1', { provider: 'codex' });
  const preview = await work.preview('thread', row.id);
  const { work: started } = await work.execute('thread', row.id, preview.confirmation, cookieActor);
  cli.calls[0].child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: cli.calls[0].thread }) + '\n');
  cli.calls[0].child.emit('close', 255);
  const seq = (await work.conversation('thread', row.id)).resolvable_turn;
  const addSession = db.prepare(`INSERT INTO manager_codex_sessions
    (id,incarnation,binding,directory,start_key,created_at) VALUES(?,?,?,?,?,?)`);
  for (let i = 0; i < 50; i++) {
    addSession.run('cx_new-' + i, 'inc-' + i, row.binding, cwd, 'start-' + i, row.created_at + i + 1);
  }
  assert.ok(!(await work.sessions('p1', 'codex')).sessions.some((s) => s.session === started.session_id));
  const api = workApi(work);
  const query = new URLSearchParams({ binding: row.binding, incarnation: started.incarnation_id });
  const address = workBase + '/projects/p1/sessions/' + started.session_id;
  const result = await human(api.post(address + '/resolve?' + query)).send({ seq });
  assert.equal(result.status, 200);
  assert.equal((await human(api.get(address + '/conversation?' + query))).body.can_send, true);
  const next = await human(api.post(address + '/followup?' + query)).send({
    thread: 'thread', request_id: 'older-session-followup', instruction: '이어서 작업',
  });
  assert.equal(next.status, 200);
  assert.equal(next.body.work.stage, 'delivered');
  assert.equal(cli.calls.length, 2);
  assert.ok(cli.calls[1].args.includes('resume'));
  assert.equal(cli.calls[1].thread, cli.calls[0].thread);
  work.shutdown();
});

test('B1 startup recovers a legacy running turn even when its PID belongs to this process', async (t) => {
  const cli = syntheticCodex(t);
  const { db, openWork, work } = setup(t, { codexLaunch: cli.launch, codexIdentityProbe: cli.identityProbe });
  const { binding } = await work.sessions('p1', 'codex');
  db.prepare('INSERT INTO manager_codex_sessions(id,incarnation,binding,directory,start_key,created_at) VALUES(?,?,?,?,?,?)')
    .run('cx_legacy', 'legacy-inc', binding, cwd, 'legacy-start', 1);
  db.prepare("INSERT INTO manager_codex_turns(request_key,session_id,instruction,state,owner_pid,created_at) VALUES(?,?,?,'running',?,?)")
    .run('legacy-turn', 'cx_legacy', 'interrupted', process.pid, 1);
  const restarted = openWork();
  assert.equal((await restarted.sessions('p1', 'codex')).sessions[0].state, 'unknown');
  assert.equal(db.prepare("SELECT state FROM manager_codex_turns WHERE request_key='legacy-turn'").get().state, 'uncertain');
  db.prepare('INSERT INTO manager_codex_sessions(id,incarnation,binding,directory,start_key,created_at) VALUES(?,?,?,?,?,?)')
    .run('cx_other_boot', 'other-inc', binding, cwd, 'other-start', 2);
  db.prepare("INSERT INTO manager_codex_turns(request_key,session_id,instruction,state,owner_pid,owner_boot_id,created_at) VALUES(?,?,?,'running',?,?,?)")
    .run('other-turn', 'cx_other_boot', 'interrupted', process.pid, 'another-boot', 2);
  assert.equal((await openWork().sessions('p1', 'codex')).sessions[0].state, 'unknown');
  assert.equal(cli.calls.length, 0);
});

test('B2 reads bounded, redacted Claude event text locally and through the peer with conversation scope checks', async (t) => {
  const { work, local, remote, start, peer } = setup(t);
  const api = workApi(work);
  const chunks = [];
  const call = peer.managerWork;
  peer.managerWork = async (script, data) => {
    const result = await call(script, data);
    if (data.op === 'chunk') {
      assert.ok(Buffer.byteLength(JSON.stringify({ value: result })) < 256 * 1024);
      chunks.push(data.offset);
    }
    return result;
  };
  for (const [project, host] of [['p1', local], ['p2', remote]]) {
    const row = await start(project);
    const saved = (text, type = 'assistant') => {
      host.f.core.onEvent({ type: 'sdk_message', incarnation_id: row.incarnation_id, message: {
        type, message: { content: [{ type: 'text', text }] },
      } });
      return host.f.core.transcript(row.session_id).events[0].seq;
    };
    const content = '한' + '\n'.repeat(100000) + ' password="secret phrase with spaces" ' + '문자'.repeat(1000) + ' tail';
    const seq = saved(content);
    const large = saved('한'.repeat(90000));
    const short = saved('short');
    const address = workBase + '/threads/thread/' + row.id + '/conversation/events/';
    const result = await human(api.get(address + seq));
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.body.text).message.message.content[0].text,
      content.replace('password="secret phrase with spaces"', '[REDACTED]'));
    assert.ok(Buffer.byteLength(result.body.text) <= 256 * 1024);
    assert.equal((await human(api.get(address + large))).body.error, 'event_too_large');
    assert.equal((await human(api.get(address + short))).body.error, 'event_not_found');
    assert.equal((await human(api.get(address + 'invalid'))).status, 400);
    assert.equal((await api.get(address + seq).set('Authorization', 'Bearer ' + TOKEN)).status, 403);
    assert.equal((await human(api.get(address + seq)).set('Sec-Fetch-Site', 'cross-site')).status, 403);
    const direct = workBase + '/projects/' + project + '/sessions/' + row.session_id + '/conversation/events/' + seq;
    const scope = new URLSearchParams({ binding: row.binding, incarnation: row.incarnation_id });
    assert.equal((await human(api.get(direct + '?' + scope))).body.text, result.body.text);
    scope.set('incarnation', 'wrong');
    assert.equal((await human(api.get(direct + '?' + scope))).body.error, 'target_changed');
  }
  assert.ok(chunks.some((offset) => offset > 0));
});

test('review 1 redacts structured credentials in long tool inputs locally and through the peer', async (t) => {
  const { work, local, remote, start } = setup(t);
  const api = workApi(work);
  const note = '작업 기록'.repeat(1000);
  for (const [project, host] of [['p1', local], ['p2', remote]]) {
    const row = await start(project);
    host.f.core.onEvent({
      type: 'sdk_message', incarnation_id: row.incarnation_id, message: {
        type: 'assistant', message: { content: [{
          type: 'tool_use', name: 'tool', input: {
            password: 'hunter2-plain', pwd: 'green-cloud-79', API_key: 123, credentials: { account: 'plain' }, cookie: null,
            note, nested: [{ authorization: ['plain'], comment: 'password="secret words"' }],
          },
        }] },
      },
    });
    const [event] = host.f.core.transcript(row.session_id).events;
    assert.equal(event.truncated, true);
    const answer = await human(api.get(workBase + '/threads/thread/' + row.id + '/conversation/events/' + event.seq));
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body.text).message.message.content[0].input, {
      password: '[REDACTED]', pwd: '[REDACTED]', API_key: '[REDACTED]', credentials: '[REDACTED]', cookie: '[REDACTED]',
      note, nested: [{ authorization: '[REDACTED]', comment: '[REDACTED]' }],
    }, project);
  }
});

test('B2 full event strings use exactly shared redaction locally and through the peer', async (t) => {
  const { work, local, remote, start } = setup(t);
  const api = workApi(work);
  const strings = [
    '설정 파일 기록\n'.repeat(600),
    'password=[demo-secret]',
    'credential:\n  demo-yaml-value',
    'Authorization: Bearer x',
  ];
  for (const [project, host] of [['p1', local], ['p2', remote]]) {
    const row = await start(project);
    host.f.core.onEvent({ type: 'sdk_message', incarnation_id: row.incarnation_id, message: {
      type: 'user', message: { content: [{
        type: 'tool_result',
        content: strings.map((text) => ({ type: 'text', text })),
      }] },
    } });
    const [event] = host.f.core.transcript(row.session_id).events;
    assert.equal(event.truncated, true);
    const result = await human(api.get(workBase + '/threads/thread/' + row.id + '/conversation/events/' + event.seq));
    assert.equal(result.status, 200);
    const { content } = JSON.parse(result.body.text).message.message.content[0];
    for (const [index, text] of strings.entries()) {
      assert.equal(content[index].text, redactSecrets(text).text, project);
    }
  }
});

test('B2 rejects a truncated event from another incarnation in the same Claude session', async () => {
  const { managerHostCall } = require('../services/managerWorkHost');
  const service = {
    snapshot: async () => ({ host: 'running', state: {
      session: { id: 'session', cwd, state: 'active' },
      incarnations: [{ id: 'current' }, { id: 'old' }],
      current_incarnation_id: 'current',
    } }),
    transcript: async () => ({ host: 'running', events: [{ seq: 13, incarnation_id: 'current', truncated: true }] }),
    chunk: async () => assert.fail('must not read the other incarnation'),
  };
  await assert.rejects(managerHostCall(service, { op: 'chunk', directory: cwd, session: 'session', incarnation: 'old', seq: 13, offset: 0 }), {
    code: 'event_not_found',
  });
});

test('F1 retry after transport loss before acceptance delivers once with the original key', async (t) => {
  const { work, db, peer, remote, start } = setup(t);
  const parent = await start('p2');
  const { body: { work: card } } = await human(workApi(work).get(workBase + '/threads/thread/' + parent.id));
  assert.equal(card.project_id, parent.project_id);
  assert.equal(card.incarnation_id, parent.incarnation_id);
  const call = peer.managerWork;
  const submissions = [];
  const accepted = new Map();
  peer.managerWork = async (script, data) => {
    if (data.op !== 'prompt') return call(script, data);
    submissions.push({ key: data.key, instruction: data.instruction });
    if (submissions.length === 1) throw Error('SSH failed before the prompt reached the host');
    const result = await call(script, data);
    if (result.acceptance === 'accepted') {
      accepted.set(data.key, (accepted.get(data.key) || 0) + 1);
    }
    return result;
  };
  const body = { request_id: 'pending-retry-123', instruction: '한 번만 실행',
    target: work.review(parent).followup_target };
  const first = await work.followup('thread', parent.id, body, cookieActor);
  assert.equal(first.work.stage, 'sending');
  assert.equal(accepted.size, 0);
  assert.equal((await work.inspect('thread', first.work.id)).work.stage, 'sending');
  assert.equal(submissions.length, 1);
  await assert.rejects(work.followup('thread', parent.id, { ...body, instruction: '다른 지시' }, cookieActor), {
    code: 'request_conflict',
  });

  const retry = await work.followup('thread', parent.id, body, cookieActor);
  assert.equal(retry.work.id, first.work.id);
  assert.equal(db.prepare('SELECT actor FROM manager_work_approvals WHERE work_id=?').get(first.work.id).actor, cookieActor);
  assert.equal(retry.work.stage, 'delivered');
  const scope = { binding: parent.binding, session: parent.session_id, incarnation: parent.incarnation_id };
  assert.equal((await work.directFollowup('thread', 'p2', scope, body, cookieActor)).work.stage, 'delivered');
  assert.equal(submissions.length, 2);
  assert.equal(submissions[1].key, submissions[0].key);
  assert.ok(submissions.every(({ instruction }) => instruction === body.instruction));
  assert.deepEqual([...accepted], [[submissions[0].key, 1]]);
  const deliveries = remote.f.core.snapshot(parent.session_id).state.deliveries;
  assert.equal(deliveries.filter((delivery) => delivery.request_key === submissions[0].key).length, 1);
});

test('review 8 manager routes normalize SSH channel and timeout errors to host_unreachable', async (t) => {
  const { start, work, peer } = setup(t);
  const row = await start('p2');
  const api = workApi(work);
  const address = workBase + '/threads/thread/' + row.id;
  for (const code of ['SSH_TRANSPORT', 'ETIMEDOUT', 'ECONNRESET', 'MCP_WRAPPER_RUNTIME_UNAVAILABLE']) {
    peer.managerWork = async () => { throw Object.assign(new Error('peer failure'), { code, status: 504 }); };
    const response = await human(api.get(address));
    assert.equal(response.status, 503, code);
    assert.deepEqual(response.body, { error: 'host_unreachable', reason: 'host_unreachable' }, code);
  }
  peer.managerWork = async () => { throw Object.assign(new Error('invalid path'), { code: 'EXPOSED_ROOTS' }); };
  assert.equal((await human(api.get(address))).body.error, 'work_unavailable');
});

test('F4 accepts 8000 UTF-8 bytes even if escaping the instruction makes the JSON body larger', async (t) => {
  const { work, start } = setup(t);
  const parent = await start('p1');
  const address = workBase + '/threads/thread/' + parent.id + '/followup';
  const response = await human(workApi(work).post(address)).send({
    instruction: '\\'.repeat(2000) + '\u0001'.repeat(6000), request_id: 'byte-limit-12345',
    target: work.review(parent).followup_target,
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.work.instruction.length, 8000);
});

test('F7 a cordoned project cannot accept a new work proposal', async (t) => {
  const { db, work, propose } = setup(t);
  db.prepare("UPDATE nodes SET cordoned=1 WHERE id='remote'").run();
  assert.equal(work.targets().find((target) => target.project === 'p2').cordoned, true);
  await assert.rejects(propose('p2'), { code: 'node_cordoned' });
});

test('human send refuses missing and stale approval, then records and submits the exact approved draft', async (t) => {
  const { work, db, peer, propose, start } = setup(t);
  const parent = await start('p2');
  const row = await propose('p2', { session: parent.session_id, incarnation: parent.incarnation_id });
  const api = workApi(work);
  const address = workBase + '/threads/thread/' + row.id;
  const send = (body) => human(api.post(address + '/send')).send(body);
  const old = (await human(api.get(address))).body.work.approval;
  const missing = await send({});
  assert.equal(missing.status, 409);
  assert.equal(missing.body.error, 'approval_stale');
  const changedIncarnation = db.prepare('UPDATE manager_work SET incarnation_id=? WHERE id=?');
  changedIncarnation.run('different-incarnation', row.id);
  assert.equal((await send({ approval: old })).body.error, 'approval_stale');
  changedIncarnation.run(row.incarnation_id, row.id);

  const changedDirectory = db.prepare("UPDATE projects SET directory=? WHERE id='p2'");
  changedDirectory.run(path.dirname(cwd));
  assert.equal((await send({ approval: old })).body.error, 'approval_stale');
  changedDirectory.run(cwd);

  db.prepare('UPDATE manager_work SET instruction=? WHERE id=?').run('변경된 본문', row.id);
  const stale = await send({ approval: old });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'approval_stale');
  assert.equal(db.prepare('SELECT count(*) AS n FROM manager_work_approvals WHERE work_id=?').get(row.id).n, 0);
  const approval = (await human(api.get(address))).body.work.approval;
  assert.notEqual(approval, old);
  let submitted = 0;
  const call = peer.managerWork;
  peer.managerWork = async (script, data) => {
    if (data.op === 'prompt') {
      submitted++;
      const record = db.prepare('SELECT * FROM manager_work_approvals WHERE work_id=?').get(row.id);
      assert.equal(record.version_hash, approval);
      assert.equal(record.actor, 'cookie_operator');
      assert.ok(record.approved_at > 0);
      assert.equal(data.instruction, '변경된 본문');
      assert.equal(data.session, parent.session_id);
      assert.equal(data.incarnation, parent.incarnation_id);
    }
    return call(script, data);
  };
  assert.equal((await send({ approval, actor: 'claimed_actor' })).body.work.stage, 'delivered');
  assert.equal(submitted, 1);
});

test('same approval replays a lost send reply without a second host submission or approval', async (t) => {
  const { work, openWork, db, peer, propose, start } = setup(t);
  const parent = await start('p2');
  const row = await propose('p2', { session: parent.session_id, incarnation: parent.incarnation_id, instruction: '한 번만' });
  const address = workBase + '/threads/thread/' + row.id;
  const approval = (await human(workApi(work).get(address))).body.work.approval;
  const call = peer.managerWork;
  const submissions = [];
  peer.managerWork = async (script, data) => {
    if (data.op !== 'prompt') return call(script, data);
    submissions.push(data.key);
    const result = await call(script, data);
    if (submissions.length === 1) throw Error('reply lost');
    return result;
  };
  assert.equal((await human(workApi(work).post(address + '/send')).send({ approval })).body.work.stage, 'sending');
  const getApprovals = () => db.prepare('SELECT * FROM manager_work_approvals WHERE work_id=?').all(row.id);
  const initial = getApprovals();
  assert.equal(initial.length, 1);
  assert.equal(initial[0].version_hash, approval);
  assert.equal((await human(workApi(openWork()).post(address + '/send')).send({ approval })).body.work.stage, 'delivered');
  assert.deepEqual(getApprovals(), initial);
  assert.equal(submissions.length, 1);
});

test('direct human first prompt records cookie approval and preserves it on the same request key', async (t) => {
  const { work, db, local } = setup(t);
  const started = await local.service.submit({ kind: 'start', cwd, request_key: local.f.key() });
  const { session_id: session, incarnation_id: incarnation } = started.result;
  const { binding } = await work.sessions('p1');
  const query = new URLSearchParams({ binding, incarnation });
  const address = workBase + '/projects/p1/sessions/' + session + '/followup?' + query;
  const body = { thread: 'thread', request_id: 'direct-first-prompt', instruction: '첫 지시', actor: 'spoof' };
  const api = workApi(work);
  const first = await human(api.post(address)).send(body);
  assert.equal(first.body.work.stage, 'delivered');
  const getApprovals = () => db.prepare('SELECT * FROM manager_work_approvals WHERE work_id=?').all(first.body.work.id);
  const approval = getApprovals();
  assert.equal(approval.length, 1);
  assert.equal(approval[0].actor, 'cookie_operator');
  assert.equal(approval[0].session_id, session);
  assert.equal(approval[0].incarnation_id, incarnation);
  assert.equal((await human(api.post(address)).send(body)).body.work.id, first.body.work.id);
  assert.deepEqual(getApprovals(), approval);
  db.prepare('DELETE FROM manager_work_approvals WHERE work_id=?').run(first.body.work.id);
  assert.equal((await human(api.post(address)).send(body)).body.work.id, first.body.work.id);
  assert.deepEqual(getApprovals(), []);
  assert.equal(local.f.adapter.log.received.length, 1);
});

test('MCP and the manager prompt limit the assistant to drafts approved by a human on the work card', async () => {
  const { dispatch } = require('../../scripts/session-hub-mcp.cjs');
  const { sessionHubPrompt, sessionHubPromptVersion } = require('../services/sessionHubPrompt');
  const tools = await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { managerWork: true });
  const description = tools.result.tools.find(({ name }) => name === 'propose_work').description;
  assert.match(description, /draft.*human.*approv/i);
  assert.doesNotMatch(description, /may send|delegated turns/i);
  assert.match(sessionHubPrompt(false, true), /비서는 .*초안.*작성.*직접 보내지 않는다/);
  assert.match(sessionHubPrompt(false, true), /사람이 작업 카드에서 .*승인/);
  assert.notEqual(sessionHubPromptVersion(false, true), 'c1-pa-pr-m-3-work1');
});

test('legacy retries require fresh approval before first delivery and only reconcile existing receipts', async t => {
  const { work, db, peer, start } = setup(t);
  const parent = await start('p2');
  const scope = { binding: parent.binding, session: parent.session_id, incarnation: parent.incarnation_id };
  const call = peer.managerWork;
  const submissions = [];
  peer.managerWork = async (script, data) => {
    if (data.op !== 'prompt') return call(script, data);
    submissions.push(data);
    if (submissions.length === 1) throw Error('request lost before the host');
    const result = await call(script, data);
    if (submissions.length === 3) throw Error('reply lost after the host accepted');
    return result;
  };
  const body = { request_id: 'legacy-no-receipt', instruction: '첫 번째', target: work.review(parent).followup_target };
  const first = (await work.followup('thread', parent.id, body, cookieActor)).work;
  assert.equal(first.stage, 'sending');
  const approvalRecord = db.prepare('SELECT * FROM manager_work_approvals WHERE work_id=?');
  const dropApproval = db.prepare('DELETE FROM manager_work_approvals WHERE work_id=?');
  dropApproval.run(first.id);

  const api = workApi(work);
  const send = (row, data) => human(api.post(workBase + '/threads/thread/' + row.id + '/send')).send(data);
  const approval = work.review(first).approval;
  const rejected = await send(first, { approval });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error, 'approval_required');
  await assert.rejects(work.directFollowup('thread', 'p2', scope, body, cookieActor), { code: 'approval_required' });
  assert.equal(submissions.length, 1);
  assert.equal(approvalRecord.get(first.id), undefined);

  assert.equal((await send(first, { approval, approve: true })).body.work.stage, 'delivered');
  assert.equal(approvalRecord.get(first.id).version_hash, approval);
  assert.equal(submissions[1].key, submissions[0].key);
  assert.equal(submissions[1].instruction, body.instruction);

  const acknowledged = (await work.followup('thread', parent.id, {
    ...body, request_id: 'legacy-with-receipt', instruction: '두 번째',
  }, cookieActor)).work;
  assert.equal(acknowledged.stage, 'sending');
  dropApproval.run(acknowledged.id);
  const replay = await send(acknowledged, { approval: work.review(acknowledged).approval });
  assert.equal(replay.body.work.stage, 'delivered');
  assert.equal(approvalRecord.get(acknowledged.id), undefined);
  assert.equal(submissions.length, 3);
});

test('work card allow, deny and question answers are recorded before host submission and retain their identity on replay', async t => {
  const { work, db, local, start } = setup(t);
  const row = await start('p1');
  const seen = [];
  const submit = local.service.submit;
  local.service.submit = command => {
    if (['tool_decision', 'question_answer'].includes(command.kind)) {
      const record = db.prepare('SELECT * FROM manager_work_decisions WHERE request_key=?').get(command.request_key);
      seen.push({ command, record });
    }
    return submit(command);
  };
  const api = workApi(work);
  const endpoint = workBase + '/threads/thread/' + row.id + '/answer';
  const send = body => human(api.post(endpoint)).send({ ...body, actor: 'claimed_actor' });
  const decisions = [
    { question: 'question', answer: { '언어?': '한국어', '형식?': '문서' }, tool: 'AskUserQuestion',
      input: { questions: [
        { question: '언어?', options: [{ label: '한국어' }] },
        { question: '형식?', options: [{ label: '문서' }] },
      ] } },
    { question: 'allow', behavior: 'allow', tool: 'Bash', input: {} },
    { question: 'deny', behavior: 'deny', tool: 'Bash', input: {} },
  ];
  for (const { question, tool, input, ...decision } of decisions) {
    local.f.adapter.toolRequest(row.incarnation_id, question, tool, input);
    await local.f.settle();
    const body = { question, ...decision };
    assert.equal((await api.post(endpoint).set('Authorization', 'Bearer ' + TOKEN).send(body)).status, 403);
    assert.equal((await send(body)).status, 200);
    const first = seen.at(-1);
    assert.ok(first?.record);
    assert.equal(first.record.work_id, row.id);
    assert.equal(first.record.session_id, row.session_id);
    assert.equal(first.record.incarnation_id, row.incarnation_id);
    assert.equal(first.record.tool_request_id, question);
    assert.equal(first.record.actor, cookieActor);
    assert.equal(first.record.decided_at, local.f.time);
    assert.deepEqual(JSON.parse(first.record.decision_json), decision);
    assert.deepEqual(first.command.body, decision);

    local.f.advance(1000);
    const replay = decision.answer ? { question, answer: { '형식?': '문서', '언어?': '한국어' } } : body;
    assert.equal((await send(replay)).status, 200);
    assert.deepEqual(seen.at(-1).record, first.record);
  }
  const sent = seen.length;
  const conflict = await send({ question: 'allow', behavior: 'deny' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'fingerprint_conflict');
  assert.equal(seen.length, sent);
  assert.equal(local.f.adapter.log.decisions.length, decisions.length);
  assert.equal(db.prepare('SELECT count(*) AS n FROM manager_work_decisions').get().n, decisions.length);
});
