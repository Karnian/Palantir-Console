'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { createSnapshotRefreshService } = require('../services/snapshotRefreshService');
const { fixture, request, COOKIE, TOKEN } = require('./helpers/session-hub-fixture.cjs');
const { spawn } = require('node:child_process');
const SCRIPT = path.resolve(__dirname, 'fixtures/bin/fake-snapshot-refresh.cjs');
const BASE = '/api/session-hub/snapshots';

async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('fixture_timeout');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
function setup(t, mode = 'ok', extra = {}) {
  const fx = fixture(t);
  const input = path.join(fx.root, 'input.json');
  fs.writeFileSync(input, JSON.stringify(fx.alpha));
  const log = path.join(fx.root, 'calls.log');
  const pid = path.join(fx.root, 'grandchild.pid');
  const env = { ...process.env, PALANTIR_BLOCK_REAL_SPAWN: '1', PALANTIR_ALLOW_REAL_SPAWN: '0',
    PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([{ name: 'mac', kind: 'local', machineId: 'alpha', label: 'mac' }]),
    PALANTIR_SNAPSHOT_REFRESH_MS: '0', FAKE_REFRESH_INPUT: input,
    FAKE_REFRESH_LOG: log, FAKE_REFRESH_PID: pid, FAKE_REFRESH_MODE: mode };
  const options = { observeState: fx.state, env, scriptPath: SCRIPT, execPath: process.execPath, ...extra };
  const service = createSnapshotRefreshService(options);
  t.after(() => service.shutdown().catch(() => {}));
  const result = () => service.state().targets[0].last_result;
  const original = fs.readFileSync(path.join(fx.dir, 'alpha.json'));
  const unchanged = () => assert.deepEqual(fs.readFileSync(path.join(fx.dir, 'alpha.json')), original);
  return { ...fx, service, options, env, result, original, unchanged, log, pid };
}

test('single-flight, success rename, private clean staging, bounded output and fixture-only spawn', async t => {
  const fx = setup(t, 'flood');
  const dir = path.join(fx.dir, '.staging', 'alpha');
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'stale'), 'stale');
  fx.service.refresh(); fx.service.refresh(['mac']);
  assert.equal(fx.service.state().targets[0].running, true);
  await fx.service.settled();
  assert.deepEqual(fx.result(), { code: 'ok' });
  const calls = fs.readFileSync(fx.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 1); assert.equal(calls[0].blocked, '1'); assert.ok(calls[0].context);
  assert.equal(calls[0].executorGroup, 'inherit');
  const runDir = calls[0].args[calls[0].args.indexOf('--out-dir') + 1];
  assert.equal(path.dirname(runDir), dir);
  assert.match(path.basename(runDir), /^run-/);
  assert.equal(fs.existsSync(runDir), false);
  assert.equal(fs.existsSync(path.join(dir, 'stale')), true);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(dir), ['stale']);
  assert.equal(fs.readFileSync(path.join(fx.dir, 'alpha.json'), 'utf8'), fx.original.toString() + '\n');
  assert.equal(fs.statSync(path.join(fx.dir, 'alpha.json')).mode & 0o777, 0o600);
  assert.ok(fx.service.state().targets[0].last_success_at);
  assert.equal(JSON.stringify(fx.service.state()).includes('sensitive'), false);
});

for (const [mode, code] of [['mismatch', 'machine_mismatch'], ['invalid', 'invalid_output'], ['failed', 'failed']]) {
  test(`${code} leaves canonical bytes unchanged`, async t => {
    const fx = setup(t, mode);
    fx.service.refresh(); await fx.service.settled();
    assert.equal(fx.result().code, code); fx.unchanged();
    if (mode === 'failed') assert.equal(fx.result().status_code, 7);
    assert.equal(fx.service.state().targets[0].last_success_at, null);
  });
}

test('timeout reaps the CLI group including a SIGTERM-resistant grandchild', async t => {
  const fx = setup(t, 'descendant', { reapOptions: { termMs: 200, reapMs: 3000, pollMs: 10 } });
  // Use a timeout long enough to let the fixture publish its descendant PID.
  await fx.service.shutdown();
  const service = createSnapshotRefreshService({ ...fx.options,
    env: { ...fx.env, PALANTIR_SNAPSHOT_TIMEOUT_MS: '500' } });
  t.after(() => service.shutdown());
  service.refresh(); await until(() => fs.existsSync(fx.pid));
  const pid = Number(fs.readFileSync(fx.pid, 'utf8'));
  await service.settled();
  assert.deepEqual(service.state().targets[0].last_result, { code: 'timeout' });
  assert.throws(() => process.kill(pid, 0), err => err.code === 'ESRCH'); fx.unchanged();
});

test('shutdown is idempotent, awaits active group ESRCH and cancels publication', async t => {
  const fx = setup(t, 'descendant', { reapOptions: { termMs: 200, reapMs: 3000, pollMs: 10 } });
  fx.service.refresh(); await until(() => fs.existsSync(fx.pid));
  const pid = Number(fs.readFileSync(fx.pid, 'utf8'));
  const closing = fx.service.shutdown();
  assert.equal(fx.service.shutdown(), closing);
  assert.throws(() => fx.service.refresh(), err => err.code === 'snapshot_refresh_closed');
  await closing;
  assert.deepEqual(fx.result(), { code: 'cancelled' }); fx.unchanged();
  assert.throws(() => process.kill(pid, 0), err => err.code === 'ESRCH');
});

test('SIGKILL escalation survives parent exit; EPERM never means reaped and locks subsequent attempts', async t => {
  const signals = []; let calls = 0;
  const fx = setup(t, 'ok', { spawn(...args) { calls++; return spawn(...args); },
    reapOptions: { termMs: 5, reapMs: 30, pollMs: 1, kill(pid, signal) {
      signals.push(signal); throw Object.assign(new Error('denied'), { code: 'EPERM' });
    } } });
  fx.service.refresh(); await fx.service.settled();
  assert.deepEqual(fx.result(), { code: 'reap_failed' });
  assert.equal(fx.service.state().targets[0].locked, true);
  assert.ok(signals.includes('SIGTERM')); assert.ok(signals.includes('SIGKILL'));
  assert.throws(() => fx.service.refresh(), err => err.code === 'reap_failed'); assert.equal(calls, 1);
  fx.unchanged(); await assert.rejects(fx.service.shutdown(), err => err.code === 'reap_failed');
});

test('duplicate machine ids and malformed settings disable service with a fixed warning', async t => {
  const fx = setup(t);
  const target = { name: 'mac', kind: 'local', machineId: 'alpha' };
  for (const raw of [JSON.stringify([target, { ...target, name: 'codev2' }]), '{', '{}',
    JSON.stringify([{ ...target, host: 'forbidden' }]), JSON.stringify([{ ...target, extra: 'secret' }])]) {
    const warnings = [];
    const service = createSnapshotRefreshService({ ...fx.options,
      env: { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: raw }, warn: code => warnings.push(code) });
    assert.equal(service.state().enabled, false); assert.deepEqual(warnings, ['snapshot_targets_invalid']);
    assert.throws(() => service.refresh()); await service.shutdown();
  }
  const off = createSnapshotRefreshService({ ...fx.options, observeState: { on: false } });
  assert.equal(off.state().enabled, false); assert.equal(off.state().code, 'observe_off'); await off.shutdown();
});

