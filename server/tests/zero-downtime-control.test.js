'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const path = require('node:path');
const { createInflight } = require('../services/inflight');
const { createDatabase } = require('../db/database');
const { createManagerWork } = require('../services/managerWork');
const { createManagerCodexHost } = require('../services/managerCodexHost');
const { createOwnedSessionService } = require('../services/ownedSessionService');
const { createSnapshotRefreshService } = require('../services/snapshotRefreshService');
const { fixture } = require('./helpers/session-hub-fixture.cjs');
const { serviceFixture, until } = require('./helpers/session-hub-service-fixture.cjs');
const { setup: answerFixture } = require('./helpers/answer-query-fixture.cjs');
const { testDirectory } = require('./fixtures/zero-downtime');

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

test('manager work registers before awaiting a peer and releases after storing the proposal', async t => {
  const inflight = createInflight();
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
