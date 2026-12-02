'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { createInflight } = require('../services/inflight');
const { createDatabase } = require('../db/database');
const { createManagerWork } = require('../services/managerWork');
const { createManagerCodexHost } = require('../services/managerCodexHost');
const { createOwnedSessionService } = require('../services/ownedSessionService');
const { createSnapshotRefreshService } = require('../services/snapshotRefreshService');
const { fixture, COOKIE, request } = require('./helpers/session-hub-fixture.cjs');
const { serviceFixture, until } = require('./helpers/session-hub-service-fixture.cjs');
const { setup: answerFixture } = require('./helpers/answer-query-fixture.cjs');
const { testDirectory, controlRequest, health, startApp } = require('./fixtures/zero-downtime');
const restartingBody = { error: 'restarting', reason: 'restarting' };

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
  });
}

test('C1 registers before start, message and stop await and holds a receipt through terminal storage', async t => {
  const inflight = createInflight();
  const hub = serviceFixture(t, { inflight });
  const starting = hub.service.start();
  assert.equal(inflight.counts().c1, 1);
  await starting;
  assert.equal(inflight.counts().c1, 0);
  hub.init();
  const sending = hub.service.message({
    thread_id: hub.service.state().thread_id, request_id: 'handover', text: 'task',
  });
  assert.equal(inflight.counts().c1, 1);
  await sending;
  assert.equal(inflight.counts().c1, 1);
  hub.event({ type: 'result', usage: {} });
  await until(() => inflight.counts().c1 === 0);
  const stopping = hub.service.stop();
  assert.equal(inflight.counts().c1, 1);
  await stopping;
  assert.equal(inflight.counts().c1, 0);
});

function managerDatabase(t) {
  const database = createDatabase(':memory:');
  t.after(database.close);
  database.migrate();
  const { db } = database;
  db.exec(`
    INSERT INTO assistant_threads(id,title,created_at) VALUES ('thread','Manager','now');
    INSERT OR REPLACE INTO assistant_active_thread VALUES(1,'thread');
    INSERT INTO nodes(id,name,kind,ssh_user,ssh_host,exposed_roots,reachable)
      VALUES ('remote','remote','ssh','user','remote','[]',1);
    INSERT INTO projects(id,name,directory,node_id) VALUES ('p','Project','/work','remote');
  `);
  return db;
}

test('manager work registers before awaiting a peer and releases after storing the proposal', async t => {
  const inflight = createInflight();
  const db = managerDatabase(t);
  let withinRoots = async dir => dir;
  const work = createManagerWork({ db, inflight, peers: { remote: '/peer.cjs' },
    nodeService: { pickExecutor: () => ({
      assertWithinRoots: dir => withinRoots(dir), managerWork: async () => [],
    }) },
  });
  const { binding } = await work.sessions('p', 'claude');
  const gate = Promise.withResolvers();
  withinRoots = () => {
    assert.equal(inflight.counts().work, 1);
    return gate.promise;
  };
  const pending = work.propose({ thread_id: 'thread', turn_id: 'turn' },
    { project: 'p', instruction: 'task' }, () => {}, binding);
  assert.equal(inflight.counts().work, 1);
  gate.resolve('/work');
  const row = await pending;
  assert.equal(db.prepare('SELECT stage FROM manager_work WHERE id=?').get(row.id).stage, 'proposed');
  assert.equal(inflight.counts().work, 0);
});