test('test guard requires a fixture script before any real CLI or ssh can spawn', async t => {
  const fx = setup(t); let calls = 0;
  await fx.service.shutdown();
  const service = createSnapshotRefreshService({ ...fx.options, scriptPath: undefined,
    spawn() { calls++; throw new Error('must not spawn'); } });
  service.refresh(); await service.settled();
  assert.equal(calls, 0); assert.equal(service.state().targets[0].last_result.code, 'failed');
  fx.unchanged(); await service.shutdown();
});

test('fake automatic timer is unrefed, skips running targets, and is stopped at shutdown', async t => {
  let tick; let unref = false; let cleared = false; let calls = 0;
  const fx = setup(t, 'hang', { spawn(...args) { calls++; return spawn(...args); }, setInterval(fn, ms) {
    tick = fn; assert.equal(ms, 300000); return { unref() { unref = true; } };
  }, clearInterval() { cleared = true; }, reapOptions: { termMs: 10, reapMs: 1000, pollMs: 1 },
  env: { ...process.env, PALANTIR_BLOCK_REAL_SPAWN: '1', PALANTIR_SNAPSHOT_TARGETS:
    JSON.stringify([{ name: 'mac', kind: 'local', machineId: 'alpha' }]),
  FAKE_REFRESH_MODE: 'hang', FAKE_REFRESH_LOG: '/dev/null' } });
  assert.equal(unref, true);
  tick(); tick(); assert.equal(fx.service.state().targets[0].running, true);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(calls, 1);
  await fx.service.shutdown(); assert.equal(cleared, true);
  tick(); assert.equal(fx.service.state().targets[0].running, false);
});

test('routes require exact Origin and cookie, forbid bearer/hub tokens, validate body, and return status', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const app = fx.app({ sessionHubActive: false, sessionHubTokenProvider: { current: () => 'live-hub' },
    snapshotRefreshServiceOptions: fx.options });
  for (const origin of [undefined, 'null', 'https://localhost', 'http://other', 'http://localhost:80']) {
    let call = request(app).post(`${BASE}/refresh`).set('Cookie', COOKIE);
    if (origin) call = call.set('Origin', origin);
    assert.equal((await call).status, 403);
  }
  for (const token of [TOKEN, 'live-hub', 'bad']) {
    for (const [method, url] of [['post', '/refresh'], ['get', '/status']]) {
      const response = await request(app)[method](BASE + url).set('Cookie', COOKIE)
        .set('Authorization', `Bearer ${token}`).set('Origin', 'http://localhost');
      assert.equal(response.status, 403);
    }
  }
  assert.equal((await request(app).get(`${BASE}/status`).set('Cookie', COOKIE)
    .set('Sec-Fetch-Site', 'cross-site')).status, 403);
  for (const body of [{ targets: ['missing'] }, { targets: 'mac' }, { command: 'ssh' }, []]) {
    assert.equal((await request(app).post(`${BASE}/refresh`).set('Cookie', COOKIE)
      .set('Origin', 'http://localhost').send(body)).status, 400);
  }
  const response = await request(app).post(`${BASE}/refresh`).set('Cookie', COOKIE)
    .set('Origin', 'http://localhost').send({ targets: ['mac'] });
  assert.equal(response.status, 202); assert.equal(response.body.targets[0].running, true);
  await app.snapshotRefreshService.settled();
  const status = await request(app).get(`${BASE}/status`).set('Cookie', COOKIE);
  assert.equal(status.status, 200); assert.equal(status.headers['cache-control'], 'no-store');
  assert.equal(status.body.auto_interval_ms, 0);
  assert.deepEqual(Object.keys(status.body.targets[0]).sort(), ['name', 'machine_id', 'node_id', 'display_name', 'running',
    'last_success_at', 'last_attempt_at', 'last_result', 'locked'].sort());
  assert.deepEqual(status.body.targets[0].last_result, { code: 'ok' });
  const empty = await request(app).post(`${BASE}/refresh`).set('Cookie', COOKIE)
    .set('Origin', 'http://localhost');
  assert.equal(empty.status, 202);
});

test('app shutdown cancels refresh synchronously and waits for the fixture descendant', async t => {
  const fx = setup(t, 'descendant', { reapOptions: { termMs: 200, reapMs: 3000, pollMs: 10 } });
  await fx.service.shutdown();
  const app = fx.app({ snapshotRefreshServiceOptions: fx.options });
  app.snapshotRefreshService.refresh(); await until(() => fs.existsSync(fx.pid));
  const pid = Number(fs.readFileSync(fx.pid, 'utf8'));
  const closing = app.shutdown(); assert.equal(app.shutdown(), closing);
  assert.equal(app.snapshotRefreshService.state().closed, true);
  await closing;
  assert.throws(() => process.kill(pid, 0), err => err.code === 'ESRCH'); fx.unchanged();
});

test('timeout escalates even after CLI exits first and kills the orphaned grandchild', async t => {
  const fx = setup(t, 'early_exit', { reapOptions: { termMs: 200, reapMs: 3000, pollMs: 10 } });
  await fx.service.shutdown();
  const service = createSnapshotRefreshService({ ...fx.options,
    env: { ...fx.env, PALANTIR_SNAPSHOT_TIMEOUT_MS: '500' } });
  t.after(() => service.shutdown());
  service.refresh(); await until(() => fs.existsSync(fx.pid));
  const pid = Number(fs.readFileSync(fx.pid, 'utf8'));
  await service.settled();
  assert.deepEqual(service.state().targets[0].last_result, { code: 'timeout' });
  assert.throws(() => process.kill(pid, 0), err => err.code === 'ESRCH'); fx.unchanged();
});

test('SSH argv and target configuration are sealed at boot without executing ssh', async t => {
  const fx = setup(t);
  const env = { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([{ name: 'codev2', kind: 'ssh',
    machineId: 'alpha', host: 'codev@codev2', label: 'codev2', remoteNode: '/synthetic/node',
    orcaBin: '/synthetic/orca' }]) };
  await fx.service.shutdown();
  const service = createSnapshotRefreshService({ ...fx.options, env });
  env.PALANTIR_SNAPSHOT_TARGETS = '[]';
  service.refresh(); await service.settled();
  const call = JSON.parse(fs.readFileSync(fx.log, 'utf8').trim());
  assert.deepEqual(call.args, ['remote', '--host', 'codev@codev2', '--remote-node', '/synthetic/node',
    'snapshot', '--out-dir', call.args[7], '--label', 'codev2',
    '--orca-bin', '/synthetic/orca']);
  assert.equal(path.dirname(call.args[7]), path.join(fx.dir, '.staging', 'alpha'));
  assert.equal(service.state().targets[0].name, 'codev2'); await service.shutdown();
});

