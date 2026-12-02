const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const Database = require('better-sqlite3');
const { isSpawnGuardActive } = require('../utils/spawnGuard');

const oldSha = 'a'.repeat(40);
const newSha = 'b'.repeat(40);
const token = 'private-env-token-fixture';
const socketUnit = 'palantir-console.socket';
const serviceUnit = 'palantir-console.service';
const counts = { c1: 0, work: 0, codex_turn: 0, owned: 0, snapshot: 0, answer: 0,
  agent_runs: 0, schedules: 0, reaping: 0, http: 0 };
const services = { agentApi: false, operatorScheduler: false, memoryDistillScheduler: false, owned: { protocol_generation: 1 } };
const deployArgs = ['deploy', newSha, '--foreground'];
const unit = (...argv) => ['systemctl', '--user', ...argv];

function createDb(file) {
  const db = new Database(file);
  db.exec("CREATE TABLE schema_version (version INTEGER, checksum TEXT); INSERT INTO schema_version VALUES (1, 'ok')");
  db.close();
}

async function fixture(t, options = {}) {
  const { deployCli, acquireLock } = {
    ...await import('../../scripts/deploy/deploy.mjs'), ...await import('../../scripts/deploy/database.mjs'),
  };
  const { readSettings } = await import('../../scripts/deploy/common.mjs');
  const { healthProbe } = await import('../../scripts/deploy/probes.mjs');
  assert.equal(isSpawnGuardActive(), true);
  const home = fs.mkdtempSync('/tmp/pd-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const events = [];
  const printed = [];
  const old = { state: 'accepting', bootId: 'old-boot', gitShaFull: oldSha, deployId: null,
    ready: true, inflight: { ...counts }, aborted: 0, services: structuredClone(services) };
  let status = old;
  let socketState = 'active';
  let unitState = 'active';
  let time = 100_000;
  let restarting = 0;
  let releaseCheck;
  const httpServer = http.createServer((req, response) => {
    events.push(['probe', req.url, status?.state]);
    assert.equal(req.url, '/api/health');
    assert.equal(req.headers.authorization, undefined);
    if (options.healthFails && status?.gitShaFull === newSha) return response.writeHead(503).end();
    const { gitShaFull, bootId, state: control, ready } = status ?? {};
    if (options.swapBootDuringHeldHealth && control === 'held') status = { ...status, bootId: 'different-held-boot' };
    const reportedBoot = options.wrongBootInAcceptingHealth && gitShaFull === newSha && control === 'accepting'
      ? 'unverified-http-boot' : bootId;
    response.end(JSON.stringify({ status: 'ok', gitShaFull, bootId: reportedBoot, control, ready, listenMode: 'socket' }));
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  t.after(() => new Promise(resolve => httpServer.close(resolve)));
  const envFile = path.join(home, 'server.env');
  const dbFile = path.join(home, 'production.sqlite');
  const controlSocket = path.join(home, 'control.sock');
  const shRuntime = path.join(home, 'sh1');
  fs.writeFileSync(envFile, [
    'HOST=127.0.0.1', `PORT=${httpServer.address().port}`, `PALANTIR_DB=${dbFile}`,
    `PALANTIR_TOKEN=${token}`, `PALANTIR_CONTROL_SOCKET=${controlSocket}`,
    `PALANTIR_SESSION_HOST_RUNTIME_DIR=${shRuntime}`, '',
  ].join('\n'));
  const settings = readSettings({ home, envFile });
  old.dbPath = dbFile;
  for (const dir of [settings.deployDir, settings.releases, settings.repo]) fs.mkdirSync(dir, { recursive: true });
  createDb(dbFile);

  function writeCandidate(directory, sha, installed) {
    const dbDir = path.join(directory, 'server/db');
    const serviceDir = path.join(directory, 'server/services');
    fs.mkdirSync(path.join(dbDir, 'migrations'), { recursive: true });
    fs.mkdirSync(serviceDir, { recursive: true });
    fs.mkdirSync(path.join(directory, 'server/sessionHost'));
    fs.writeFileSync(path.join(dbDir, 'migrations/001_base.sql'), 'select 1;');
    fs.copyFileSync(path.join(__dirname, 'fixtures/deploy/database.cjs'), path.join(dbDir, 'database.js'));
    fs.writeFileSync(path.join(serviceDir, 'snapshotTargets.js'), 'exports.parseSnapshotTargets = x => JSON.parse(x || "[]");');
    fs.writeFileSync(path.join(serviceDir, 'actorTokenPolicy.js'), 'exports.resolveActorTokenPolicy = () => {};');
    fs.writeFileSync(path.join(directory, 'server/sessionHost/protocol.js'), 'exports.PROTOCOL_GENERATION = 1;');
    fs.symlinkSync(path.resolve(__dirname, '../../node_modules'), path.join(directory, 'node_modules'));
    if (installed) fs.writeFileSync(path.join(directory, '.git-palantir-installed'), sha + '\n');
  }
  const release = sha => path.join(settings.releases, sha);
  writeCandidate(release(oldSha), oldSha, true);
  if (!options.uninstalled) writeCandidate(release(newSha), newSha, true);
  const current = () => path.basename(fs.readlinkSync(settings.current));
  const switchTo = sha => {
    fs.rmSync(settings.current, { force: true });
    fs.symlinkSync(path.join('releases', sha), settings.current);
  };
  switchTo(oldSha);

  const server = net.createServer(connection => {
    let buffer = '';
    connection.setEncoding('utf8');
    connection.on('error', () => {});
    connection.on('data', data => {
      buffer += data;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      const message = JSON.parse(buffer.slice(0, end));
      events.push(['control', message.cmd, ...Object.entries(message).filter(([key]) => key !== 'cmd')]);
      let response;
      if (!status) return connection.destroy();
      switch (message.cmd) {
        case 'status':
          assert.deepEqual(Object.keys(message), ['cmd']);
          if (options.changeBeforeStop && fs.existsSync(settings.intent)
            && JSON.parse(fs.readFileSync(settings.intent)).phase === 'maintenance_stopping') {
            status = options.changeBeforeStop(status);
          }
          response = status;
          break;
        case 'drain':
          assert.deepEqual(Object.keys(message), ['cmd', 'deployId', 'deadlineMs']);
          assert.equal(JSON.parse(fs.readFileSync(settings.intent)).phase, 'draining');
          assert.ok(message.deadlineMs > time);
          status = { ...status, state: 'draining', deployId: message.deployId };
          response = { ok: true };
          break;
        case 'cancel':
          assert.deepEqual(Object.keys(message), ['cmd', 'deployId']);
          assert.equal(current(), oldSha);
          status = { ...status, state: 'accepting', deployId: null };
          response = { ok: true };
          break;
        case 'commit':
          assert.deepEqual(Object.keys(message), ['cmd', 'deployId']);
          assert.equal(current(), newSha);
          assert.equal(JSON.parse(fs.readFileSync(settings.intent)).phase, 'committing');
          if (options.notIdle) response = { error: 'not_idle' };
          else {
            status = { ...status, state: 'committed', aborted: 2 };
            response = { committed: true, aborted: 2, closedAt: time - 10 };
          }
          break;
        case 'admit':
          assert.deepEqual(Object.keys(message), ['cmd', 'deployId', 'bootId']);
          assert.equal(status.state, 'held');
          assert.equal(message.bootId, status.bootId);
          const intent = JSON.parse(fs.readFileSync(settings.intent));
          assert.deepEqual(intent.admitSentFor, {
            sha: status.gitShaFull, bootId: status.bootId,
          });
          options.onAdmit?.(intent);
          if (options.rejectAdmit) {
            response = { error: 'injected_admit_rejection' };
            break;
          }
          status = { ...status, state: 'accepting', deployId: message.deployId };
          if (options.swapBootAfterAdmit) status.bootId = 'unverified-control-boot';
          response = { ok: true };
          break;
        default: assert.fail('unexpected command ' + message.cmd);
      }
      // Deliberately split the line across writes.
      const line = JSON.stringify(response) + '\n';
      connection.write(line.slice(0, 2));
      connection.end(line.slice(2));
    });
  });
  server.listen(controlSocket);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  if (!options.noSh1) {
    const capability = 'local-sh1-capability-fixture';
    fs.mkdirSync(shRuntime);
    fs.writeFileSync(path.join(shRuntime, 'capability'), capability);
    let handshake = 0;
    const sh1 = net.createServer(connection => {
      connection.setEncoding('utf8');
      let buffer = '';
      connection.on('error', () => {});
      connection.on('data', data => {
        buffer += data;
        if (!buffer.includes('\n')) return;
        assert.deepEqual(JSON.parse(buffer), { type: 'hello', capability });
        events.push(['sh1', 'hello']);
        const generation = options.sh1Generations?.[handshake++] ?? 1;
        connection.end(JSON.stringify({ type: 'hello', protocol_generation: generation }) + '\n');
      });
    });
    sh1.listen(path.join(shRuntime, 'host.sock'));
    await once(sh1, 'listening');
    t.after(() => new Promise(resolve => sh1.close(resolve)));
  }

  const beforeRestart = { promise: new Promise(resolve => { releaseCheck = resolve; }), release: releaseCheck };
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  const run = async (command, argv, runOptions) => {
    assert.equal(typeof command, 'string');
    assert.equal(argv.some(arg => arg.includes(token)), false);
    assert.equal(JSON.stringify(runOptions).includes(token), false);
    events.push([command, ...argv]);
    if (command === 'systemd-run') return {};
    if (command === 'git') {
      const [verb, sub, , target, sha] = argv;
      if (verb === 'rev-parse') {
        if (argv.at(-1) === 'HEAD') return { stdout: path.basename(runOptions.cwd) + '\n' };
        return { stdout: argv.at(-1).startsWith('a') ? oldSha + '\n' : newSha + '\n' };
      }
      if (verb === 'merge-base') return {};
      if (verb === 'worktree' && sub === 'add') return writeCandidate(target, sha, false);
      if (verb === 'worktree' && sub === 'remove') {
        await options.beforeRemove?.();
        return fs.rmSync(target, { recursive: true, force: true });
      }
    }
    if (command === settings.node) {
      if (argv[1] === 'ci') {
        assert.ok(runOptions.env.NODE_EXTRA_CA_CERTS);
        assert.ok(runOptions.env.PATH.startsWith(path.dirname(settings.node)));
      } else {
        assert.ok(argv.includes('--permission'));
        assert.equal(runOptions.env.PALANTIR_LISTEN_MODE, 'direct');
        assert.equal(runOptions.env.HOME, runOptions.cwd);
        assert.equal(runOptions.env.NODE_EXTRA_CA_CERTS, undefined);
      }
      return {};
    }
    assert.equal(command, 'systemctl');
    assert.equal(runOptions.env.NODE_EXTRA_CA_CERTS, undefined);
    const action = argv[1];
    if (action === 'show') {
      const name = argv.at(-1);
      if (argv[2] === '--property=EnvironmentFiles') {
        return { stdout: options.unitEnvironment ?? `${envFile} (ignore_errors=no)\n` };
      }
      if (argv[2] === '--all') {
        assert.equal(argv[3], '--property=ActiveState,SubState,Job');
        const active = name === serviceUnit ? unitState : socketState;
        const sub = active === 'active' ? (name === serviceUnit ? 'running' : 'listening')
          : active === 'activating' ? (options.activatingSub ?? 'auto-restart') : 'dead';
        const state = { active, sub,
          job: '', ...options.unitDetails?.[name] };
        return { stdout: `ActiveState=${state.active}\nSubState=${state.sub}\nJob=${state.job}\n` };
      }
      if (argv[2] === '--property=ControlGroup') {
        return { stdout: options.sharedCgroup ? '/shared' : `/user.slice/${name}` };
      }
      return { stdout: name === serviceUnit ? unitState : name === socketUnit ? socketState : options.sh1UnitState ?? 'inactive' };
    }
    if (action === 'reset-failed') {
      if (options.acceptingOnReset) {
        status = { ...(status ?? { ...old, bootId: 'candidate-reappeared', gitShaFull: newSha }), state: 'accepting' };
      }
      return {};
    }
    if (action === 'stop') {
      status = null;
      socketState = unitState = 'inactive';
      return {};
    }
    if (['restart', 'start'].includes(action)) {
      if (options.pauseRestart && !restarting) {
        beforeRestart.release();
        await blocked;
      }
      restarting++;
      const sha = current();
      if (sha === newSha && options.startFailed) {
        status = null;
        unitState = options.startFailed === 'activating' ? 'activating' : 'failed';
        return {};
      }
      unitState = socketState = 'active';
      const candidate = sha === newSha;
      status = { ...old, gitShaFull: sha, bootId: 'boot-' + restarting,
        state: candidate && options.accepting ? 'accepting' : 'held',
        ready: !candidate || !options.failed, deployId: null };
      return {};
    }
    assert.fail('unexpected fake command: ' + argv.join(' '));
  };
  return {
    settings, events, printed, old, release, current, switchTo, acquireLock, beforeRestart, unblock,
    setStatus(value) { status = value; },
    setUnit(value) { unitState = value; },
    setSocket(value) { socketState = value; },
    state: () => status,
    get history() {
      return fs.readFileSync(settings.history, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    },
    intent(phase, extra) {
      fs.writeFileSync(settings.intent, JSON.stringify({
        phase, deployId: 'test-deploy', from: oldSha, to: newSha, oldBootId: old.bootId, ...extra,
      }));
    },
    cli(argv = deployArgs, extra = {}) {
      return deployCli(argv, { settings, run, deployId: 'test-deploy', print: msg => printed.push(msg),
        drainMs: 4, verifyMs: 5, pollMs: 1, now: () => time, sleep: async ms => { time += ms; },
        overflows: () => time > 100_000 ? 10 : 9, probe: healthProbe, ...extra });
    },
  };
}

const ops = fixture => fixture.events.filter(event => event[0] === 'control').map(event => event[1]);
const ctl = (command, ...fields) => ['control', command, ...fields];
const show = name => unit('show', '--property=ActiveState', '--value', name);
const showEnv = unit('show', '--property=EnvironmentFiles', '--value', serviceUnit);
const details = name => unit('show', '--all', '--property=ActiveState,SubState,Job', name);

test('dry-run with an installed candidate leaves the tree and app untouched', async t => {
  const f = await fixture(t);
  const before = fs.readdirSync(f.settings.deployDir);
  const result = await f.cli([...deployArgs, '--dry-run', '--no-install']);
  assert.equal(result.result, 'dry_run');
  assert.deepEqual(fs.readdirSync(f.settings.deployDir), before);
  assert.equal(f.current(), oldSha);
  assert.deepEqual(ops(f), ['status']);
});

test('dry-run installs only into a temporary worktree and reports unfinished intent', async t => {
  const f = await fixture(t, { uninstalled: true });
  assert.equal((await f.cli([...deployArgs, '--dry-run'])).result, 'dry_run');
  assert.deepEqual(fs.readdirSync(f.settings.deployDir), []);
  assert.deepEqual(fs.readdirSync(f.settings.releases), [oldSha]);
  const add = f.events.find(event => event[1] === 'worktree' && event[2] === 'add');
  assert.deepEqual(f.events.at(-1), ['git', 'worktree', 'remove', '--force', add[4]]);
  assert.equal(fs.existsSync(add[4]), false);
  f.intent('draining');
  f.events.length = 0;
  assert.equal((await f.cli([...deployArgs, '--dry-run'])).result, 'recovery_required');
  assert.deepEqual(f.events, []);
  assert.ok(fs.existsSync(f.settings.intent));
});

test('rejects an active unsupported profile', async t => {
  const f = await fixture(t);
  for (const name of ['agentApi', 'operatorScheduler', 'memoryDistillScheduler']) {
    f.setStatus({ ...f.old, services: { ...services, [name]: true } });
    await assert.rejects(f.cli(), /profile_unsupported/);
  }
  assert.ok(!ops(f).includes('drain'));
  assert.equal(f.current(), oldSha);
});

for (const [kind, sql] of [
  ['pending', 'DELETE FROM schema_version'],
  ['missing', "INSERT INTO schema_version VALUES (2, 'ok')"],
  ['checksumNull', 'UPDATE schema_version SET checksum = NULL'],
  ['checksumMismatch', "UPDATE schema_version SET checksum = 'wrong'"],
]) {
  test('refuses migrations with ' + kind, async t => {
    const f = await fixture(t);
    const db = new Database(f.settings.db);
    db.exec(sql);
    db.close();
    await assert.rejects(f.cli(), new RegExp(kind + '=1'));
    assert.deepEqual(ops(f), ['status']);
    assert.equal(f.current(), oldSha);
  });
}

test('refuses a candidate without planMigrations and mismatched SH1 generation', async t => {
  const f = await fixture(t);
  const database = path.join(f.release(newSha), 'server/db/database.js');
  fs.appendFileSync(database, '\nexports.planMigrations = undefined;\n');
  await assert.rejects(f.cli(), /migration_check_unavailable/);
  // A fresh candidate path avoids deliberately reloading an immutable release.
  const isolated = await fixture(t, { sh1Generations: [2] });
  await assert.rejects(isolated.cli(), /sh1_generation_mismatch/);
  assert.deepEqual(ops(isolated), ['status']);
});

test('refuses a malformed candidate migration filename before drain', async t => {
  const f = await fixture(t);
  const migrations = path.join(f.release(newSha), 'server/db/migrations');
  fs.writeFileSync(path.join(migrations, '001invalid.sql'), 'SELECT 1;');
  await assert.rejects(f.cli(), /invalidName=1/);
  assert.ok(!ops(f).includes('drain'));
});

test('drain deadline cancels and never restarts', async t => {
  const f = await fixture(t);
  f.old.inflight.c1 = 1;
  assert.equal((await f.cli()).result, 'drain_deadline');
  assert.equal(f.events.at(-1)[1], 'cancel');
  assert.equal(f.current(), oldSha);
  assert.equal(f.state().state, 'accepting');
  assert.ok(!f.events.some(event => ['restart', 'start'].includes(event[2])));
});

test('Codex alone may use the extended deadline', async t => {
  const f = await fixture(t);
  f.old.inflight.codex_turn = 1;
  assert.equal((await f.cli([...deployArgs, '--codex-wait', '1'], { pollMs: 100 })).result, 'drain_deadline');
  assert.deepEqual(f.events.find(event => event[1] === 'drain').at(-1), ['deadlineMs', 101_000]);
});

test('legacy runs, schedules and retained process groups block deploy commit', async t => {
  for (const kind of ['agent_runs', 'schedules', 'reaping']) {
    const f = await fixture(t);
    f.old.inflight[kind] = 1;
    assert.equal((await f.cli()).result, 'drain_deadline', kind);
    assert.ok(!ops(f).includes('commit'), kind);
  }
});

test('commit not_idle restores symlink before cancelling and never restarts', async t => {
  const f = await fixture(t, { notIdle: true });
  assert.equal((await f.cli()).result, 'not_idle');
  assert.deepEqual(ops(f), ['status', 'status', 'drain', 'status', 'commit', 'status', 'cancel']);
  assert.equal(f.current(), oldSha);
  assert.equal(f.state().state, 'accepting');
  assert.ok(!f.events.some(event => event[2] === 'restart'));
});

test('successful deploy follows the exact fake command and control sequence', async t => {
  const f = await fixture(t, { uninstalled: true });
  assert.equal((await f.cli()).result, 'deployed');
  const id = ['deployId', 'test-deploy'];
  assert.deepEqual(f.events, [
    showEnv,
    ['git', 'rev-parse', '--verify', newSha + '^{commit}'],
    ['git', 'merge-base', '--is-ancestor', newSha, 'origin/main'],
    show(socketUnit), ctl('status'), ['probe', '/api/health', 'accepting'],
    ['git', 'worktree', 'add', '--detach', f.release(newSha), newSha],
    [f.settings.node, path.join(path.dirname(f.settings.node), 'npm'), 'ci', '--omit=dev'],
    ['sh1', 'hello'],
    [f.settings.node, '--permission', '--allow-fs-read=*', f.events[9][3], '--allow-addons',
      path.resolve(__dirname, '../../scripts/deploy/smoke.cjs'), path.join(f.release(newSha), 'server/index.js')],
    ctl('status'), ctl('drain', id, ['deadlineMs', 100_004]), ctl('status'), ['sh1', 'hello'], ctl('commit', id),
    unit('restart', serviceUnit), ctl('status'), ['probe', '/api/health', 'held'], ctl('status'),
    ctl('admit', id, ['bootId', 'boot-1']), ctl('status'), ['probe', '/api/health', 'accepting'],
  ]);
  assert.equal(f.current(), newSha);
  assert.equal(fs.existsSync(f.settings.intent), false);
  assert.equal(f.history[0].gapMs, 10);
  assert.deepEqual(f.history[0].admitSentFor, { sha: newSha, bootId: 'boot-1' });
  assert.equal(f.history[0].aborted, 2);
  assert.equal(f.history[0].listenOverflowsDelta, 0);
  assert.equal(f.printed.join('\n').includes(token), false);
});

test('a held candidate that does not pass verification rolls back and admits old', async t => {
  const f = await fixture(t, { healthFails: true });
  assert.equal((await f.cli()).result, 'rolled_back');
  assert.equal(f.current(), oldSha);
  assert.equal(f.state().gitShaFull, oldSha);
  assert.equal(f.state().state, 'accepting');
  assert.deepEqual(f.events.filter(event => ['restart', 'reset-failed'].includes(event[2])), [
    unit('restart', serviceUnit), unit('reset-failed', serviceUnit), unit('restart', serviceUnit),
  ]);
  assert.deepEqual(ops(f).slice(-2), ['admit', 'status']);
  assert.deepEqual(f.history[0].admitSentFor, { sha: oldSha, bootId: 'boot-2' });
});

test('a still-held candidate remains safe to roll back after the former admit timeout', async t => {
  const f = await fixture(t, { healthFails: true });
  // The fixture advances the verification clock through fake sleeps. Its
  // Unix socket still uses real timers, so allow the normal 1.5s status timeout.
  assert.equal((await f.cli(deployArgs, { drainMs: 1500, verifyMs: 310_000, pollMs: 100_000 })).result, 'rolled_back');
  const restart = f.events.findLastIndex(event => event[2] === 'restart');
  assert.deepEqual(f.events[restart - 1], ctl('status'));
  assert.equal(f.current(), oldSha);
});

test('an accepting candidate is never rolled back', async t => {
  const f = await fixture(t, { accepting: true, healthFails: true });
  assert.equal((await f.cli()).result, 'accepting_unverified');
  assert.equal(f.current(), newSha);
  assert.equal(f.state().state, 'accepting');
  assert.equal(f.events.filter(event => event[2] === 'restart').length, 1);
});

test('a candidate that starts accepting after rollback intent is written is never restarted', async t => {
  const f = await fixture(t, { healthFails: true, acceptingOnReset: true });
  await assert.rejects(f.cli(), /manual_recovery_required/);
  assert.equal(f.current(), newSha);
  assert.equal(f.state().state, 'accepting');
  assert.equal(JSON.parse(fs.readFileSync(f.settings.intent)).phase, 'rolling_back');
  assert.equal(f.events.filter(event => event[2] === 'restart').length, 1);
  assert.deepEqual(f.events.at(-1), ctl('status'));
});

test('deploy lock serializes concurrent runs across asynchronous steps', async t => {
  const f = await fixture(t, { pauseRestart: true });
  const first = f.cli();
  try {
    await f.beforeRestart.promise;
    await assert.rejects(f.cli(), /deploy_locked/);
  } finally { f.unblock(); }
  assert.equal((await first).result, 'deployed');
});

test('default launch uses a transient unit and never passes credentials on argv', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.cli(['deploy', newSha]), { result: 'scheduled', deployId: 'test-deploy' });
  assert.deepEqual(f.events, [[
    'systemd-run', '--user', '--unit=palantir-deploy-test-deploy', '--collect', '--property=Type=exec',
    '--setenv=PALANTIR_DEPLOY_ID=test-deploy', `--setenv=PALANTIR_DEPLOY_ENV_FILE=${f.settings.envFile}`,
    '--', f.settings.node, path.resolve(__dirname, '../../scripts/deploy/deploy.mjs'), 'deploy', newSha, '--foreground',
  ]]);
  assert.equal(f.printed.join('\n').includes(token), false);
});

test('install-units refuses wildcard and resolves all placeholders without leaking env values', async t => {
  const { installUnits } = await import('../../scripts/deploy/install-units.mjs');
  const f = await fixture(t);
  const { home, envFile } = f.settings;
  fs.appendFileSync(envFile, 'PALANTIR_ADMIT_TIMEOUT_MS=300000\n');
  const calls = [];
  const opts = { home, run: async (file, argv) => calls.push([file, ...argv]), print: msg => f.printed.push(msg) };
  for (const addr of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '*', '']) {
    await assert.rejects(installUnits(['--env-file', envFile, '--host', addr], opts), /wildcard_or_invalid_listen_address/);
  }
  const argv = [envFile, '--host', '::1', '--port', '4789', '--node', '/opt/pinned/bin/node',
    '--session-host-unit', 'sh1-test.service', '--session-host-runtime-dir', f.settings.shRuntime];
  const entries = await installUnits([...argv, '--dry-run'], opts);
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(path.join(home, '.config/systemd/user')), false);
  const units = Object.fromEntries(entries);
  assert.match(units[socketUnit], /ListenStream=\[::1\]:4789/);
  assert.match(units[serviceUnit], /ExecStart="\/opt\/pinned\/bin\/node" server\/index.js/);
  assert.match(units[serviceUnit], /PALANTIR_SESSION_HOST_UNIT=sh1-test.service/);
  assert.ok(units[serviceUnit].includes(`PALANTIR_SESSION_HOST_RUNTIME_DIR=${f.settings.shRuntime}`));
  assert.ok(units[serviceUnit].includes(`EnvironmentFile=${envFile}\n`));
  assert.ok(units[serviceUnit].includes(`PALANTIR_CONTROL_SOCKET=${f.settings.controlSocket}`));
  assert.match(units[serviceUnit], /^UnsetEnvironment=PALANTIR_ADMIT_TIMEOUT_MS$/m);
  assert.doesNotMatch(units[serviceUnit], /^Environment=.*PALANTIR_ADMIT_TIMEOUT_MS=/m);
  assert.doesNotMatch(f.printed.join('\n'), /@[A-Z_]+@|private-env-token-fixture/);
  await installUnits(argv, opts);
  assert.deepEqual(calls, [unit('daemon-reload')]);
  for (const [name, content] of entries) assert.equal(fs.readFileSync(path.join(home, '.config/systemd/user', name), 'utf8'), content);
});