test('an unsupported remote operation returns peer_outdated and preserves the proposal', async t => {
  const express = require('express');
  const { createManagerWorkRouter } = require('../routes/managerWork');
  const db = managerDatabase(t);
  const keys = [];
  const work = createManagerWork({ db, peers: { remote: '/peer.cjs' },
    nodeService: { pickExecutor: () => ({
      assertWithinRoots: async dir => dir,
      managerWork: async (peer, command) => {
        if (command.op === 'sessions') return [];
        if (command.op === 'preview') return { ok: true };
        assert.equal(command.op, 'start');
        keys.push(command.key);
        throw Object.assign(new Error('invalid_operation'), { code: 'invalid_operation' });
      },
    }) },
  });
  const { binding } = await work.sessions('p', 'claude');
  const row = await work.propose({ thread_id: 'thread', turn_id: 'turn' },
    { project: 'p', instruction: 'task' }, () => {}, binding);
  const { confirmation } = await work.preview('thread', row.id);
  const app = express();
  app.use((req, res, next) => { req.auth = { method: 'cookie' }; next(); });
  app.use(createManagerWorkRouter({ work }));
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request(app).post('/threads/thread/' + row.id + '/send')
      .set('Origin', 'http://localhost').send({ confirmation });
    assert.equal(response.status, 501);
    assert.deepEqual(response.body, { error: 'peer_outdated' });
    assert.equal(work.list('thread')[0].stage, 'proposed');
  }
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

test('Codex tracks the durable reservation before awaiting spawn until terminal persistence', async t => {
  const inflight = createInflight();
  const database = createDatabase(':memory:');
  t.after(database.close);
  database.migrate();
  const { db } = database;
  const gate = Promise.withResolvers();
  const codex = createManagerCodexHost({ db, inflight, nodeService: { pickExecutor() {} },
    launch() {
      assert.equal(inflight.counts().codex_turn, 1);
      assert.equal(db.prepare('SELECT state FROM manager_codex_turns WHERE request_key=?').get('turn').state, 'running');
      return gate.promise;
    },
  });
  const endpoint = { p: { node: 'remote' }, binding: 'binding', directory: '/work' };
  const { result: { session, incarnation } } = await codex.call(endpoint, { op: 'start', key: 'start' });
  const pending = codex.call(endpoint, { op: 'prompt', key: 'turn', instruction: 'task', session, incarnation });
  assert.equal(inflight.counts().codex_turn, 1);
  const child = fakeChild();
  gate.resolve(child);
  await pending;
  assert.equal(inflight.counts().codex_turn, 1);
  child.stdout.write('{"type":"thread.started","thread_id":"12a73a58-e69c-43cd-be31-d33176e2f634"}\n{"type":"turn.completed"}\n');
  child.emit('close', 0);
  assert.equal(db.prepare('SELECT state FROM manager_codex_turns WHERE request_key=?').get('turn').state, 'completed');
  assert.equal(inflight.counts().codex_turn, 0);
  await codex.shutdown();
});

test('owned tracks before host connect and waits for its receipt', async t => {
  const inflight = createInflight();
  const connecting = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const service = createOwnedSessionService({ runtimeDir: testDirectory(t), inflight,
    createClient: () => ({
      connect() { assert.equal(inflight.counts().owned, 1); return connecting.promise; },
      submit() { assert.equal(inflight.counts().owned, 1); return receipt.promise; },
      close() {},
    }),
  });
  t.after(() => service.shutdown());
  const pending = service.submit({ kind: 'start', request_key: `rk_${Date.now()}_${'a'.repeat(32)}`,
    cwd: process.cwd(), confirmed_settings: true });
  assert.equal(inflight.counts().owned, 1);
  connecting.resolve();
  receipt.resolve({ state: 'accepted' });
  assert.equal((await pending).acceptance, 'accepted');
  assert.equal(inflight.counts().owned, 0);
});

test('an owned read admitted before drain can launch the host and tracks startup until ready', async t => {
  const inflight = createInflight();
  const runtimeDir = testDirectory(t);
  fs.writeFileSync(path.join(runtimeDir, 'host.db'), 'history');
  const connecting = Promise.withResolvers();
  const starting = Promise.withResolvers();
  const launched = Promise.withResolvers();
  let draining = false;
  let online = false;
  const service = createOwnedSessionService({ runtimeDir, inflight,
    deployControl: { acceptsWork: () => !draining },
    diagnose: () => ({ held: false }),
    createClient: () => ({
      connect: () => online ? Promise.resolve() : connecting.promise,
      list: async () => ({ sessions: [] }), close() {},
    }),
    async ensureHost() {
      launched.resolve();
      await starting.promise;
      online = true;
      return { close() {} };
    },
  });
  t.after(async () => { starting.resolve(); await service.shutdown(); });
  const reading = service.list();
  assert.equal(inflight.counts().owned, 1);
  draining = true;
  connecting.reject(new Error('offline'));
  await launched.promise;
  assert.equal(inflight.counts().owned, 2);
  starting.resolve();
  assert.equal((await reading).host, 'running');
  assert.equal(inflight.counts().owned, 0);
});

test('snapshot refresh tracks its task before spawn and releases after storing the result', async t => {
  const inflight = createInflight();
  const fx = fixture(t);
  const child = fakeChild();
  const spawned = Promise.withResolvers();
  const service = createSnapshotRefreshService({ inflight, observeState: fx.state,
    env: { PALANTIR_SNAPSHOT_REFRESH_MS: '0',
      PALANTIR_SNAPSHOT_TARGETS: '[{"name":"alpha","machineId":"alpha","kind":"local"}]' },
    scriptPath: path.join(__dirname, 'fixtures/bin/fake-snapshot-refresh.cjs'),
    spawn() { assert.equal(inflight.counts().snapshot, 1); spawned.resolve(); return child; },
  });
  t.after(() => service.shutdown());
  service.refresh();
  assert.equal(inflight.counts().snapshot, 1);
  await spawned.promise;
  assert.equal(inflight.counts().snapshot, 1);
  child.emit('exit', 7);
  child.emit('close', 7);
  await service.settled();
  assert.equal(service.state().targets[0].last_result.status_code, 7);
  assert.equal(inflight.counts().snapshot, 0);
});

test('answer query tracks before spawn while independent of the requesting connection', async t => {
  const inflight = createInflight();
  const child = fakeChild();
  const spawned = Promise.withResolvers();
  const fx = answerFixture(t, 'ok', {
    inflight, spawn() { assert.equal(inflight.counts().answer, 1); spawned.resolve(); return child; },
  });
  const pending = fx.service.query(fx.query());
  assert.equal(inflight.counts().answer, 1);
  await spawned.promise;
  assert.equal(inflight.counts().answer, 1);
  child.emit('exit', 7);
  child.emit('close', 7);
  assert.equal((await pending).reason, 'exec_failed');
  assert.equal(inflight.counts().answer, 0);
});

test('HTTP tracks until finish or abort and excludes all three SSE paths', () => {
  const inflight = createInflight();
  let calls = 0;
  for (const url of ['/api/events', '/api/session-hub/chat/stream', '/api/owned-sessions/stream']) {
    inflight.http({ path: url, method: 'GET' }, new EventEmitter(), () => calls++);
    assert.equal(inflight.counts().http, 0);
  }
  for (const finished of [true, false]) {
    const response = new EventEmitter();
    inflight.http({ path: '/api/health', method: 'GET' }, response, () => calls++);
    assert.equal(inflight.counts().http, 1);
    if (finished) { response.writableFinished = true; response.emit('finish'); }
    response.emit('close');
    assert.equal(inflight.counts().http, 0);
  }
  assert.equal(calls, 5);
  assert.equal(inflight.aborted(), 1);
});

async function controlledApp(t, extra = {}, { waitReady = true } = {}) {
  const fx = fixture(t);
  const socketPath = path.join(testDirectory(t), 'control.sock');
  const app = fx.app({ controlSocket: socketPath, ...extra });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { app.deployControl.close(); server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  await app.deployControl.listen(server, app.deployStatusInfo);
  const control = (cmd, fields) => controlRequest(socketPath, cmd, fields);
  if (waitReady) await until(() => app.deployControl.isReady());
  return { app, server, control, port: server.address().port };
}

test('held and draining gate work while an authenticated active C1 turn can continue', async t => {
  const c1 = serviceFixture(t);
  const cwd = fs.realpathSync(process.cwd());
  const target = { id: 'managed', cwd, state: 'active', incarnation: { id: 'incarnation', state: 'alive' } };
  const delivered = [];
  const { app, port, control } = await controlledApp(t, {
    managerWorkEnabled: true, sessionHubServiceOptions: { ...c1.options, store: undefined },
    ownedSessionService: {
      list: async () => ({ host: 'running', sessions: [target] }),
      snapshot: async () => ({ host: 'running', state: {
        session: target, current_incarnation_id: target.incarnation.id, incarnations: [target.incarnation],
      } }),
      submit: async data => {
        delivered.push(data);
        return { acceptance: 'accepted', result: { state: 'written', session_id: target.id, incarnation_id: target.incarnation.id } };
      },
      shutdown: async () => {},
    },
  });
  const project = app.services.projectService.createProject({ name: 'managed', directory: cwd });
  const status = await control('status');
  assert.equal(status.state, 'held');
  assert.deepEqual(await control('admit', { deployId: 'test', bootId: 'wrong' }),
    { ok: false, error: 'boot_mismatch' });
  assert.equal((await health(port)).control, 'held');
  const expectGated = async () => {
    for (const url of ['/api/session-hub/chat/start', '/api/session-hub/chat/message',
      '/api/session-hub/chat/stop', '/api/owned-sessions/start', '/api/session-hub/snapshots/refresh',
      '/api/session-hub/work/threads/thread/id/send']) {
      const res = await request(app).post(url).set('Cookie', COOKIE).set('Origin', 'http://localhost').send({});
      assert.equal(res.status, 503, url);
      assert.deepEqual(res.body, restartingBody);
    }
    const answer = await request(app).get('/api/observe/answers').set('Cookie', COOKIE);
    assert.equal(answer.status, 503);
    assert.deepEqual(answer.body, restartingBody);
    const inspect = await request(app).get('/api/session-hub/work/threads/thread/id').set('Cookie', COOKIE);
    assert.equal(inspect.status, 503);
    assert.deepEqual(inspect.body, restartingBody);
    for (const [method, url] of [
      ['post', '/api/manager/start'], ['post', '/api/tasks/task/execute'],
      ['post', '/api/operator-schedules/schedule/run-now'], ['delete', '/api/owned-sessions/session'],
      ['patch', '/api/projects/project'], ['put', '/api/example'],
      ['get', '/API/USAGE/CODEX-STATUS/'], ['get', '/api/usage/providers'],
      ['get', '/api/owned-sessions/stream?since=0'], ['get', '/api/owned-sessions'],
      ['get', '/api/conversations/%6fperator%3Aexample/events'],
    ]) {
      const response = await request(app)[method](url);
      assert.equal(response.status, 503, `${method} ${url}`);
      assert.deepEqual(response.body, restartingBody);
    }
    assert.equal((await request(app).get('/api/manager/summary').set('Cookie', COOKIE)).status, 200);
    assert.equal((await request(app).post('/api/auth/logout')).status, 204);
  };
  await expectGated();
  assert.deepEqual(await control('admit', { deployId: 'test', bootId: status.bootId }), { ok: true });
  const c1Start = await request(app).post('/api/session-hub/chat/start').set('Cookie', COOKIE).set('Origin', 'http://localhost');
  assert.equal(c1Start.status, 200);
  const user = request(app).post('/api/session-hub/chat/message').set('Cookie', COOKIE).set('Origin', 'http://localhost');
  assert.equal((await user.send({ thread_id: c1Start.body.thread_id, request_id: 'c1', text: 'task', delegate: true })).status, 200);
  const token = app.sessionHubService.current();
  const mcp = call => call.set('Authorization', 'Bearer ' + token);
  const id = { deployId: 'next' };
  assert.deepEqual(await control('drain', { ...id, deadlineMs: Date.now() }), { ok: false, error: 'invalid_deadline' });
  assert.deepEqual(await control('drain', { ...id, deadlineMs: Date.now() + 1000 }), { ok: true });
  await expectGated();
  const excess = await mcp(request(app).post('/api/manager/start')).send({});
  assert.deepEqual(excess.body, restartingBody);
  const targets = await mcp(request(app).get('/api/session-hub/work/targets?project=' + project.id));
  assert.equal(targets.status, 200);
  const proposal = await mcp(request(app).post('/api/session-hub/work/proposals'))
    .send({ project: project.id, session: target.id, incarnation: target.incarnation.id, instruction: 'delegated task' });
  assert.equal(proposal.status, 200);
  assert.equal(proposal.body.stage, 'delivered');
  assert.equal(delivered.length, 1);
  assert.deepEqual(await control('commit', id), { ok: false, error: 'not_idle' });
  assert.equal((await control('status')).state, 'draining');
  await until(() => app.deployControl.currentState() === 'accepting', 2000);
  assert.equal((await health(port)).control, 'accepting');
  assert.deepEqual(await control('drain', { ...id, deadlineMs: Date.now() + 1000 }), { ok: true });
  assert.deepEqual(await control('cancel', { deployId: 'other' }), { ok: false, error: 'deploy_mismatch' });
  assert.deepEqual(await control('cancel', id), { ok: true });
});

test('status reflects which services have actually started and schedulers wait for admission', async t => {
  const { control } = await controlledApp(t, {
    operatorSchedulerEnabled: true, memoryDistillEnabled: true, distiller: async () => [],
  });
  const held = await control('status');
  assert.equal(held.state, 'held');
  assert.equal(held.services.operatorScheduler, false);
  assert.equal(held.services.memoryDistill, false);
  assert.equal(held.services.sessionHub, true);
  await control('admit', { deployId: 'start', bootId: held.bootId });
  const active = await control('status');
  assert.equal(active.services.operatorScheduler, true);
  assert.equal(active.services.memoryDistill, true);
});

test('a held boot defers legacy Manager resume and snapshot timer registration', async t => {
  const { createRunService } = require('../services/runService');
  const database = createDatabase(':memory:');
  database.migrate();
  const previous = createRunService(database.db);
  const stale = previous.createRun({ is_manager: true, manager_layer: 'top', conversation_id: 'top' });
  previous.updateRunStatus(stale.id, 'running', { force: true });
  let timers = 0;
  const { app, control } = await controlledApp(t, { database, snapshotRefreshServiceOptions: {
    env: { PALANTIR_SNAPSHOT_TARGETS: '[{"name":"alpha","machineId":"alpha","kind":"local"}]' },
    setInterval() { timers++; return { unref() {} }; },
    clearInterval() {},
  } });
  assert.equal(app.services.runService.getRun(stale.id).status, 'running');
  assert.equal(timers, 0);
  assert.deepEqual(await control('admit', { deployId: 'start' }), { ok: true });
  assert.equal(app.services.runService.getRun(stale.id).status, 'stopped');
  assert.equal(timers, 1);
});

test('commit waits for owned legacy runs and delivering schedules', async t => {
  const database = createDatabase(':memory:');
  const { db } = database;
  database.migrate();
  // A row from a previous boot is not owned until this process adopts or claims it.
  db.exec("INSERT INTO runs(id,status,is_manager,conversation_id) VALUES ('stale','queued',0,'worker:stale')");
  const { app, control } = await controlledApp(t, { database, sessionHubActive: false });
  const id = { deployId: 'legacy' };
  await control('admit', id);
  db.exec("INSERT INTO operator_profiles(id,name) VALUES ('op_legacy','Legacy'); " +
    "INSERT INTO operator_instances(id,profile_id) VALUES ('oi_legacy','op_legacy')");
  db.exec(`INSERT INTO operator_invocations
    (id,operator_instance_id,source,prompt_snapshot,scheduled_for,status,run_after)
    VALUES ('oinv_legacy','oi_legacy','manual_run_now','task','now','delivering','now')`);
  db.exec("INSERT INTO agent_profiles(id,name,type,command) VALUES ('worker','Worker','codex','fixture')");
  const task = app.services.taskService.createTask({ title: 'Task' });
  const worker = app.services.runService.createRun({ task_id: task.id, agent_profile_id: 'worker' });
  const manager = app.services.runService.createRun({
    is_manager: true, manager_layer: 'top', conversation_id: 'top', manager_adapter: 'codex',
  });
  app.services.runService.updateRunStatus(manager.id, 'running', { force: true });
  await control('drain', { ...id, deadlineMs: Date.now() + 5000 });
  let counts = (await control('status')).inflight;
  assert.equal(counts.agent_runs, 2);
  assert.equal(counts.schedules, 1);
  assert.deepEqual(await control('commit', id), { ok: false, error: 'not_idle' });
  for (const run of [worker, manager]) app.services.runService.updateRunStatus(run.id, 'completed', { force: true });
  counts = (await control('status')).inflight;
  assert.equal(counts.agent_runs, 0);
  assert.deepEqual(await control('commit', id), { ok: false, error: 'not_idle' });
  db.exec("UPDATE operator_invocations SET status='completed' WHERE id='oinv_legacy'");
  assert.equal((await control('commit', id)).committed, true);
});

for (const probe of ['status', 'commit']) {
  test(`control ${probe} releases a retained snapshot group once it exits`, async t => {
    const child = Object.assign(fakeChild(), { pid: 43210 });
    const started = Promise.withResolvers();
    let alive = true;
    let lastSignal;
    t.after(() => { alive = false; });
    const { app, control } = await controlledApp(t, { snapshotRefreshServiceOptions: {
      env: { PALANTIR_SNAPSHOT_REFRESH_MS: '0',
        PALANTIR_SNAPSHOT_TARGETS: '[{"name":"alpha","machineId":"alpha","kind":"local"}]' },
      scriptPath: path.join(__dirname, 'fixtures/bin/fake-snapshot-refresh.cjs'),
      spawn() { started.resolve(); return child; },
      reapOptions: { termMs: 1, reapMs: 5, pollMs: 1, kill(pgid, signal) {
        assert.equal(pgid, -43210);
        lastSignal = signal;
        throw Object.assign(new Error('fixture'), { code: alive ? 'EPERM' : 'ESRCH' });
      } },
    } });
    const id = { deployId: 'reaping' };
    await control('admit', id);
    const service = app.snapshotRefreshService;
    service.refresh();
    await started.promise;
    child.emit('exit', 7);
    await service.settled();
    const counts = (await control('status')).inflight;
    assert.equal(counts.snapshot, 0);
    assert.equal(counts.reaping, 1);
    assert.equal(service.state().targets[0].locked, true);
    await control('drain', { ...id, deadlineMs: Date.now() + 5000 });
    assert.deepEqual(await control('commit', id), { ok: false, error: 'not_idle' });

    alive = false;
    lastSignal = undefined;
    if (probe === 'status') assert.equal((await control('status')).inflight.reaping, 0);
    assert.equal((await control('commit', id)).committed, true);
    assert.equal(lastSignal, 0);
    assert.equal(service.state().targets[0].locked, false);
  });
}

test('the retained answer group is re-probed while control is idle', async t => {
  const inflight = createInflight();
  const child = Object.assign(fakeChild(), { pid: 43211 });
  const started = Promise.withResolvers();
  let alive = true;
  let rechecked = false;
  t.after(() => { alive = false; });
  const fx = answerFixture(t, 'ok', { inflight,
    spawn() { started.resolve(); return child; },
    reapOptions: { termMs: 1, reapMs: 5, pollMs: 1, kill(pgid, signal) {
      assert.equal(pgid, -43211);
      if (!alive && signal === 0) rechecked = true;
      throw Object.assign(new Error('fixture'), { code: alive ? 'EPERM' : 'ESRCH' });
    } },
  });
  const answer = fx.service.query(fx.query());
  await started.promise;
  child.emit('exit', 7);
  child.emit('close', 7);
  assert.equal((await answer).reason, 'exec_failed');
  assert.equal(inflight.counts().reaping, 1);
  alive = false;
  await until(() => rechecked);
  assert.equal(inflight.counts().reaping, 0);
});

test('index reports control metadata, enforces socket permissions and waits for explicit admission', async t => {
  const root = testDirectory(t);
  const socketPath = path.join(root, 'run', 'control.sock');
  const app = startApp(t, { root, env: {
    PALANTIR_CONTROL_SOCKET: socketPath, PALANTIR_ADMIT_TIMEOUT_MS: '1',
  } });
  const output = await app.waitFor(/Palantir Console running at http:\/\/127\.0\.0\.1:\d+/);
  const port = Number(output.match(/127\.0\.0\.1:(\d+)/g).at(-1).split(':')[1]);
  const status = await controlRequest(socketPath, 'status');
  assert.equal(status.state, 'held');
  assert.equal(status.ready, true);
  assert.equal(status.dbPath, fs.realpathSync(path.join(root, 'app.db')));
  assert.equal(status.deployId, null);
  assert.equal(status.aborted, 0);
  assert.match(status.gitShaFull, /^[0-9a-f]{40}$/);
  assert.deepEqual(status.services, {
    agentApi: false, operatorScheduler: false, memoryDistill: false, sessionHub: false,
    managerWork: false, snapshotRefresh: false, answers: false,
  });
  assert.equal(fs.statSync(path.dirname(socketPath)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  const response = await health(port);
  for (const key of ['bootId', 'gitShaFull', 'ready']) assert.equal(response[key], status[key]);
  assert.equal(response.listenMode, 'direct');
  assert.equal(response.control, 'held');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal((await controlRequest(socketPath, 'status')).state, 'held');
  assert.deepEqual(await controlRequest(socketPath, 'admit', { deployId: 'start' }), { ok: true });
  assert.equal((await controlRequest(socketPath, 'status')).state, 'accepting');
});

test('stale-socket cleanup serializes binding and preserves a replaced inode', async t => {
  const Database = require('better-sqlite3');
  const root = testDirectory(t);
  const socketPath = path.join(root, 'control.sock');
  const env = { PALANTIR_CONTROL_SOCKET: socketPath };
  const old = startApp(t, { root, env });
  await old.waitFor(/Palantir Console running/);
  old.child.kill('SIGKILL');
  assert.deepEqual(await old.exited, [null, 'SIGKILL']);
  assert.ok(fs.lstatSync(socketPath).isSocket());

  const bindLock = new Database(socketPath + '.bind-lock', { timeout: 0 });
  bindLock.exec('BEGIN EXCLUSIVE');
  try {
    const blocked = startApp(t, { root, env });
    assert.deepEqual(await blocked.exited, [1, null]);
    assert.match(blocked.output, /control_socket_bind_locked/);
    assert.ok(fs.lstatSync(socketPath).isSocket());
  } finally { bindLock.close(); }

  const backup = socketPath + '.stale';
  const replacement = socketPath + '.replacement';
  fs.writeFileSync(replacement, 'preserve me');
  const setup = `
    const fs = require('node:fs');
    const net = require('node:net');
    const connect = net.createConnection;
    net.createConnection = (...args) => {
      const socket = connect(...args);
      if (args[0] === ${JSON.stringify(socketPath)}) socket.prependOnceListener('error', () => {
        fs.renameSync(${JSON.stringify(socketPath)}, ${JSON.stringify(backup)});
        fs.renameSync(${JSON.stringify(replacement)}, ${JSON.stringify(socketPath)});
      });
      return socket;
    };
  `;
  const raced = startApp(t, { root, env, setup });
  assert.deepEqual(await raced.exited, [1, null]);
  assert.match(raced.output, /control_socket_changed/);
  assert.equal(fs.readFileSync(socketPath, 'utf8'), 'preserve me');
  fs.renameSync(backup, socketPath);
  const recovered = startApp(t, { root, env });
  await recovered.waitFor(/Palantir Console running/);
  assert.equal((await controlRequest(socketPath, 'status')).state, 'held');
});

test('invalid configuration leaves health unready and refuses admission', async t => {
  const root = testDirectory(t);
  const socketPath = path.join(root, 'control.sock');
  const app = startApp(t, { root, env: {
    PALANTIR_CONTROL_SOCKET: socketPath, PALANTIR_SNAPSHOT_TARGETS: 'invalid',
  } });
  await app.waitFor(/Palantir Console running/);
  assert.equal((await controlRequest(socketPath, 'status')).ready, false);
  assert.deepEqual(await controlRequest(socketPath, 'admit', { deployId: 'test' }), { ok: false, error: 'not_ready' });
  assert.equal((await controlRequest(socketPath, 'status')).state, 'held');
});

test('failed orphan recovery leaves the process held and unready', async t => {
  const root = testDirectory(t);
  const socketPath = path.join(root, 'control.sock');
  const setup = `
    const lifecycle = require(${JSON.stringify(require.resolve('../services/lifecycleService'))});
    const create = lifecycle.createLifecycleService;
    lifecycle.createLifecycleService = options => {
      const service = create(options);
      service.recoverOrphanSessions = async () => { throw new Error('test_recovery_failed'); };
      return service;
    };
  `;
  const app = startApp(t, { root, setup, env: { PALANTIR_CONTROL_SOCKET: socketPath } });
  await app.waitFor(/Orphan session recovery failed: test_recovery_failed/);
  await app.waitFor(/Palantir Console running/);
  const status = await controlRequest(socketPath, 'status');
  assert.equal(status.state, 'held');
  assert.equal(status.ready, false);
  assert.deepEqual(await controlRequest(socketPath, 'admit', { deployId: 'test' }), { ok: false, error: 'not_ready' });
});

test('reported orphan recovery failures also prevent admission', async t => {
  const root = testDirectory(t);
  const socketPath = path.join(root, 'control.sock');
  const setup = `
    const lifecycle = require(${JSON.stringify(require.resolve('../services/lifecycleService'))});
    const create = lifecycle.createLifecycleService;
    lifecycle.createLifecycleService = options => ({
      ...create(options),
      recoverOrphanSessions: async () => [{ runId: 'stale', status: 'credential_revocation_failed' }],
    });
  `;
  const app = startApp(t, { root, setup, env: { PALANTIR_CONTROL_SOCKET: socketPath } });
  await app.waitFor(/Orphan session recovery failed: orphan_recovery_incomplete/);
  await app.waitFor(/Palantir Console running/);
  assert.equal((await controlRequest(socketPath, 'status')).ready, false);
  assert.deepEqual(await controlRequest(socketPath, 'admit', { deployId: 'test' }), { ok: false, error: 'not_ready' });
});

test('a candidate waits for C1 boot cleanup and stays held if it fails', async t => {
  const c1 = serviceFixture(t);
  const fsp = require('node:fs/promises');
  const cleanup = Promise.withResolvers();
  let pausedCleanup = true;
  t.after(() => { pausedCleanup = false; cleanup.resolve(undefined); });
  const { app, control } = await controlledApp(t, { sessionHubServiceOptions: {
    ...c1.options, store: undefined,
    fs: { ...fsp, lstat: filename => pausedCleanup && filename === c1.root ? cleanup.promise : fsp.lstat(filename) },
  } }, { waitReady: false });
  const id = { deployId: 'test' };
  assert.equal((await control('status')).ready, false);
  assert.deepEqual(await control('admit', id), { ok: false, error: 'not_ready' });
  pausedCleanup = false;
  cleanup.reject(Object.assign(new Error('cleanup denied'), { code: 'EACCES' }));
  await assert.rejects(app.sessionHubService.bootRecovery, /cleanup denied/);
  assert.equal((await control('status')).state, 'held');
  assert.deepEqual(await control('admit', id), { ok: false, error: 'not_ready' });
});

test('a synchronous C1 store recovery failure still exposes an unready control socket', async t => {
  const { control } = await controlledApp(t, {
    sessionHubServiceOptions: { store: { recover() { throw new Error('cannot recover C1 store'); } } },
  }, { waitReady: false });
  const status = await control('status');
  assert.equal(status.state, 'held');
  assert.equal(status.ready, false);
  assert.equal(status.services.sessionHub, false);
  assert.deepEqual(await control('admit', { deployId: 'test' }), { ok: false, error: 'not_ready' });
});

test('SIGTERM after commit bounds shutdown even when cleanup never resolves', { timeout: 8000 }, async t => {
  const root = testDirectory(t);
  const socketPath = path.join(root, 'control.sock');
  const setup = `
    const appModule = require(${JSON.stringify(require.resolve('../app'))});
    const create = appModule.createApp;
    appModule.createApp = options => {
      const app = create(options);
      app.shutdown = () => new Promise(() => setInterval(() => {}, 1000));
      return app;
    };
  `;
  const app = startApp(t, { root, setup, env: {
    PALANTIR_CONTROL_SOCKET: socketPath, PALANTIR_SHUTDOWN_WATCHDOG_MS: '20000',
  } });
  await app.waitFor(/Palantir Console running/);
  const id = { deployId: 'fast' };
  assert.deepEqual(await controlRequest(socketPath, 'admit', id), { ok: true });
  assert.deepEqual(await controlRequest(socketPath, 'drain', { ...id, deadlineMs: Date.now() + 1000 }), { ok: true });
  assert.equal((await controlRequest(socketPath, 'commit', id)).committed, true);
  const stoppedAt = Date.now();
  app.child.kill('SIGTERM');
  assert.deepEqual(await app.exited, [0, null]);
  assert.match(app.output, /Forcing exit after timeout/);
  assert.ok(Date.now() - stoppedAt < 3000);
});

function getResponse(port, url) {
  const response = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const req = http.get({ port, host: '127.0.0.1', path: url, agent: false, headers: { cookie: COOKIE } }, res => {
    response.resolve(res);
    let data = '';
    res.setEncoding('utf8');
    res.on('data', chunk => { data += chunk; });
    res.once('error', finished.resolve);
    res.once('end', () => finished.resolve(data));
  });
  req.once('error', err => { response.resolve(null); finished.resolve(err); });
  return { req, response: response.promise, finished: finished.promise };
}

test('bodies that finish after commit cannot submit SH1 work or change C1 memory', { timeout: 8000 }, async t => {
  const writes = [];
  const { app, server, port, control } = await controlledApp(t, {
    ownedSessionService: {
      submit: async input => { writes.push(input); return { acceptance: 'accepted' }; },
      shutdown: async () => {},
    },
  });
  app.assistantMemory.add = input => { writes.push(input); return {}; };
  const id = { deployId: 'slow-body' };
  await control('admit', id);

  const reads = new Map();
  server.prependListener('request', req => {
    const entered = reads.get(req.url);
    if (entered) req.once('data', entered.resolve);
  });
  function startPost(pathname, value) {
    const body = JSON.stringify(value);
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    reads.set(pathname, entered);
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', agent: false,
      headers: { cookie: COOKIE, origin: `http://127.0.0.1:${port}`,
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('error', response.reject);
      res.on('end', () => response.resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', response.reject);
    t.after(() => req.destroy());
    req.write(body.slice(0, 3));
    return { entered: entered.promise, response: response.promise, finish: () => req.end(body.slice(3)) };
  }
  const posts = [
    startPost('/api/owned-sessions/start', { confirmed_settings: true, request_key: 'fixture', cwd: '/work' }),
    startPost('/api/session-hub/memory', { text: 'fixture' }),
  ];
  await Promise.all(posts.map(post => post.entered));
  assert.equal((await control('status')).inflight.http, 2);
  await control('drain', { ...id, deadlineMs: Date.now() + 5000 });
  const committing = control('commit', id);
  await until(() => app.deployControl.currentState() === 'committed');
  posts.forEach(post => post.finish());
  const results = await Promise.all(posts.map(post => post.response));
  assert.equal((await committing).committed, true);
  assert.deepEqual(results, posts.map(() => ({ status: 503, body: restartingBody })));
  assert.deepEqual(writes, []);
});

test('drain retires HTTP keep-alive and restores it when canceled', async t => {
  const { app, server, port, control } = await controlledApp(t);
  const id = { deployId: 'keep-alive' };
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const get = (pathname = '/api/health') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname, agent, headers: { cookie: COOKIE } }, resolve)
      .on('error', reject);
  });
  const headers = async response => {
    response.resume();
    await once(response, 'end');
    return response.headers;
  };
  await control('admit', id);
  const defaultTimeout = server.keepAliveTimeout;
  assert.equal((await headers(await get())).connection, 'keep-alive');

  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  app.get('/test-drain-headers', async (req, res) => {
    entered.resolve();
    await release.promise;
    res.end('done');
  });
  const pending = get('/test-drain-headers');
  await entered.promise;
  const drain = await control('drain', { ...id, deadlineMs: Date.now() + 5000 });
  release.resolve();
  assert.deepEqual(drain, { ok: true });
  assert.ok(server.keepAliveTimeout < defaultTimeout);
  assert.equal((await headers(await pending)).connection, 'close');
  assert.equal((await headers(await get())).connection, 'close');
  const stream = await get('/api/events');
  try {
    assert.equal(stream.statusCode, 200);
    assert.equal(stream.headers.connection, 'keep-alive');
  } finally { stream.destroy(); }

  assert.deepEqual(await control('cancel', id), { ok: true });
  assert.equal(server.keepAliveTimeout, defaultTimeout);
  assert.equal((await headers(await get())).connection, 'keep-alive');
});

test('commit serves HTTP headers in transit on an already accepted socket', async t => {
  const { server, port, control } = await controlledApp(t);
  const id = { deployId: 'headers-in-transit' };
  await control('admit', id);
  await control('drain', { ...id, deadlineMs: Date.now() + 5000 });

  const accepted = once(server, 'connection');
  const socket = net.createConnection({ host: '127.0.0.1', port });
  t.after(() => socket.destroy());
  let response = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => { response += chunk; });
  const finished = once(socket, 'close');
  await accepted;

  const committing = control('commit', id);
  await until(() => !server.listening);
  if (!socket.destroyed) socket.write('GET /api/health HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await finished;
  assert.match(response, /^HTTP\/1\.1 200 /);
  assert.match(response, /\r\nConnection: close\r\n/i);
  assert.equal((await committing).aborted, 0);
});

for (const abort of [false, true]) {
  test(`commit closes listener and streams and ${abort ? 'aborts HTTP at 5s' : 'waits for a response'}`, async t => {
    const { app, server, port, control } = await controlledApp(t);
    const id = { deployId: 'switch' };
    await control('admit', id);
    const streams = await Promise.all(['/api/events', '/api/session-hub/chat/stream', '/api/owned-sessions/stream?since=0']
      .map(async url => {
        const stream = getResponse(port, url);
        t.after(() => stream.req.destroy());
        assert.equal((await stream.response).statusCode, 200, url);
        return stream;
      }));
    const entered = Promise.withResolvers();
    const body = Promise.withResolvers();
    app.get('/test-slow', async (req, res) => {
      entered.resolve();
      await body.promise;
      res.end('done');
    });
    const slow = getResponse(port, '/test-slow');
    t.after(() => slow.req.destroy());
    await entered.promise;
    await control('drain', { ...id, deadlineMs: Date.now() + 10_000 });
    assert.equal((await control('status')).inflight.http, 1);
    const start = Date.now();
    const committing = control('commit', id);
    for (const stream of streams) assert.match(await stream.finished, /event: restarting\n/);
    assert.equal(server.listening, false);
    assert.equal((await control('status')).inflight.http, 1);
    if (!abort) body.resolve();
    const result = await committing;
    assert.equal(result.committed, true);
    assert.equal(result.aborted, abort ? 1 : 0);
    assert.ok(result.closedAt >= start);
    const completion = await slow.finished;
    if (abort) { assert.ok(completion instanceof Error); assert.ok(Date.now() - start >= 4900); }
    else assert.equal(completion, 'done');
  });
}