test('every execution owns a unique directory and removes only that directory', async t => {
  const fx = setup(t);
  const parent = path.join(fx.dir, '.staging', 'alpha');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const sibling = fs.mkdtempSync(path.join(parent, 'run-sibling-'));
  fs.writeFileSync(path.join(sibling, 'alpha.json'), 'old bytes');
  for (let index = 0; index < 2; index++) { fx.service.refresh(); await fx.service.settled(); }
  const calls = fs.readFileSync(fx.log, 'utf8').trim().split('\n').map(JSON.parse);
  const dirs = calls.map(call => call.args[call.args.indexOf('--out-dir') + 1]);
  assert.notEqual(dirs[0], dirs[1]);
  for (const dir of dirs) assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(path.join(sibling, 'alpha.json'), 'utf8'), 'old bytes');
});

test('boot removes crash remnants, including targets removed from configuration', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const old = path.join(fx.dir, '.staging', 'removed', 'run-old');
  fs.mkdirSync(old, { recursive: true }); fs.writeFileSync(path.join(old, 'alpha.json'), 'stale');
  const service = createSnapshotRefreshService(fx.options);
  assert.equal(service.state().enabled, true); assert.equal(fs.existsSync(old), false);
  await service.shutdown();
});

test('timeout reaps the inherited executor and grandchild while the CLI is SIGSTOPed', async t => {
  const fx = setup(t, 'stopped_cli');
  await fx.service.shutdown();
  const service = createSnapshotRefreshService({ ...fx.options,
    env: { ...fx.env, PALANTIR_SNAPSHOT_TIMEOUT_MS: '1000' },
    reapOptions: { termMs: 100, reapMs: 3000, pollMs: 10 } });
  t.after(() => service.shutdown());
  service.refresh(); await until(() => fs.existsSync(fx.pid));
  const grandchild = Number(fs.readFileSync(fx.pid, 'utf8'));
  const calls = fs.readFileSync(fx.log, 'utf8').trim().split('\n').map(JSON.parse);
  const call = calls[0];
  const executor = calls.find(value => value.args.includes('--executor')).pid;
  const dir = call.args[call.args.indexOf('--out-dir') + 1];
  assert.equal(call.executorGroup, 'inherit');
  assert.equal(fs.readdirSync(dir).length, 0);
  process.kill(call.pid, 'SIGSTOP');
  await service.settled();
  assert.deepEqual(service.state().targets[0].last_result, { code: 'timeout' });
  for (const pid of [call.pid, executor, grandchild]) {
    assert.throws(() => process.kill(pid, 0), err => err.code === 'ESRCH');
  }
  assert.throws(() => process.kill(-call.pid, 0), err => err.code === 'ESRCH');
  assert.equal(fs.existsSync(dir), false); fx.unchanged();
});

test('a target stays locked but shutdown succeeds and releases ownership once its group is absent', async t => {
  let denied = true;
  const fx = setup(t, 'ok', { reapOptions: { termMs: 1, reapMs: 10, pollMs: 1, kill() {
    throw Object.assign(new Error(denied ? 'denied' : 'gone'), { code: denied ? 'EPERM' : 'ESRCH' });
  } } });
  fx.service.refresh(); await fx.service.settled();
  assert.equal(fx.service.state().targets[0].locked, true);
  assert.throws(() => fx.service.refresh(), err => err.code === 'reap_failed'); fx.unchanged();
  const blocked = createSnapshotRefreshService(fx.options);
  assert.equal(blocked.state().code, 'snapshot_refresh_locked'); await blocked.shutdown();
  denied = false;
  const closing = fx.service.shutdown(); assert.equal(fx.service.shutdown(), closing);
  await closing;
  assert.equal(fx.service.state().targets[0].locked, true);
  assert.equal(fs.existsSync(path.join(fx.dir, '.staging', '.lock')), false);
});

test('app shutdown succeeds for a locked target when no process groups remain', async t => {
  let denied = true;
  const fx = setup(t, 'ok', { reapOptions: { termMs: 1, reapMs: 10, pollMs: 1, kill() {
    throw Object.assign(new Error(denied ? 'denied' : 'gone'), { code: denied ? 'EPERM' : 'ESRCH' });
  } } });
  await fx.service.shutdown();
  const app = fx.app({ snapshotRefreshServiceOptions: fx.options });
  app.snapshotRefreshService.refresh(); await app.snapshotRefreshService.settled();
  assert.equal(app.snapshotRefreshService.state().targets[0].locked, true);
  denied = false;
  const closing = app.shutdown(); assert.equal(app.shutdown(), closing);
  await closing;
  assert.equal(app.snapshotRefreshService.state().closed, true); fx.unchanged();
});

test('a second instance cannot clean active staging or publish and cannot release the first lock', async t => {
  const fx = setup(t, 'hang', { reapOptions: { termMs: 10, reapMs: 1000, pollMs: 1 } });
  fx.service.refresh(); await until(() => fs.existsSync(fx.log));
  const call = JSON.parse(fs.readFileSync(fx.log, 'utf8').trim());
  const dir = call.args[call.args.indexOf('--out-dir') + 1];
  const proof = path.join(dir, 'active'); fs.writeFileSync(proof, 'keep');
  const lock = path.join(fx.dir, '.staging', '.lock');
  const bytes = fs.readFileSync(lock);
  const owner = JSON.parse(bytes);
  assert.equal(owner.pid, process.pid); assert.ok(Date.parse(owner.started_at));
  assert.equal(fs.statSync(lock).mode & 0o777, 0o600);
  let spawned = 0; let scheduled = 0;
  const second = createSnapshotRefreshService({ ...fx.options,
    env: { ...fx.env, PALANTIR_SNAPSHOT_REFRESH_MS: '10' },
    spawn() { spawned++; }, setInterval() { scheduled++; } });
  assert.equal(second.state().enabled, false);
  assert.equal(second.state().code, 'snapshot_refresh_locked');
  assert.equal(second.state().auto_interval_ms, 0);
  assert.throws(() => second.refresh(), err => err.code === 'snapshot_refresh_locked');
  assert.equal(fs.readFileSync(proof, 'utf8'), 'keep');
  assert.deepEqual(fs.readFileSync(lock), bytes);
  await second.shutdown(); assert.deepEqual(fs.readFileSync(lock), bytes);
  assert.equal(spawned, 0); assert.equal(scheduled, 0);
  await fx.service.shutdown(); fx.unchanged();
  assert.equal(fs.existsSync(lock), false);
  const next = createSnapshotRefreshService(fx.options);
  assert.equal(next.state().enabled, true); await next.shutdown();
});

test('second instance routes return the root-lock error and expose locked status', async t => {
  const fx = setup(t); await fx.service.shutdown();
  const first = fx.app({ snapshotRefreshServiceOptions: fx.options });
  const second = fx.app({ snapshotRefreshServiceOptions: fx.options });
  assert.equal(first.snapshotRefreshService.state().enabled, true);
  const lock = path.join(fx.dir, '.staging', '.lock');
  const bytes = fs.readFileSync(lock);
  for (const body of [undefined, { targets: ['mac'] }]) {
    const call = request(second).post(`${BASE}/refresh`).set('Cookie', COOKIE)
      .set('Origin', 'http://localhost');
    const response = await (body === undefined ? call : call.send(body));
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: 'snapshot_refresh_locked', reason: 'snapshot_refresh_locked' });
  }
  const status = await request(second).get(`${BASE}/status`).set('Cookie', COOKIE);
  assert.equal(status.status, 200);
  assert.equal(status.body.enabled, false); assert.equal(status.body.code, 'snapshot_refresh_locked');
  assert.equal(status.body.auto_interval_ms, 0); assert.equal(status.body.targets[0].running, false);
  assert.equal(fs.existsSync(fx.log), false); fx.unchanged();
  await second.shutdown(); assert.deepEqual(fs.readFileSync(lock), bytes);
  await first.shutdown(); assert.equal(fs.existsSync(lock), false);
});