for (const [phase, link] of [['draining', oldSha], ['switching', oldSha], ['switching', newSha], ['committing', newSha]]) {
  test(`recover ${phase} cancels the old boot before commit`, async t => {
    const f = await fixture(t);
    f.intent(phase);
    f.switchTo(link);
    f.setStatus({ ...f.old, state: 'draining', deployId: 'test-deploy' });
    assert.equal((await f.cli(['recover'])).result, 'cancelled');
    assert.equal(f.current(), oldSha);
    assert.deepEqual(ops(f).slice(-2), ['status', 'cancel']);
    assert.ok(!f.events.some(event => event[2] === 'restart'));
  });
}

for (const phase of ['draining', 'committing', 'restarting', 'rolling_back', 'admitted']) {
  test(`recover ${phase} keeps an accepting candidate on any boot`, async t => {
    const f = await fixture(t);
    f.intent(phase, { admitSentFor: { sha: newSha, bootId: 'previous-candidate-boot' } });
    f.switchTo(newSha);
    f.setStatus({ ...f.old, gitShaFull: newSha, state: 'accepting', bootId: 'different-boot' });
    assert.equal((await f.cli(['recover'])).result, 'accepting_unverified');
    assert.equal(f.current(), newSha);
    assert.ok(f.events.every(event => event[0] === 'control' && event[1] === 'status'));
    assert.equal(f.history[0].result, 'accepting_unverified');
    assert.equal(fs.existsSync(f.settings.intent), false);
  });
}