test('a dead PID lock is taken over before crash remnants are cleaned', async t => {
  const fx = setup(t); await fx.service.shutdown();
  const base = path.join(fx.dir, '.staging');
  const lock = path.join(base, '.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, started_at: new Date(0).toISOString() }), { mode: 0o600 });
  const old = path.join(base, 'removed', 'run-old');
  fs.mkdirSync(old, { recursive: true }); fs.writeFileSync(path.join(old, 'alpha.json'), 'stale');
  let probes = 0;
  const service = createSnapshotRefreshService({ ...fx.options, lockKill(pid, signal) {
    assert.equal(pid, 2147483647); assert.equal(signal, 0); probes++;
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  } });
  assert.equal(service.state().enabled, true); assert.equal(fs.existsSync(old), false);
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid);
  assert.ok(probes >= 1);
  await service.shutdown(); assert.equal(fs.existsSync(lock), false);
});

for (const mode of ['EPERM', 'malformed', 'symlink', 'reclaim']) {
  test(`lock ${mode} disables refresh without cleaning staging`, async t => {
    const fx = setup(t); await fx.service.shutdown();
    const base = path.join(fx.dir, '.staging');
    const lock = path.join(base, '.lock');
    const old = path.join(base, 'alpha', 'run-old');
    fs.mkdirSync(old, { recursive: true }); fs.writeFileSync(path.join(old, 'alpha.json'), 'keep');
    const data = JSON.stringify({ pid: 2147483647, started_at: new Date(0).toISOString() });
    if (mode === 'symlink') {
      const external = path.join(fx.root, 'external'); fs.writeFileSync(external, data);
      fs.symlinkSync(external, lock);
    } else fs.writeFileSync(lock, mode === 'malformed' ? '{' : data, { mode: 0o600 });
    if (mode === 'reclaim') fs.writeFileSync(path.join(base, '.lock.reclaim'), data, { mode: 0o600 });
    const service = createSnapshotRefreshService({ ...fx.options, warn() {}, lockKill() {
      throw Object.assign(new Error(mode), { code: mode === 'EPERM' ? 'EPERM' : 'ESRCH' });
    } });
    assert.equal(service.state().enabled, false);
    assert.equal(fs.readFileSync(path.join(old, 'alpha.json'), 'utf8'), 'keep');
    await service.shutdown(); assert.equal(fs.existsSync(lock), true);
  });
}

test('shutdown removes only the lock owned by that instance', async t => {
  const fx = setup(t);
  const lock = path.join(fx.dir, '.staging', '.lock');
  fs.unlinkSync(lock);
  const other = JSON.stringify({ pid: 1, started_at: new Date(0).toISOString() });
  fs.writeFileSync(lock, other, { mode: 0o600 });
  await fx.service.shutdown();
  assert.equal(fs.readFileSync(lock, 'utf8'), other);
});

test('target Orca opt-in validates true only and gives explicit binary precedence', async t => {
  const { parseSnapshotTargets } = require('../services/snapshotTargets');
  for (const orca of [false, 'yes', null, 1]) {
    assert.throws(() => parseSnapshotTargets(JSON.stringify([{ name: 'mac', kind: 'local',
      machineId: 'alpha', orca }])), error => error.code === 'snapshot_targets_invalid');
  }
  for (const [extra, expected] of [[{}, []], [{ orca: true }, ['--orca']],
    [{ orcaBin: '/synthetic/orca' }, ['--orca-bin', '/synthetic/orca']],
    [{ orca: true, orcaBin: '/synthetic/orca' }, ['--orca-bin', '/synthetic/orca']]]) {
    const fx = setup(t);
    await fx.service.shutdown();
    const service = createSnapshotRefreshService({ ...fx.options, env: { ...fx.env,
      PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([{ name: 'mac', kind: 'local', machineId: 'alpha', ...extra }]) } });
    t.after(() => service.shutdown());
    service.refresh(); await service.settled();
    const argv = JSON.parse(fs.readFileSync(fx.log, 'utf8').trim()).args;
    assert.deepEqual(argv.filter((v, i) => v.startsWith('--orca') || argv[i - 1] === '--orca-bin'), expected);
  }
});

test('Fleet registration, rename, SSH port, duplicate IDs and removal reach the snapshot and answer APIs without restart', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  fs.unlinkSync(path.join(fx.dir, 'alpha.json'));
  const env = { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: '[]', FAKE_ANSWER_LOG: path.join(fx.root,'answers.log') };
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options, env },
    answerQueryServiceOptions: { env, scriptPath: path.join(path.dirname(SCRIPT),'fake-answer-cli.cjs') } });
  const http = (verb, url) => request(app)[verb](url).set('Cookie', COOKIE).set('Origin','http://localhost');
  const nodes = app.services.nodeService;
  const fields = { name: '작업실 기기', kind: 'ssh', ssh_host: 'workstation-7', ssh_user: 'worker',
    ssh_port: 2229, exposed_roots: ['/workspace'], node_prefix: '/opt/team/bin' };
  const created = await http('post', '/api/nodes').send(fields);
  assert.equal(created.status, 201);
  const node = created.body.node;
  const target = () => app.snapshotRefreshService.state().targets.find(t => t.node_id === node.id);
  assert.equal(target().machine_id, null);
  async function collect(targetName) {
    const pending = await http('post', BASE+'/refresh').send({ targets: [targetName] });
    assert.equal(pending.status, 202);
    await app.snapshotRefreshService.settled();
    return app.snapshotRefreshService.state().targets.find(t => t.name === targetName)?.last_result.code;
  }
  assert.equal(await collect(target().name), 'ok');
  assert.equal(target().machine_id, 'alpha');
  const args = JSON.parse(fs.readFileSync(fx.log,'utf8').trim()).args;
  assert.deepEqual(args.slice(0,7), ['remote','--host','worker@workstation-7','--port','2229','--remote-path-prefix','/opt/team/bin']);
  const list = async () => (await http('get','/api/observe/snapshots')).body;
  const before = await list();
  assert.equal(before.snapshots.find(s => s.machine_id === 'alpha').machine_label, '작업실 기기');
  nodes.updateNode(node.id,{ name: '렌더 서버' });
  const after = await list();
  assert.notEqual(before.rev, after.rev);
  const record = after.snapshots.find(s => s.machine_id === 'alpha');
  assert.equal(record.machine_label,'렌더 서버');
  const instruction = fx.alpha.instructions[0];
  const answer = await http('get','/api/observe/answers?'+new URLSearchParams({
    machine:'alpha', key:instruction.session_key, instruction:instruction.id, rev:record.sha256 }));
  assert.equal(answer.body.status,'final');
  assert.deepEqual(JSON.parse(fs.readFileSync(env.FAKE_ANSWER_LOG,'utf8').trim()).args.slice(0,7), args.slice(0,7));
  const twin = nodes.createNode({ ...fields, ssh_host: 'different-server' });
  const twinTarget = app.snapshotRefreshService.state().targets.find(t => t.node_id === twin.id);
  assert.equal(await collect(twinTarget.name),'machine_conflict');
  assert.equal((await list()).snapshots.find(s => s.machine_id === 'alpha').machine_label,'렌더 서버');
  nodes.updateNode(node.id,{can_execute:0,files_only:1});
  assert.equal(target(), undefined);
  assert.equal(app.snapshotRefreshService.state().inactive_devices.find(t => t.node_id === node.id).machine_id, 'alpha');
  assert.ok((await list()).snapshots.some(s => s.machine_id === 'alpha'));
  assert.equal((await http('delete','/api/nodes/'+node.id)).status,200);
  assert.equal(target(), undefined);
  assert.equal((await list()).snapshots.some(s => s.machine_id === 'alpha'),false);
  assert.equal((await http('get','/api/observe/snapshots/alpha')).status,404);
  assert.ok(fs.existsSync(path.join(fx.dir,'alpha.json')));
});

test('Fleet answer queries find Node in the second PATH prefix segment over fake SSH', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const { setup: answerFixture } = require('./fixtures/session-snapshot/a1a.cjs');
  const { runSnapshot } = require('../../scripts/lib/sessionSnapshotReader.cjs');
  const remote = answerFixture(t);
  const snapshot = runSnapshot(remote.options);
  fs.writeFileSync(fx.env.FAKE_REFRESH_INPUT, JSON.stringify(snapshot));
  const [first, second, defaultBin] = ['claude-bin', 'node-bin', 'default-bin'].map(name => path.join(fx.root, name));
  for (const dir of [first, second, defaultBin]) fs.mkdirSync(dir);
  fs.symlinkSync(process.execPath, path.join(second, 'node'));

  // Execute the command recorded by fake SSH against an isolated remote PATH.
  const preload = path.join(fx.root, 'fake-remote-shell.cjs');
  fs.writeFileSync(preload, `
    const { readFileSync } = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const argv = JSON.parse(readFileSync(process.env.FAKE_SSH_ARGV_LOG, 'utf8'));
    const command = argv.slice(argv.indexOf('--') + 2).join(' ');
    const result = spawnSync('/bin/sh', ['-c', command], {
      env: { ...process.env, PATH: process.env.FAKE_REMOTE_PATH }, stdio: 'inherit',
    });
    process.exit(result.status ?? 1);
  `);
  const env = { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: '[]' };
  const answerScript = path.join(path.dirname(SCRIPT), 'fake-answer-cli.cjs');
  const cliUrl = pathToFileURL(path.resolve(__dirname, '../../scripts/session-snapshot.mjs')).href;
  const app = fx.app({
    snapshotRefreshServiceOptions: { ...fx.options, env },
    answerQueryServiceOptions: {
      env: { ...remote.env, PALANTIR_SNAPSHOT_TARGETS: '[]', FAKE_REMOTE_PATH: defaultBin, FAKE_SSH_PRELOAD: preload },
      scriptPath: answerScript,
      spawn(command, argv, options) {
        assert.equal(command, process.execPath);
        assert.equal(argv[0], answerScript);
        return spawn(command, ['--input-type=module', '--eval',
          'const { main } = await import(process.argv[1]); process.exitCode = await main(process.argv.slice(2));',
          cliUrl, ...argv.slice(1)], options);
      },
    },
  });
  const node = app.services.nodeService.createNode({ name: 'workstation', kind: 'ssh', ssh_host: 'h2',
    ssh_user: 'codev', exposed_roots: ['/work'], node_prefix: first + ':' + second });
  const service = app.snapshotRefreshService;
  const target = () => service.state().targets.find(item => item.node_id === node.id);
  service.refresh([target().name]);
  await service.settled();
  assert.equal(target().last_result.code, 'ok');
  const listing = await request(app).get('/api/observe/snapshots').set('Cookie', COOKIE);
  const record = listing.body.snapshots.find(item => item.machine_id === snapshot.machine.id);
  const instruction = snapshot.instructions[0];
  const answer = await request(app).get('/api/observe/answers?' + new URLSearchParams({
    machine: record.machine_id, key: instruction.session_key, instruction: instruction.id, rev: record.sha256,
  })).set('Cookie', COOKIE);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.status, 'final');
  assert.equal(answer.body.text, 'ANSWER_BODY_SENTINEL');
});

test('late collection from a replaced or deleted registration cannot publish', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  fs.unlinkSync(path.join(fx.dir, 'alpha.json'));
  const env = { ...fx.env, PALANTIR_SNAPSHOT_TARGETS:'[]', FAKE_REFRESH_DELAY:'250' };
  const app = fx.app({ snapshotRefreshServiceOptions:{ ...fx.options, env } });
  const nodes = app.services.nodeService;
  const n = nodes.createNode({ kind:'ssh',name:'training',ssh_user:'user',ssh_host:'before',exposed_roots:['/data'] });
  const service = app.snapshotRefreshService;
  const old = service.state().targets.find(t => t.node_id === n.id);
  service.refresh([old.name]);
  await until(() => fs.existsSync(fx.log));
  nodes.updateNode(n.id,{ssh_host:'after'});
  await service.settled();
  assert.equal(fs.existsSync(path.join(fx.dir,'alpha.json')),false);
  const current = service.state().targets.find(t => t.node_id === n.id);
  assert.notEqual(current.name,old.name);
  nodes.updateNode(n.id,{can_execute:0,files_only:1});
  assert.ok(!service.state().targets.some(t => t.node_id === n.id));
});

test('an env-only collection cannot publish after Fleet disables its endpoint', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const env = { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([
    { name: 'configured', kind: 'ssh', host: 'u@h', machineId: 'alpha' },
  ]) };
  let disabled;
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options, env,
    spawn(command, argv, options) {
      const child = spawn(command, argv, options);
      disabled = app.services.nodeService.createNode({ name: 'disabled', kind: 'ssh', ssh_user: 'u',
        ssh_host: 'h', can_execute: 0, exposed_roots: ['/work'] });
      return child;
    },
  } });
  const service = app.snapshotRefreshService;
  service.refresh(['configured']);
  await service.settled();
  // Restore availability so the retained result can be inspected without retiring the entry.
  app.services.nodeService.deleteNode(disabled.id);
  assert.deepEqual(service.state().targets.find(t => t.name === 'configured').last_result, { code: 'target_changed' });
  fx.unchanged();
});