for (const state of ['failed', 'inactive', 'activating']) {
  test(`recover rolls back an unadmitted ${state} regular candidate and verifies old before admit`, async t => {
    const f = await fixture(t);
    f.intent('restarting');
    f.switchTo(newSha);
    f.setStatus(null);
    f.setUnit(state);
    const db = fs.readFileSync(f.settings.db);
    assert.equal((await f.cli(['recover'])).result, 'rolled_back');
    assert.equal(f.current(), oldSha);
    assert.equal(f.state().gitShaFull, oldSha);
    assert.equal(f.state().state, 'accepting');
    assert.deepEqual(fs.readFileSync(f.settings.db), db);
    assert.ok(f.events.some(event => event[0] === 'probe' && event[2] === 'held'));
    assert.deepEqual(f.events.find(event => event[1] === 'admit'), ctl('admit', ['deployId', 'test-deploy'], ['bootId', 'boot-1']));
    assert.ok(!f.events.some(event => event[2] === 'stop'));
  });
}

test('recovery keeps a candidate that reports accepting before the rollback restart', async t => {
  const f = await fixture(t, { acceptingOnReset: true });
  f.intent('restarting');
  f.switchTo(newSha);
  f.setStatus(null);
  f.setUnit('failed');
  assert.equal((await f.cli(['recover'])).result, 'accepting_unverified');
  assert.equal(f.current(), newSha);
  assert.ok(!f.events.some(event => event[2] === 'restart'));
  assert.equal(f.history[0].result, 'accepting_unverified');
  assert.equal(fs.existsSync(f.settings.intent), false);
});