for (const orphan of [false, true]) test(`a concurrent manual export survives a first Fleet publish with ${orphan ? 'an orphan pin' : 'no pin'}`, async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const dest = path.join(fx.dir, 'alpha.json');
  fs.unlinkSync(dest);
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options,
    env: { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: '[]' } } });
  const nodes = app.services.nodeService;
  const db = app.services._rawDb;
  const getPin = db.prepare('SELECT generation FROM fleet_session_machines WHERE machine_id=?');
  const fields = { name: 'workstation', kind: 'ssh', ssh_user: 'u', ssh_host: 'h', exposed_roots: ['/work'] };
  if (orphan) {
    const retired = nodes.createNode(fields);
    db.prepare('INSERT INTO fleet_session_machines(machine_id, generation) SELECT ?, generation FROM fleet_session_sources WHERE node_id=?')
      .run('alpha', retired.id);
    nodes.deleteNode(retired.id);
  }
  const prior = getPin.get('alpha');
  const node = nodes.createNode(fields);
  const manual = Buffer.concat([fx.original, Buffer.from('\n\n')]);
  let exported = false;
  for (const method of ['linkSync', 'renameSync']) {
    const install = fs[method];
    t.mock.method(fs, method, (source, destination) => {
      if (destination === dest && !exported) {
        fs.writeFileSync(dest, manual, { flag: 'wx' });
        exported = true;
      }
      return install(source, destination);
    });
  }
  const service = app.snapshotRefreshService;
  const target = () => service.state().targets.find(t => t.node_id === node.id);
  service.refresh([target().name]);
  await service.settled();
  assert.equal(exported, true);
  assert.deepEqual(target().last_result, { code: 'machine_unlinked' });
  assert.deepEqual(fs.readFileSync(dest), manual);
  assert.deepEqual(getPin.get('alpha'), prior);
});

test('manually exported snapshots can be adopted by their registered native ID and stay linked after a restart', async t => {
  const fx = setup(t); await fx.service.shutdown();
  const dbPath = path.join(fx.root, 'fleet.sqlite');
  const options = { dbPath, snapshotRefreshServiceOptions: { ...fx.options, env: { ...fx.env, PALANTIR_SNAPSHOT_TARGETS:'[]' } } };
  const app = fx.app(options);
  const nodes = app.services.nodeService;
  const n = nodes.createNode({ name:'Archive node',kind:'ssh',ssh_user:'worker',ssh_host:'archive-host',exposed_roots:['/work'] });
  async function collect() {
    const service = app.snapshotRefreshService;
    const item = () => service.state().targets.find(t => t.node_id === n.id);
    service.refresh([item().name]);
    await service.settled();
    return item().last_result.code;
  }
  assert.equal(await collect(), 'machine_unlinked'); fx.unchanged();
  nodes.updateNode(n.id,{snapshot_machine_id:'wrong'});
  assert.equal(await collect(), 'machine_mismatch'); fx.unchanged();
  nodes.updateNode(n.id,{snapshot_machine_id:'alpha'});
  assert.equal(await collect(), 'ok'); fx.unchanged();
  assert.equal(await collect(), 'ok');
  assert.equal(fs.readFileSync(path.join(fx.dir, 'alpha.json'), 'utf8'), fx.original.toString() + '\n');
  await app.shutdown();
  const restarted = fx.app(options);
  assert.equal(restarted.snapshotRefreshService.state().targets.find(t => t.node_id === n.id).machine_id, 'alpha');
  restarted.services.nodeService.deleteNode(n.id);
  assert.equal((await request(restarted).get('/api/observe/snapshots/alpha').set('Cookie',COOKIE)).status,404);
});

for (const concurrent of [null, 'before removal', 'before install']) test(
  concurrent ? `repair of a corrupt export preserves a manual writer ${concurrent}`
    : 'explicit adoption repairs a corrupt existing snapshot with validated collection output', async t => {
    const fx = setup(t);
    await fx.service.shutdown();
    const dest = path.join(fx.dir, 'alpha.json');
    fs.writeFileSync(dest, '{corrupt');
    const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options,
      env: { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: '[]' } } });
    const node = app.services.nodeService.createNode({ name: 'workstation', kind: 'ssh', ssh_user: 'u',
      ssh_host: 'h', exposed_roots: ['/work'], snapshot_machine_id: 'alpha' });
    const manual = Buffer.concat([fx.original, Buffer.from('\n\n')]);
    if (concurrent === 'before removal') {
      const renamed = fs.renameSync;
      const exported = path.join(fx.dir, '.manual.tmp');
      fs.writeFileSync(exported, manual);
      t.mock.method(fs, 'renameSync', (source, destination) => {
        if (source === dest) renamed(exported, dest);
        return renamed(source, destination);
      });
    } else if (concurrent === 'before install') {
      const linked = fs.linkSync;
      t.mock.method(fs, 'linkSync', (source, destination) => {
        if (destination === dest) fs.writeFileSync(dest, manual, { flag: 'wx' });
        return linked(source, destination);
      });
    }
    const service = app.snapshotRefreshService;
    const target = () => service.state().targets.find(t => t.node_id === node.id);
    service.refresh([target().name]);
    await service.settled();
    assert.deepEqual(target().last_result, { code: concurrent ? 'machine_unlinked' : 'ok' });
    assert.equal(target().machine_id, concurrent ? null : 'alpha');
    const expected = concurrent ? manual : Buffer.concat([fx.original, Buffer.from('\n')]);
    assert.ok(fs.readFileSync(dest).equals(expected), 'canonical bytes must match the winning snapshot');
  });

async function configuredFleetNode(t, readerOptions = {}, refreshOptions = {}) {
  const fx = setup(t);
  await fx.service.shutdown();
  const dbPath = path.join(fx.root, 'fleet.sqlite');
  const startApp = (host, envOverrides = {}) => fx.app({ dbPath, snapshotRefreshServiceOptions: { ...fx.options, ...refreshOptions,
    env: { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([
      { name: 'codev2', kind: 'ssh', host, machineId: 'alpha', ...readerOptions },
    ]), ...envOverrides },
  } });
  const app = startApp('codev@h2');
  app.services.nodeService.updateNode('local', { can_execute: 0, files_only: 1 });
  const node = app.services.nodeService.createNode({ name: 'codev2', kind: 'ssh', ssh_user: 'codev',
    ssh_host: 'h2', exposed_roots: ['/work'] });
  const service = app.snapshotRefreshService;
  assert.deepEqual(service.state().targets.map(t => [t.name, t.node_id]), [['codev2', node.id]]);
  service.refresh();
  await service.settled();
  assert.equal(service.state().targets[0].last_result.code, 'ok');
  return { app, node, startApp, service, log: fx.log };
}

test('an execution-disabled Fleet endpoint blocks its configured snapshot target before any pin', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const env = { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([
    { name: 'codev2', kind: 'ssh', host: 'codev@h2', machineId: 'm2' },
  ]) };
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options, env } });
  const node = app.services.nodeService.createNode({ name: 'codev2', kind: 'ssh', ssh_user: 'codev',
    ssh_host: 'h2', exposed_roots: ['/work'], can_execute: 0 });
  const service = app.snapshotRefreshService;
  const { targets, inactive_devices } = service.state();
  assert.equal(inactive_devices.find(item => item.node_id === node.id).machine_id, null);
  service.refresh();
  await service.settled();
  const calls = fs.readFileSync(fx.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual({
    listed: targets.some(target => target.name === 'codev2'),
    collected: calls.some(call => call.args.includes('codev@h2')),
  }, { listed: false, collected: false });
});