async function assertReadOnlyRecovery(f) {
  const before = fs.readdirSync(f.settings.deployDir).sort();
  const intent = fs.readFileSync(f.settings.intent);
  const db = fs.readFileSync(f.settings.db);
  const link = fs.readlinkSync(f.settings.current);
  await assert.rejects(f.cli(['recover']), /manual_recovery_required/);
  assert.deepEqual(fs.readdirSync(f.settings.deployDir).sort(), before);
  assert.deepEqual(fs.readFileSync(f.settings.intent), intent);
  assert.deepEqual(fs.readFileSync(f.settings.db), db);
  assert.equal(fs.readlinkSync(f.settings.current), link);
  assert.ok(f.events.every(event => event[0] === 'probe' || (event[0] === 'control' && event[1] === 'status')
    || (event[0] === 'systemctl' && event[2] === 'show')));
  const report = JSON.parse(f.printed.find(line => line.startsWith('{')));
  assert.deepEqual(report.intent, JSON.parse(intent));
  assert.equal(report.readlinkCurrent, link);
  assert.ok(report.units[socketUnit].SubState);
  assert.ok(report.units[serviceUnit].SubState);
  assert.match(f.printed.join('\n'), /journalctl --user -u palantir-deploy-test-deploy/);
  assert.match(f.printed.join('\n'), /docs\/runbook-ocr2-ops\.md#중단된-배포-수동-복구/);
  return report;
}

for (const extra of [
  { admitSentFor: { sha: newSha, bootId: 'candidate-boot' } },
  { admitSentFor: { sha: oldSha, bootId: 'previous-boot' },
    previousAdmitSentFor: [{ sha: newSha, bootId: 'candidate-boot' }] },
  { admitBootId: 'legacy-candidate-boot' }, { admitBootId: null }, { acceptingObserved: true },
]) {
  test('recover preserves a failing regular candidate with recorded admission evidence ' + JSON.stringify(extra), async t => {
    const f = await fixture(t);
    f.intent('restarting', extra);
    f.switchTo(newSha);
    f.setStatus(null);
    f.setUnit('failed');
    const report = await assertReadOnlyRecovery(f);
    assert.equal(report.publicHealth.unavailable, 'no_responsive_active_app');
  });
}

test('regular recovery leaves a failed candidate alone after an admit sent only to the previous release', async t => {
  const f = await fixture(t);
  const earlier = { sha: oldSha, bootId: 'prior-rollback-boot' };
  f.intent('rolling_back', { admitSentFor: earlier });
  f.switchTo(newSha);
  f.setStatus(null);
  f.setUnit('failed');
  await assertReadOnlyRecovery(f);
});

test('recover checks history for prior acceptance before selecting a regular rollback', async t => {
  const f = await fixture(t);
  f.intent('restarting');
  fs.writeFileSync(f.settings.history, JSON.stringify({ deployId: 'test-deploy', result: 'accepting_unverified' }) + '\n');
  f.switchTo(newSha);
  f.setStatus(null);
  f.setUnit('failed');
  await assertReadOnlyRecovery(f);
});

test('recover checks history for an admit sent only to a previous boot', async t => {
  const f = await fixture(t);
  f.intent('restarting');
  fs.writeFileSync(f.settings.history, JSON.stringify({ deployId: 'test-deploy', result: 'rolled_back',
    admitSentFor: { sha: oldSha, bootId: 'already-admitted-previous' } }) + '\n');
  f.switchTo(newSha);
  f.setStatus(null);
  f.setUnit('failed');
  await assertReadOnlyRecovery(f);
});

test('recover reports a malformed intent and leaves it in place', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.settings.intent, 'truncated JSON');
  await assert.rejects(f.cli(['recover']), /manual_recovery_required/);
  assert.equal(fs.readFileSync(f.settings.intent, 'utf8'), 'truncated JSON');
  assert.equal(fs.existsSync(f.settings.lock), false);
  const report = JSON.parse(f.printed[0]);
  assert.deepEqual(report.intent, { error: 'invalid_deploy_intent' });
  assert.equal(report.units[serviceUnit].ActiveState, 'active');
});

for (const [label, phase, active, state] of [
  ['committed old boot', 'committing', 'active', 'committed'],
  ['held candidate', 'restarting', 'active', 'held'],
  ['failed unit after admitted', 'admitted', 'failed', null],
  ['missing control socket on active unit', 'restarting', 'active', null],
  ['ordinary activation', 'restarting', 'activating', null],
]) {
  test('recover reports ' + label + ' without changing state', async t => {
    const f = await fixture(t, { activatingSub: 'start' });
    f.intent(phase);
    f.switchTo(newSha);
    f.setUnit(active);
    f.setStatus(state === 'committed' ? { ...f.old, state, deployId: 'test-deploy' }
      : state ? { ...f.old, state, gitShaFull: newSha, bootId: 'held-boot' } : null);
    const report = await assertReadOnlyRecovery(f);
    if (state === 'held') {
      assert.equal(report.control.state, 'held');
      assert.equal(report.publicHealth.bootId, 'held-boot');
    }
  });
}

test('maintenance backs up, migrates, and verifies candidate before admitting', async t => {
  const f = await fixture(t);
  const result = await f.cli(['maintenance', newSha, '--foreground']);
  assert.equal(result.result, 'deployed');
  assert.equal(f.current(), newSha);
  assert.equal(f.state().state, 'accepting');
  assert.deepEqual(result.admitSentFor, { sha: newSha, bootId: 'boot-1' });
  assert.deepEqual(f.events.filter(event => ['stop', 'start', 'restart'].includes(event[2])), [
    unit('stop', socketUnit, serviceUnit), unit('start', socketUnit, serviceUnit),
  ]);
  assert.equal(hasCandidateMigration(f.settings.db), true);
  assert.equal(hasCandidateMigration(result.backup), false);
});

for (const [label, changeBeforeStop] of [
  ['inflight changes', status => ({ ...status, inflight: { ...status.inflight, work: 1 } })],
  ['drain expires', status => ({ ...status, state: 'accepting', deployId: null })],
]) {
  test('maintenance refuses to stop if ' + label + ' after the drain poll', async t => {
    const f = await fixture(t, { changeBeforeStop });
    const result = await f.cli(['maintenance', newSha, '--foreground']);
    assert.equal(result.result, 'drain_cancelled');
    assert.ok(!f.events.some(event => event[2] === 'stop'));
    assert.equal(f.current(), oldSha);
    assert.equal(f.state().state, 'accepting');
  });
}

test('maintenance drain deadline reserves enough time for the stop command', async t => {
  const f = await fixture(t);
  await f.cli(['maintenance', newSha, '--foreground']);
  const drain = f.events.find(event => event[1] === 'drain');
  assert.deepEqual(drain.at(-1), ['deadlineMs', 172_004]);
  const stop = f.events.findIndex(event => event[2] === 'stop');
  assert.deepEqual(f.events[stop - 1], ctl('status'));
});

function hasCandidateMigration(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'candidate_migration'").get());
  } finally { db.close(); }
}

function makeMigrationFailAfterWriting(f) {
  fs.appendFileSync(path.join(f.release(newSha), 'server/db/database.js'), `
const create = exports.createDatabase;
exports.createDatabase = file => {
  const database = create(file);
  return { ...database, migrate() { database.migrate(); throw new Error('failed migration'); } };
};
`);
}

test('live maintenance can restore a failed migration before starting the candidate', async t => {
  const f = await fixture(t, { onAdmit(intent) { assert.equal(intent.dbRollbackDecision, 'restored'); } });
  makeMigrationFailAfterWriting(f);
  const renameSync = fs.renameSync;
  const observed = [];
  const db = fs.realpathSync(f.settings.db);
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === db) {
      observed.push([f.current(), ...f.events.slice(-2)]);
      assert.equal(f.state(), null);
    }
    return renameSync(from, to);
  });
  let result;
  try { result = await f.cli(['maintenance', newSha, '--foreground']); }
  finally { mock.mock.restore(); }
  assert.equal(result.result, 'rolled_back');
  assert.deepEqual(observed, [[oldSha, details(socketUnit), details(serviceUnit)]]);
  assert.deepEqual(f.events.filter(event => ['stop', 'start'].includes(event[2])), [
    unit('stop', socketUnit, serviceUnit), unit('start', socketUnit, serviceUnit),
  ]);
  assert.equal(f.current(), oldSha);
  assert.equal(f.state().state, 'accepting');
  assert.deepEqual(result.admitSentFor, { sha: oldSha, bootId: 'boot-1' });
  assert.equal(hasCandidateMigration(f.settings.db), false);
  assert.equal(hasCandidateMigration(f.settings.db + '.before-restore-test-deploy'), true);
});

test('maintenance keeps migrations on a candidate already accepting', async t => {
  const f = await fixture(t, { accepting: true });
  const result = await f.cli(['maintenance', newSha, '--foreground']);
  assert.equal(result.result, 'accepting_unverified');
  assert.equal(f.current(), newSha);
  assert.equal(hasCandidateMigration(f.settings.db), true);
  assert.ok(!fs.existsSync(f.settings.db + '.before-restore-test-deploy'));
});

test('live maintenance leaves the DB intact when a candidate starts but fails verification', async t => {
  const f = await fixture(t, { healthFails: true });
  await assert.rejects(f.cli(['maintenance', newSha, '--foreground']), /manual_recovery_required/);
  assert.equal(f.current(), oldSha);
  assert.equal(f.state(), null);
  assert.equal(hasCandidateMigration(f.settings.db), true);
  assert.ok(!fs.existsSync(f.settings.db + '.before-restore-test-deploy'));
  assert.match(f.printed.join('\n'), /run the locked restore block/);
  assert.equal(f.events.filter(event => event[2] === 'start').length, 1);
  const pending = JSON.parse(fs.readFileSync(f.settings.intent));
  assert.equal(pending.admitSentFor, undefined);
  assert.equal(pending.dbRollbackDecision, undefined);
});

test('maintenance never records the DB as restored or admits old when the restore rename fails', async t => {
  const f = await fixture(t);
  makeMigrationFailAfterWriting(f);
  const db = fs.realpathSync(f.settings.db);
  const renameSync = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === db) throw new Error('injected restore failure');
    return renameSync(from, to);
  });
  try { await assert.rejects(f.cli(['maintenance', newSha, '--foreground']), /manual_recovery_required/); }
  finally { mock.mock.restore(); }
  const intent = JSON.parse(fs.readFileSync(f.settings.intent));
  assert.equal(intent.rollbackStep, 'restoring_database');
  assert.equal(intent.dbRollbackDecision, undefined);
  assert.equal(intent.admitSentFor, undefined);
  assert.equal(hasCandidateMigration(f.settings.db), true);
  assert.ok(!f.events.some(event => event[2] === 'start'));
  assert.match(f.printed.join('\n'), /중단된-배포-수동-복구/);
});

test('maintenance records that migration never started when backup finalization fails', async t => {
  const f = await fixture(t, { onAdmit(intent) { assert.equal(intent.dbRollbackDecision, 'migration_not_started'); } });
  const renameSync = fs.renameSync;
  const backup = path.join(f.settings.deployDir, 'maintenance-test-deploy.sqlite');
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === backup) throw new Error('injected backup finalization failure');
    return renameSync(from, to);
  });
  try { assert.equal((await f.cli(['maintenance', newSha, '--foreground'])).result, 'rolled_back'); }
  finally { mock.mock.restore(); }
  assert.equal(hasCandidateMigration(f.settings.db), false);
  assert.equal(fs.existsSync(backup), false);
  assert.deepEqual(f.history[0].admitSentFor, { sha: oldSha, bootId: 'boot-1' });
});

test('database restore retains WAL and SHM files beside the pre-restore database', async t => {
  const { restoreBeforeAdmit } = await import('../../scripts/deploy/database.mjs');
  const f = await fixture(t);
  const file = f.settings.db;
  const backup = file + '.backup';
  fs.copyFileSync(file, backup);
  fs.writeFileSync(file + '-wal', 'saved WAL fixture');
  fs.writeFileSync(file + '-shm', 'saved SHM fixture');
  restoreBeforeAdmit(file, backup, 'test-deploy');
  for (const [suffix, value] of [['-wal', 'saved WAL fixture'], ['-shm', 'saved SHM fixture']]) {
    assert.equal(fs.readFileSync(file + '.before-restore-test-deploy' + suffix, 'utf8'), value);
    assert.equal(fs.existsSync(file + suffix), false);
  }
});

for (const sharedCgroup of [false, true]) {
  test(`first cutover ${sharedCgroup ? 'rejects shared' : 'requires separate'} app and SH1 cgroups`, async t => {
    const f = await fixture(t, { sharedCgroup });
    fs.unlinkSync(f.settings.current);
    f.setStatus(null);
    f.setUnit('inactive');
    f.setSocket('inactive');
    if (sharedCgroup) {
      await assert.rejects(f.cli(['maintenance', newSha, '--foreground']), /manual_recovery_required/);
      assert.equal(fs.existsSync(f.settings.current), false);
      assert.equal(hasCandidateMigration(f.settings.db), true);
      assert.ok(!ops(f).includes('admit'));
    } else {
      assert.equal((await f.cli(['maintenance', newSha, '--foreground'])).result, 'deployed');
      assert.equal(f.state().state, 'accepting');
      assert.equal(f.current(), newSha);
    }
  });
}

test('nothing opens or closes a second descriptor for the locked SQLite file', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.settings.lock, '');
  const opened = [];
  const closed = [];
  const lockFds = new Set();
  const openSync = fs.openSync;
  const closeSync = fs.closeSync;
  const open = t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = openSync(file, ...args);
    if (file === f.settings.lock) {
      opened.push(fd);
      lockFds.add(fd);
    }
    return fd;
  });
  const close = t.mock.method(fs, 'closeSync', fd => {
    if (lockFds.delete(fd)) closed.push(fd);
    return closeSync(fd);
  });
  try { assert.equal((await f.cli()).result, 'deployed'); }
  finally {
    open.mock.restore();
    close.mock.restore();
  }
  assert.deepEqual({ opened, closed }, { opened: [], closed: [] });
});