test('an inactive Fleet duplicate blocks the configured endpoint even when another node can execute', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const env = { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([
    { name: 'configured', kind: 'ssh', host: 'u@h', machineId: 'alpha', remoteNode: '/opt/configured/node' },
  ]) };
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options, env } });
  const nodes = app.services.nodeService;
  nodes.updateNode('local', { can_execute: 0, files_only: 1 });
  const endpoint = { kind: 'ssh', ssh_user: 'u', ssh_host: 'h', exposed_roots: ['/work'] };
  const active = nodes.createNode({ ...endpoint, name: 'active' });
  nodes.createNode({ ...endpoint, name: 'inactive', can_execute: 0, files_only: 1 });
  const service = app.snapshotRefreshService;
  assert.deepEqual(service.state().targets, []);
  assert.throws(() => service.refresh(), { code: 'snapshot_targets_unset' });
  assert.equal(fs.existsSync(fx.log), false);

  nodes.updateNode(active.id, { snapshot_machine_id: 'alpha' });
  const [target] = service.state().targets;
  assert.equal(target.node_id, active.id);
  assert.notEqual(target.name, 'configured');
  service.refresh();
  await service.settled();
  assert.deepEqual(service.state().targets[0].last_result, { code: 'ok' });
  assert.equal(JSON.parse(fs.readFileSync(fx.log, 'utf8')).args.includes('--remote-node'), false);
});

test('an invalid Fleet prefix leaves the configured target on the default remote PATH', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const env = { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([
    { name: 'configured', kind: 'ssh', host: 'u@h', machineId: 'alpha' },
  ]) };
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options, env } });
  const nodes = app.services.nodeService;
  nodes.updateNode('local', { can_execute: 0, files_only: 1 });
  const node = nodes.createNode({ name: 'workstation', kind: 'ssh', ssh_user: 'u',
    ssh_host: 'h', exposed_roots: ['/work'], node_prefix: 'relative/bin' });
  const service = app.snapshotRefreshService;
  async function assertFallback() {
    service.refresh();
    await service.settled();
    const targets = service.state().targets;
    const fleet = targets.find(t => t.node_id === node.id);
    const configured = targets.find(t => t.name === 'configured');
    assert.deepEqual(fleet.last_result, { code: 'invalid_node_prefix' });
    assert.equal(configured?.node_id, undefined);
    assert.deepEqual(configured?.last_result, { code: 'ok' });
    const { args } = JSON.parse(fs.readFileSync(fx.log, 'utf8').trim().split('\n').at(-1));
    assert.deepEqual(args.slice(0, 4), ['remote', '--host', 'u@h', 'snapshot']);
  }
  await assertFallback();
  nodes.updateNode(node.id, { node_prefix: '/opt/node/bin' });
  service.refresh();
  await service.settled();
  assert.equal(service.state().targets.find(t => t.node_id === node.id).machine_id, 'alpha');
  nodes.updateNode(node.id, { node_prefix: 'relative/bin' });
  await assertFallback();
});

test('configured snapshot collection and history survive deletion of the matching Fleet node', async t => {
  const { app, node, service, log } = await configuredFleetNode(t);
  app.services.nodeService.deleteNode(node.id);
  const detail = await request(app).get('/api/observe/snapshots/alpha').set('Cookie', COOKIE);
  assert.equal(detail.status, 200);
  assert.deepEqual(service.state().targets.map(t => [t.name, t.node_id]), [['codev2', undefined]]);
  service.refresh();
  await service.settled();
  assert.equal(service.state().targets[0].last_result.code, 'ok');
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
});

test('configured takeover waits for a deleted Fleet collection that ignores cancellation', async t => {
  const fakePid = 123456789;
  let spawns = 0, termIgnored = false, reaped = false;
  const { app, node, service } = await configuredFleetNode(t, {}, {
    spawn(command, argv, options) {
      if (++spawns !== 2) return spawn(command, argv, options);
      const child = new EventEmitter();
      child.pid = fakePid;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      return child;
    },
    reapOptions: { termMs: 1000, pollMs: 5, kill(pid, signal) {
      if (pid !== -fakePid) return process.kill(pid, signal);
      if (signal === 'SIGTERM') termIgnored = true;
      if (signal === 'SIGKILL') reaped = true;
      if (reaped) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    } },
  });
  service.refresh();
  await until(() => spawns === 2);
  app.services.nodeService.deleteNode(node.id);
  try {
    service.refresh(['codev2']);
    await until(() => termIgnored);
    assert.equal(spawns, 2);
    assert.deepEqual(service.state().targets[0].last_result, { code: 'previous_collection_pending' });
  } finally {
    reaped = true;
    await service.settled();
  }
  service.refresh(['codev2']);
  await service.settled();
  assert.equal(spawns, 3);
  assert.deepEqual(service.state().targets[0].last_result, { code: 'ok' });
});

test('a live Fleet owner collects once with configured reader options after the SSH host changes', async t => {
  const { app, node, startApp, log } = await configuredFleetNode(t, {
    remoteNode: '/opt/node/bin/node', orcaBin: '/opt/orca/bin/orca', label: 'reader-label',
  });
  await app.shutdown();
  const restarted = startApp('codev2');
  const service = restarted.snapshotRefreshService;
  assert.deepEqual(service.state().targets.map(t => [t.machine_id, t.node_id]), [['alpha', node.id]]);
  service.refresh();
  await service.settled();
  assert.equal(service.state().targets[0].last_result.code, 'ok');
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  const readerArgs = args => args.filter((arg, i) => arg !== '--out-dir' && args[i - 1] !== '--out-dir');
  const expected = ['remote', '--host', 'codev@h2', '--remote-node', '/opt/node/bin/node',
    'snapshot', '--label', 'reader-label', '--orca-bin', '/opt/orca/bin/orca'];
  assert.deepEqual(calls.map(call => readerArgs(call.args)), [expected, expected]);

  await restarted.shutdown();
  const withPrefix = startApp('codev2', { PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([
    { name: 'codev2', kind: 'ssh', host: 'codev2', machineId: 'alpha', orca: true, label: 'reader-label' },
  ]) });
  withPrefix.services.nodeService.updateNode(node.id, { node_prefix: '/opt/tools:/opt/node/bin' });
  const prefixService = withPrefix.snapshotRefreshService;
  prefixService.refresh();
  await prefixService.settled();
  assert.equal(prefixService.state().targets[0].last_result.code, 'ok');
  const last = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1));
  assert.deepEqual(readerArgs(last.args), ['remote', '--host', 'codev@h2', '--remote-path-prefix', '/opt/tools:/opt/node/bin',
    'snapshot', '--label', 'reader-label', '--orca']);
});