test('another process cannot acquire the lock while the first deploy is restarting', async t => {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const { assertSpawnAllowed } = require('../utils/spawnGuard');
  const f = await fixture(t, { pauseRestart: true });
  const first = f.cli();
  try {
    await f.beforeRestart.promise;
    assertSpawnAllowed({ command: process.execPath, source: 'deploy-tool process lock test' });
    const { stdout } = await promisify(execFile)(process.execPath, [
      path.join(__dirname, 'fixtures/deploy/competing-deploy.mjs'),
      f.settings.home, f.settings.envFile, newSha,
    ], { timeout: 5000 });
    assert.equal(stdout.trim(), 'deploy_locked');
  } finally { f.unblock(); }
  assert.equal((await first).result, 'deployed');
});

test('declines to deploy if the selected env file differs from the unit EnvironmentFile', async t => {
  const options = {};
  const f = await fixture(t, options);
  const another = path.join(f.settings.home, 'other server.env');
  fs.copyFileSync(f.settings.envFile, another);
  options.unitEnvironment = another + ' (ignore_errors=no)\n';
  await assert.rejects(f.cli(), /unit_environment_mismatch/);
  assert.deepEqual(f.events, [showEnv]);
});

for (const command of ['deploy', 'maintenance']) {
  test(command + ' refuses a missing or different app DB path', async t => {
    const f = await fixture(t);
    const wrong = path.join(f.settings.home, 'other.sqlite');
    fs.copyFileSync(f.settings.db, wrong);
    for (const dbPath of [undefined, wrong]) {
      f.setStatus({ ...f.old, dbPath });
      await assert.rejects(f.cli([command, newSha, '--foreground']), /db_path_unverified/);
    }
    assert.ok(!ops(f).includes('drain'));
    assert.ok(!f.events.some(event => event[2] === 'stop'));
    assert.equal(f.current(), oldSha);
  });
}

for (const [phase, state, appState, queued] of [
  ['draining', 'active', 'draining', false],
  ['maintenance_stopping', 'active', 'draining', true],
  ['maintenance_stopping', 'deactivating', null, true],
  ['maintenance_stopping', 'inactive', null, false],
  ['maintenance_migrating', 'inactive', null, false],
  ['maintenance_starting', 'active', 'held', false],
  ['maintenance_starting', 'failed', null, false],
  ['maintenance_starting', 'activating', null, false],
  ['maintenance_rolling_back', 'inactive', null, false],
  ['admitted', 'failed', null, false],
]) {
  test(`maintenance recovery leaves ${phase} / ${state} intact${queued ? ' with a queued job' : ''}`, async t => {
    const f = await fixture(t, queued ? { unitDetails: { [serviceUnit]: { job: 42 } } } : {});
    await seedMaintenanceRollback(f, phase);
    f.setUnit(state);
    if (state !== 'active') f.setSocket('inactive');
    if (['maintenance_starting', 'admitted'].includes(phase)) f.switchTo(newSha);
    f.setStatus(appState ? { ...f.old, state: appState, deployId: 'test-deploy',
      ...(appState === 'held' ? { gitShaFull: newSha, bootId: 'held-candidate' } : {}) } : null);
    const report = await assertReadOnlyRecovery(f);
    assert.equal(report.units[serviceUnit].ActiveState, state);
    assert.equal(report.units[serviceUnit].Job, queued ? 42 : 0);
    assert.equal(report.control?.state ?? null, appState);
    if (appState && state === 'active') assert.equal(report.publicHealth.control, appState);
    else assert.equal(report.publicHealth.unavailable, 'no_responsive_active_app');
    assert.match(f.printed.join('\n'), /verify that no admit was sent to a boot started after the backup/);
  });
}

test('gc holds the deploy lock until worktree removal completes', async t => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const f = await fixture(t, { beforeRemove: () => { started.resolve(); return resume.promise; } });
  const sha = 'c'.repeat(40);
  fs.mkdirSync(f.release(sha));
  const marker = path.join(f.release(sha), '.git-palantir-installed');
  fs.writeFileSync(marker, sha + '\n');
  fs.utimesSync(marker, 1, 1);
  const gc = f.cli(['gc']);
  try {
    await Promise.race([started.promise, gc]);
    assert.ok(fs.existsSync(marker));
    await assert.rejects(f.cli(), /deploy_locked/);
  } finally { resume.resolve(); }
  assert.deepEqual(await gc, { removed: [sha] });
});

for (const [label, options] of [
  ['control', { swapBootAfterAdmit: true }],
  ['public health', { wrongBootInAcceptingHealth: true }],
]) {
  test('admit keeps intent if ' + label + ' reports a different boot', async t => {
    const f = await fixture(t, options);
    await assert.rejects(f.cli(), /manual_recovery_required/);
    const request = f.events.find(event => event[1] === 'admit');
    assert.deepEqual(request.at(-1), ['bootId', 'boot-1']);
    assert.equal(f.current(), newSha);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.settings.intent)).admitSentFor, { sha: newSha, bootId: 'boot-1' });
    assert.equal(fs.existsSync(f.settings.history), false);
    assert.equal((await f.cli(['recover'])).result, 'accepting_unverified');
    assert.equal(f.current(), newSha);
    assert.equal(fs.existsSync(f.settings.intent), false);
    assert.equal(f.history[0].result, 'accepting_unverified');
    assert.equal(f.events.filter(event => event[2] === 'restart').length, 1);
  });
}

test('verification timeout treats activating/auto-restart as a failed candidate', async t => {
  const f = await fixture(t, { startFailed: 'activating' });
  assert.equal((await f.cli()).result, 'rolled_back');
  assert.equal(f.current(), oldSha);
  assert.equal(f.state().state, 'accepting');
});

test('a changed live SH1 generation cancels and reverts current immediately before commit', async t => {
  const f = await fixture(t, { sh1Generations: [1, 2] });
  await assert.rejects(f.cli(), /sh1_generation_mismatch/);
  assert.deepEqual(f.events.filter(event => event[0] === 'sh1'), [['sh1', 'hello'], ['sh1', 'hello']]);
  assert.deepEqual(ops(f).slice(-2), ['status', 'cancel']);
  assert.ok(!ops(f).includes('commit'));
  assert.ok(!f.events.some(event => event[2] === 'restart'));
  assert.equal(f.current(), oldSha);
  assert.equal(f.history[0].result, 'sh1_check_failed');
});

test('a reported SH1 generation cannot substitute for a missing live handshake', async t => {
  const f = await fixture(t, { noSh1: true, sh1UnitState: 'active' });
  await assert.rejects(f.cli(), /sh1_generation_unavailable/);
  assert.ok(!ops(f).includes('drain'));
  assert.equal(f.current(), oldSha);
});

function runbookBlocks(section) {
  const docs = fs.readFileSync(path.resolve(__dirname, '../../docs/runbook-ocr2-ops.md'), 'utf8');
  const start = docs.indexOf('### ' + section + '\n');
  assert.ok(start >= 0);
  const end = docs.indexOf('\n##', start + 1);
  return [...docs.slice(start, end < 0 ? undefined : end).matchAll(/```(?:bash|sh)\n([\s\S]*?)```/g)]
    .map(match => match[1]);
}

async function runRunbook(t, source, env = {}) {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const { assertSpawnAllowed } = require('../utils/spawnGuard');
  const scratch = fs.mkdtempSync('/tmp/pd-book-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.mkdirSync(path.join(scratch, 'palantir-console'));
  fs.mkdirSync(path.join(scratch, '.local/share/palantir'), { recursive: true });
  fs.writeFileSync(path.join(scratch, '.local/share/palantir/palantir.db'), 'fixture');
  const script = path.join(scratch, 'runbook.bash');
  fs.writeFileSync(script, source);
  const fake = path.join(__dirname, 'fixtures/deploy/runbook-fakes.bash');
  assertSpawnAllowed({ command: fake, source: 'deploy runbook test' });
  try {
    const { stdout, stderr } = await promisify(execFile)(fake, [script], {
      env: { PATH: '/usr/bin:/bin', HOME: scratch, TEST_SHA: newSha, ...env },
      timeout: 5000,
    });
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    return { code: error.code, output: error.stdout + error.stderr };
  }
}

test('runbook maintenance and cutover blocks fail fast and guard socket activation', async t => {
  const maintenance = runbookBlocks('유지보수 배포');
  const [checkSh1, stage, activate, revert] = runbookBlocks('첫 전환(1회)');
  for (const block of [...maintenance, checkSh1, stage, activate, revert]) {
    assert.ok(block.startsWith('set -euo pipefail\n'));
  }
  const [strict] = activate.split('\n');
  const activationTail = activate.slice(activate.indexOf('"$node" "$tool" maintenance '));
  const source = strict + '\n' + activationTail;
  for (const [exitCode, expected] of [['1', 1], ['0', 1]]) {
    const result = await runRunbook(t, source, { MAINTENANCE_RESULT: exitCode });
    assert.equal(result.code, expected);
    assert.match(result.output, /maintenance/);
    assert.doesNotMatch(result.output, /systemctl.*enable.*palantir-console\.socket/);
  }

  const normal = await runRunbook(t, maintenance[0]);
  assert.equal(normal.code, 1);
  assert.doesNotMatch(normal.output, /git|maintenance/);
  assert.match(revert, /test ! -L "\$root\/current"[\s\S]*test ! -e "\$root\/deploy\/intent\.json"[\s\S]*systemctl --user stop[\s\S]*cp -p "\$old_units\/palantir-console\.service"[\s\S]*enable --now palantir-console\.service/);
});

test('emergency runbook backs up only an inactive service and checks integrity before checkout', async t => {
  const [source] = runbookBlocks('비상 수동 갱신');
  const active = await runRunbook(t, source, { APP_STATE: 'active' });
  assert.equal(active.code, 1);
  assert.match(active.output, /systemctl --user stop palantir-console\.service/);
  assert.doesNotMatch(active.output, /sqlite3|git checkout|npm ci|systemctl --user start/);

  const badBackup = await runRunbook(t, source, { INTEGRITY_RESULT: 'corrupt' });
  assert.equal(badBackup.code, 1);
  assert.match(badBackup.output, /systemctl --user stop[\s\S]*ActiveState[\s\S]*sqlite3 .*\.backup[\s\S]*PRAGMA integrity_check/);
  assert.doesNotMatch(badBackup.output, /git checkout|npm ci|systemctl --user start/);

  const healthy = await runRunbook(t, source);
  assert.equal(healthy.code, 0);
  assert.match(healthy.output, /git checkout -q/);
  assert.match(healthy.output, /npm ci[\s\S]*systemctl --user start/);
});

async function seedMaintenanceRollback(f, phase, extra = {}) {
  const { databaseChecksum } = await import('../../scripts/deploy/database.mjs');
  const backup = path.join(f.settings.deployDir, 'maintenance-test-deploy.sqlite');
  fs.copyFileSync(f.settings.db, backup);
  const db = new Database(f.settings.db);
  db.exec("CREATE TABLE candidate_migration (id INTEGER); INSERT INTO schema_version VALUES (2, 'candidate')");
  db.close();
  f.intent(phase, { mode: 'maintenance', backupSha256: databaseChecksum(backup), ...extra });
}

test('recovery keeps an accepting maintenance candidate even when current had pointed back', async t => {
  const f = await fixture(t);
  await seedMaintenanceRollback(f, 'maintenance_rolling_back', {
    admitSentFor: { sha: newSha, bootId: 'admit-attempt' }, rollbackStep: 'current_reverted',
  });
  f.setStatus({ ...f.old, state: 'accepting', gitShaFull: newSha, bootId: 'different-boot' });
  assert.equal((await f.cli(['recover'])).result, 'accepting_unverified');
  assert.equal(f.current(), newSha);
  assert.equal(hasCandidateMigration(f.settings.db), true);
  assert.ok(!f.events.some(event => ['stop', 'start', 'restart'].includes(event[2])));
  assert.equal(f.history[0].result, 'accepting_unverified');
  assert.equal(fs.existsSync(f.settings.intent), false);
});

test('restore-db is no longer a deploy subcommand', async t => {
  const f = await fixture(t);
  await assert.rejects(f.cli(['restore-db', 'test-deploy', '--confirm-before-admit']), /invalid_deploy_arguments/);
  assert.deepEqual(f.events, []);
});

function manualRestoreBlock() {
  return runbookBlocks('중단된 배포 수동 복구').find(block => block.includes('NEVER_ADMITTED'));
}

test('manual runbook checks admission evidence under the deploy lock and verifies inactive units', () => {
  const restore = manualRestoreBlock();
  assert.ok(restore.startsWith('set -euo pipefail\n'));
  assert.match(restore, /NEVER_ADMITTED[\s\S]*acquireLock\(settings.lock[\s\S]*'admitSentFor'[\s\S]*'previousAdmitSentFor'[\s\S]*history.some[\s\S]*verifyBackup\(backup[\s\S]*ctl\('stop', SOCKET, SERVICE\)[\s\S]*ActiveState=inactive[\s\S]*restoreBeforeAdmit\(settings.db[\s\S]*finally \{ unlock\(\); \}/);
});

async function runManualRecoveryBlock(f, block, { inactiveCheckFailsFor = null, decision } = {}) {
  const snippet = block.split("<<'JS'\n")[1].split('\nJS\n')[0];
  const file = path.join(f.settings.home, 'manual-restore.mjs');
  fs.writeFileSync(file, snippet);
  const mockDir = path.join(f.settings.home, 'fake-tools');
  fs.mkdirSync(mockDir);
  const { pathToFileURL } = require('node:url');
  const moduleUrl = name => JSON.stringify(pathToFileURL(path.resolve(__dirname, '../../scripts/deploy', name)).href);
  for (const name of ['database.mjs', 'probes.mjs']) {
    fs.writeFileSync(path.join(mockDir, name), `export * from ${moduleUrl(name)};\n`);
  }
  fs.writeFileSync(path.join(mockDir, 'common.mjs'), `
    import assert from 'node:assert/strict';
    import { readSettings as load } from ${moduleUrl('common.mjs')};
    export * from ${moduleUrl('common.mjs')};
    export const readSettings = () => load(${JSON.stringify({ home: f.settings.home, envFile: f.settings.envFile })});
    let stopped = false;
    export async function runCommand(file, argv) {
      assert.equal(file, 'systemctl');
      if (argv.includes('--property=EnvironmentFiles')) return { stdout: readSettings().envFile + ' (ignore_errors=no)' };
      if (argv[1] === 'stop') {
        assert.deepEqual(argv.slice(2), ['palantir-console.socket', 'palantir-console.service']);
        stopped = true;
        return {};
      }
      assert.ok(stopped);
      assert.equal(argv[3], '--property=ActiveState,Job');
      if (argv.at(-1) === ${JSON.stringify(inactiveCheckFailsFor)}) {
        return { stdout: 'ActiveState=deactivating\\nJob=42\\n' };
      }
      return { stdout: 'ActiveState=inactive\\nJob=\\n' };
    }
  `);
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const { assertSpawnAllowed } = require('../utils/spawnGuard');
  assertSpawnAllowed({ command: process.execPath, source: 'manual runbook fixture' });
  const argv = [file, path.join(mockDir, 'deploy.mjs'), 'test-deploy'];
  if (decision !== undefined) argv.push(decision);
  return promisify(execFile)(process.execPath, argv, { timeout: 5000 });
}

const runManualRestore = (f, options) => runManualRecoveryBlock(f, manualRestoreBlock(), options);
const runManualFinish = (f, decision) => runManualRecoveryBlock(f,
  runbookBlocks('중단된 배포 수동 복구').find(block => block.includes('finish_decision_required')), { decision });

test('manual restore preserves the files and archives the finalized maintenance intent before standalone admission', async t => {
  const f = await fixture(t);
  await seedMaintenanceRollback(f, 'maintenance_starting', { dbPath: fs.realpathSync(f.settings.db) });
  f.switchTo(newSha);
  f.setStatus(null);
  const original = fs.readFileSync(f.settings.db);
  fs.writeFileSync(f.settings.db + '-wal', 'previous WAL');
  fs.writeFileSync(f.settings.db + '-shm', 'previous SHM');

  const { stdout } = await runManualRestore(f);
  const archive = path.join(f.settings.deployDir, 'intent-manual-test-deploy.json');
  assert.equal(stdout.trim(), archive);
  const saved = JSON.parse(fs.readFileSync(archive));
  assert.equal(saved.rollbackStep, 'db_restored');
  assert.equal(saved.dbRollbackDecision, 'restored');
  assert.equal(fs.existsSync(f.settings.intent), false);
  assert.equal(f.current(), oldSha);
  assert.equal(hasCandidateMigration(f.settings.db), false);
  assert.deepEqual(fs.readFileSync(f.settings.db + '.before-restore-test-deploy'), original);
  for (const [suffix, value] of [['-wal', 'previous WAL'], ['-shm', 'previous SHM']]) {
    assert.equal(fs.readFileSync(f.settings.db + '.before-restore-test-deploy' + suffix, 'utf8'), value);
  }
  f.setStatus({ ...f.old, state: 'held', bootId: 'manually-started-previous' });
  const result = await f.cli(['admit'], { deployId: 'standalone-admission' });
  assert.equal(result.result, 'admitted');
  assert.equal(result.deployId, 'standalone-admission');
  assert.deepEqual(result.admitSentFor, { sha: oldSha, bootId: 'manually-started-previous' });
  assert.equal(fs.existsSync(f.settings.intent), false);
});

for (const [label, evidence, inactiveCheckFailsFor, error] of [
  ['candidate admit was sent', { admitSentFor: { sha: newSha, bootId: 'candidate' } }, null, /restore_intent_unverified/],
  ['previous release admit was sent', { admitSentFor: { sha: oldSha, bootId: 'previous' } }, null, /restore_intent_unverified/],
  ['an earlier boot was sent admit', { previousAdmitSentFor: [{ sha: oldSha, bootId: 'earlier' }] }, null, /restore_intent_unverified/],
  ['socket is not inactive', {}, socketUnit, /unit_not_inactive/],
  ['service is not inactive', {}, serviceUnit, /unit_not_inactive/],
]) {
  test('manual restore preserves DB and intent if ' + label, async t => {
    const f = await fixture(t);
    await seedMaintenanceRollback(f, 'maintenance_rolling_back', { dbPath: fs.realpathSync(f.settings.db), ...evidence });
    f.switchTo(newSha);
    f.setStatus(null);
    const before = fs.readFileSync(f.settings.db);
    const intent = fs.readFileSync(f.settings.intent);
    await assert.rejects(runManualRestore(f, { inactiveCheckFailsFor }), error);
    assert.deepEqual(fs.readFileSync(f.settings.db), before);
    assert.deepEqual(fs.readFileSync(f.settings.intent), intent);
    assert.equal(f.current(), newSha);
  });
}

test('recover CLI exits successfully after keeping an accepting candidate', async t => {
  const f = await fixture(t);
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const { assertSpawnAllowed } = require('../utils/spawnGuard');
  f.intent('restarting', { admitSentFor: { sha: newSha, bootId: 'former-boot' } });
  f.switchTo(newSha);
  f.setStatus({ ...f.old, state: 'accepting', gitShaFull: newSha, bootId: 'fresh-boot' });
  assertSpawnAllowed({ command: process.execPath, source: 'deploy recovery CLI test' });
  const { stdout } = await promisify(execFile)(process.execPath, [
    path.resolve(__dirname, '../../scripts/deploy/deploy.mjs'), 'recover',
  ], {
    env: { ...process.env, HOME: f.settings.home, PALANTIR_DEPLOY_ENV_FILE: f.settings.envFile }, timeout: 5000,
  });
  assert.match(stdout, /"result":"accepting_unverified"/);
  assert.equal(fs.existsSync(f.settings.intent), false);
});

test('operator admit opens a held ready current boot and records a standalone intent before sending', async t => {
  const f = await fixture(t);
  f.switchTo(newSha);
  f.setStatus({ ...f.old, state: 'held', gitShaFull: newSha, bootId: 'held-current' });
  const result = await f.cli(['admit']);
  assert.deepEqual(f.events, [
    showEnv, ctl('status'), ['probe', '/api/health', 'held'], ctl('status'),
    ctl('admit', ['deployId', 'test-deploy'], ['bootId', 'held-current']),
    ctl('status'), ['probe', '/api/health', 'accepting'],
  ]);
  assert.equal(result.result, 'admitted');
  assert.equal(f.state().state, 'accepting');
  assert.deepEqual(f.history[0].admitSentFor, { sha: newSha, bootId: 'held-current' });
  assert.equal(fs.existsSync(f.settings.intent), false);
  assert.equal(f.current(), newSha);
});

for (const [label, state, ready, matchCurrent, error] of [
  ['accepting', 'accepting', true, true, /admit_not_held_ready/],
  ['unready', 'held', false, true, /admit_not_held_ready/],
  ['SHA mismatch', 'held', true, false, /admit_current_mismatch/],
]) {
  test('operator admit refuses ' + label, async t => {
    const f = await fixture(t);
    f.switchTo(newSha);
    f.setStatus({ ...f.old, state, ready, gitShaFull: matchCurrent ? newSha : oldSha });
    await assert.rejects(f.cli(['admit']), error);
    assert.deepEqual(ops(f), ['status']);
    assert.equal(fs.existsSync(f.settings.intent), false);
    assert.equal(fs.existsSync(f.settings.history), false);
  });
}

test('operator admit refuses a boot replaced after the public health check', async t => {
  const f = await fixture(t, { swapBootDuringHeldHealth: true });
  f.switchTo(newSha);
  f.setStatus({ ...f.old, state: 'held', gitShaFull: newSha, bootId: 'replaced-boot' });
  await assert.rejects(f.cli(['admit']), /admit_boot_changed/);
  assert.deepEqual(ops(f), ['status', 'status']);
  assert.equal(fs.existsSync(f.settings.intent), false);
});

test('operator admit refuses a malformed intent even without a readable environment file', async t => {
  const f = await fixture(t);
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const { assertSpawnAllowed } = require('../utils/spawnGuard');
  fs.writeFileSync(f.settings.intent, 'truncated JSON');
  assertSpawnAllowed({ command: process.execPath, source: 'deploy admit CLI test' });
  await assert.rejects(promisify(execFile)(process.execPath, [
    path.resolve(__dirname, '../../scripts/deploy/deploy.mjs'), 'admit',
  ], {
    env: { ...process.env, HOME: f.settings.home,
      PALANTIR_DEPLOY_ENV_FILE: path.join(f.settings.home, 'missing.env') }, timeout: 5000,
  }), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /admit_pending_intent/);
    assert.match(error.stdout, /"phase":"unknown"/);
    assert.match(error.stdout, /중단된-배포-수동-복구/);
    return true;
  });
  assert.equal(fs.readFileSync(f.settings.intent, 'utf8'), 'truncated JSON');
  assert.equal(fs.existsSync(f.settings.lock), false);
  assert.deepEqual(f.events, []);
});

test('a failed standalone admit must be resolved before admitting a replacement boot', async t => {
  const options = { rejectAdmit: true };
  const f = await fixture(t, options);
  f.switchTo(newSha);
  f.setStatus({ ...f.old, state: 'held', gitShaFull: newSha, bootId: 'first-boot' });
  await assert.rejects(f.cli(['admit']), /manual_recovery_required/);
  const first = { sha: newSha, bootId: 'first-boot' };
  const saved = fs.readFileSync(f.settings.intent, 'utf8');
  assert.deepEqual(JSON.parse(saved).admitSentFor, first);

  options.rejectAdmit = false;
  f.setStatus({ ...f.state(), bootId: 'second-boot' });
  await assert.rejects(f.cli(['admit']), /admit_pending_intent/);
  assert.equal(fs.readFileSync(f.settings.intent, 'utf8'), saved);
  assert.equal(ops(f).filter(cmd => cmd === 'admit').length, 1);

  const { stdout } = await runManualFinish(f, 'FINISH');
  assert.deepEqual(JSON.parse(fs.readFileSync(stdout.trim(), 'utf8')).admitSentFor, first);
  const result = await f.cli(['admit'], { deployId: 'retry-admit' });
  assert.equal(result.result, 'admitted');
  assert.deepEqual(result.admitSentFor, { sha: newSha, bootId: 'second-boot' });
});

test('manual finish refuses to archive a maintenance rollback with only the old restore breadcrumb', async t => {
  const f = await fixture(t);
  await seedMaintenanceRollback(f, 'maintenance_rolling_back', { rollbackStep: 'db_restored' });
  f.setStatus({ ...f.old, state: 'held', bootId: 'held-previous' });
  const saved = fs.readFileSync(f.settings.intent, 'utf8');
  await assert.rejects(runManualFinish(f, 'RESTORED'), /maintenance_db_decision_unverified/);
  assert.equal(fs.readFileSync(f.settings.intent, 'utf8'), saved);
  assert.ok(hasCandidateMigration(f.settings.db));
  assert.deepEqual(f.events, []);
});

for (const [mode, phase] of [['deploy', 'restarting'], ['maintenance', 'maintenance_rolling_back'], ['admit', 'admitting']]) {
  test('operator admit refuses without touching a pending ' + mode + ' intent', async t => {
    const f = await fixture(t);
    f.intent(phase, { mode });
    f.switchTo(newSha);
    f.setStatus({ ...f.old, state: 'held', gitShaFull: newSha, bootId: 'held-current' });
    const saved = fs.readFileSync(f.settings.intent);
    const dbBefore = fs.readFileSync(f.settings.db);
    const entries = fs.readdirSync(f.settings.deployDir).sort();
    await assert.rejects(f.cli(['admit']), /admit_pending_intent/);
    assert.deepEqual(f.events, []);
    assert.deepEqual(fs.readFileSync(f.settings.intent), saved);
    assert.deepEqual(fs.readFileSync(f.settings.db), dbBefore);
    assert.deepEqual(fs.readdirSync(f.settings.deployDir).sort(), entries);
    assert.equal(f.current(), newSha);
    assert.equal(f.state().state, 'held');
    const output = f.printed.join('\n');
    assert.match(output, new RegExp(phase));
    assert.match(output, /docs\/runbook-ocr2-ops\.md#중단된-배포-수동-복구/);
  });
}