test('an invalid refresh interval leaves configured history visible after its Fleet pin is orphaned', async t => {
  const { app, node, startApp } = await configuredFleetNode(t);
  app.services.nodeService.deleteNode(node.id);
  await app.shutdown();
  const restarted = startApp('codev@h2', { PALANTIR_SNAPSHOT_REFRESH_MS: 'invalid' });
  const { enabled, code } = restarted.snapshotRefreshService.state();
  assert.deepEqual({ enabled, code }, { enabled: false, code: 'snapshot_refresh_config_invalid' });
  assert.equal((await request(restarted).get('/api/observe/snapshots/alpha').set('Cookie', COOKIE)).status, 200);
});

test('a configured Node binary overrides an invalid Fleet prefix for snapshots and answers', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const answerLog = path.join(fx.root, 'answers.log');
  const env = { ...fx.env, FAKE_ANSWER_LOG: answerLog, PALANTIR_SNAPSHOT_TARGETS: JSON.stringify([
    { name: 'configured', kind: 'ssh', host: 'u@h', machineId: 'alpha', remoteNode: '/opt/node/bin/node' },
  ]) };
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options, env },
    answerQueryServiceOptions: { env, scriptPath: path.join(path.dirname(SCRIPT), 'fake-answer-cli.cjs') } });
  const node = app.services.nodeService.createNode({ name: 'workstation', kind: 'ssh', ssh_user: 'u', ssh_host: 'h',
    exposed_roots: ['/work'], node_prefix: 'relative/bin' });
  const service = app.snapshotRefreshService;
  service.refresh(['configured']);
  await service.settled();
  assert.deepEqual(service.state().targets.find(t => t.node_id === node.id).last_result, { code: 'ok' });
  const { body } = await request(app).get('/api/observe/snapshots').set('Cookie', COOKIE);
  const record = body.snapshots.find(item => item.machine_id === 'alpha');
  const instruction = fx.alpha.instructions[0];
  const answer = await request(app).get('/api/observe/answers?' + new URLSearchParams({
    machine: 'alpha', key: instruction.session_key, instruction: instruction.id, rev: record.sha256,
  })).set('Cookie', COOKIE);
  assert.equal(answer.body.status, 'final');
  for (const log of [fx.log, answerLog]) {
    const { args } = JSON.parse(fs.readFileSync(log, 'utf8').trim());
    assert.deepEqual(args.slice(0, 5), ['remote', '--host', 'u@h', '--remote-node', '/opt/node/bin/node']);
    assert.equal(args.includes('--remote-path-prefix'), false);
  }
});

test('Fleet collection forwards all Node PATH prefixes and reports invalid prefixes separately', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  fs.unlinkSync(path.join(fx.dir, 'alpha.json'));
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options,
    env: { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: '[]' } } });
  const nodes = app.services.nodeService;
  const service = app.snapshotRefreshService;
  const node = nodes.createNode({ name: 'workstation', kind: 'ssh', ssh_user: 'codev',
    ssh_host: 'h2', exposed_roots: ['/work'], node_prefix: '/opt/claude/bin:/opt/node/bin' });
  const target = () => service.state().targets.find(t => t.node_id === node.id);
  async function collect() {
    service.refresh([target().name]);
    await service.settled();
    return target().last_result.code;
  }
  assert.equal(await collect(), 'ok');
  const calls = fs.readFileSync(fx.log, 'utf8');
  assert.deepEqual(JSON.parse(calls.trim()).args.slice(0, 5),
    ['remote', '--host', 'codev@h2', '--remote-path-prefix', '/opt/claude/bin:/opt/node/bin']);
  for (const node_prefix of ['relative/bin', '/opt/bin:relative/bin', '/opt/bin:/opt/$(node)']) {
    nodes.updateNode(node.id, { node_prefix });
    assert.equal(await collect(), 'invalid_node_prefix', node_prefix);
    assert.equal(fs.readFileSync(fx.log, 'utf8'), calls);
  }
});

test('a filename and ID disagreement on first Fleet collection is invalid output without an expected ID', async t => {
  const fx = setup(t);
  await fx.service.shutdown();
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options,
    env: { ...fx.env, PALANTIR_SNAPSHOT_TARGETS: '[]' },
    spawn(command, args) {
      assert.equal(command, process.execPath);
      assert.equal(args[0], SCRIPT);
      const dir = args[args.indexOf('--out-dir') + 1];
      fs.writeFileSync(path.join(dir, 'beta.json'), fx.original);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => { child.emit('exit', 0); child.emit('close', 0); });
      return child;
    },
  } });
  const nodes = app.services.nodeService;
  const service = app.snapshotRefreshService;
  const node = nodes.createNode({ name: 'workstation', kind: 'ssh', ssh_user: 'codev',
    ssh_host: 'h2', exposed_roots: ['/work'] });
  const target = () => service.state().targets.find(t => t.node_id === node.id);
  async function collect() {
    assert.equal(target().machine_id, null);
    service.refresh([target().name]);
    await service.settled();
    fx.unchanged();
    return target().last_result.code;
  }
  assert.equal(await collect(), 'invalid_output');
  nodes.updateNode(node.id, { snapshot_machine_id: 'alpha' });
  assert.equal(await collect(), 'invalid_output');
  nodes.updateNode(node.id, { snapshot_machine_id: 'beta' });
  assert.equal(await collect(), 'machine_mismatch');
});

test('three arbitrary SSH registrations collect independent Claude and Codex histories together', async t => {
  const fx = setup(t); await fx.service.shutdown();
  const hosts = ['design-01', 'writer-27', 'render-12'];
  const inputs = new Map();
  for (const [index, name] of hosts.entries()) {
    const sample = index === 1 ? fx.beta : fx.alpha;
    const previous = sample.machine.id;
    const snapshot = JSON.parse(JSON.stringify(sample).replaceAll(previous + ':', name + ':'));
    snapshot.machine.id = name;
    const file = path.join(fx.root, name+'.input');
    fs.writeFileSync(file, JSON.stringify(snapshot));
    inputs.set('team@'+name, file);
  }
  const app = fx.app({ snapshotRefreshServiceOptions: { ...fx.options,
    env: { ...fx.env, PALANTIR_SNAPSHOT_TARGETS:'[]' },
    spawn(command, argv, options) {
      const input = inputs.get(argv[argv.indexOf('--host')+1]);
      assert.ok(input);
      return spawn(command, argv, { ...options, env:{ ...options.env, FAKE_REFRESH_INPUT:input } });
    } } });
  const nodes = app.services.nodeService;
  for (const name of hosts) nodes.createNode({ name, kind:'ssh',ssh_host:name,ssh_user:'team',exposed_roots:['/workspace'] });
  const service = app.snapshotRefreshService;
  const registered = () => service.state().targets.filter(t => hosts.includes(t.display_name));
  assert.equal(registered().length,3);
  service.refresh(registered().map(t => t.name));
  await service.settled();
  for (const t of registered()) {
    assert.equal(t.last_result.code,'ok');
    assert.equal(t.machine_id,t.display_name);
    const detail = await request(app).get('/api/observe/snapshots/'+t.machine_id).set('Cookie', COOKIE);
    assert.equal(detail.status,200);
    assert.ok(detail.body.sessions.length);
    assert.ok(detail.body.sessions.every(s => s.key.startsWith(t.machine_id+':') &&
      s.provider === (t.machine_id === 'writer-27' ? 'codex' : 'claude')));
  }
});
