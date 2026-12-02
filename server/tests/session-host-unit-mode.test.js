'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { createClient, ensureHost, hostEnvironment, EXPECTED_PROTOCOL_GENERATION } = require('../sessionHost/launcher');
const { PROTOCOL_GENERATION } = require('../sessionHost/protocol');
const hostProcess = require('../sessionHost/hostProcess');
const { main } = require('../sessionHost/main');
const { createFakeAdapter } = require('../sessionHost/fakeAdapter');
const { createFakeIdentityProbe } = require('../sessionHost/identity');
const { createOwnedSessionService, resolveSessionHostRuntimeDir } = require('../services/ownedSessionService');
const { poll } = require('./helpers/session-host-process');

function setEnv(t, key, value) {
  const old = process.env[key];
  t.after(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  });
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function runtime(t) {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sh1-unit-')));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  return runtimeDir;
}

function fakeHost(options) {
  const identityProbe = createFakeIdentityProbe();
  return hostProcess.startHost({ ...options, identityProbe, adapter: createFakeAdapter({ identityProbe }) });
}

test('runtime directory keeps both defaults and validates the environment override', async t => {
  const name = 'PALANTIR_SESSION_HOST_RUNTIME_DIR';
  setEnv(t, name, undefined);
  setEnv(t, 'HOME', runtime(t));
  const peerDefault = path.join(__dirname, '../../runtime/session-host');
  let selected;
  const createClient = ({ runtimeDir }) => { selected = runtimeDir; return { close() {} }; };

  await createOwnedSessionService({ createClient }).shutdown();
  assert.equal(selected, path.resolve(process.cwd(), 'runtime', 'session-host'));
  assert.equal(resolveSessionHostRuntimeDir(peerDefault), peerDefault);

  const override = path.join(os.tmpdir(), 'shared SH1 한글');
  process.env[name] = override;
  await createOwnedSessionService({ createClient }).shutdown();
  assert.equal(selected, override);
  assert.equal(resolveSessionHostRuntimeDir(peerDefault), override);

  for (const invalid of ['', 'relative/host', './host', '/host\n', '/host\tname', '/host\x7f', '/host\u0085']) {
    process.env[name] = invalid;
    assert.throws(() => createOwnedSessionService({ createClient }), { code: 'invalid_session_host_runtime_dir' });
    assert.throws(() => resolveSessionHostRuntimeDir(peerDefault), { code: 'invalid_session_host_runtime_dir' });
  }
});

test('runtime directory falls back when reading the optional home config fails', t => {
  const home = runtime(t);
  setEnv(t, 'HOME', home);
  setEnv(t, 'PALANTIR_SESSION_HOST_RUNTIME_DIR', undefined);
  const settings = path.join(home, '.config', 'palantir', 'session-host.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const readFileSync = fs.readFileSync;
  let readError;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === settings) throw readError;
    return readFileSync(file, ...args);
  });
  const warn = t.mock.method(console, 'warn', () => {});
  const fallback = path.join(home, 'checkout', 'runtime', 'session-host');
  for (const code of ['EACCES', 'ENOTDIR', 'EISDIR', 'EIO', 'ENOENT']) {
    readError = Object.assign(new Error('fixture read failure'), { code });
    warn.mock.resetCalls();
    assert.equal(resolveSessionHostRuntimeDir(fallback), fallback);
    assert.equal(warn.mock.callCount(), code === 'ENOENT' ? 0 : 1);
    if (code !== 'ENOENT') {
      const [line] = warn.mock.calls[0].arguments;
      assert.match(line, /session-host\.json/);
      assert.doesNotMatch(line, /[\r\n]/);
    }
  }
});

test('owned session service keeps the unchecked default runtime path at construction', async t => {
  const root = runtime(t);
  setEnv(t, 'HOME', root);
  setEnv(t, 'PALANTIR_SESSION_HOST_RUNTIME_DIR', undefined);
  const fallback = path.join(root, 'runtime', 'session-host');
  fs.mkdirSync(path.dirname(fallback));
  fs.writeFileSync(fallback, 'regular file');
  const realpath = t.mock.method(fs, 'realpathSync');
  const stat = t.mock.method(fs, 'statSync');
  const previous = process.cwd();
  let service;
  let selected;
  try {
    process.chdir(root);
    service = createOwnedSessionService({ createClient({ runtimeDir }) {
      selected = runtimeDir;
      return { close() {} };
    } });
  } finally {
    process.chdir(previous);
    await service?.shutdown();
  }
  assert.equal(selected, fallback);
  for (const probe of [realpath, stat]) {
    assert.equal(probe.mock.calls.some(call => call.arguments[0] === fallback), false);
  }
});

test('app and SSH peer share the home configuration and give the environment precedence', async t => {
  const name = 'PALANTIR_SESSION_HOST_RUNTIME_DIR';
  const home = runtime(t);
  setEnv(t, 'HOME', home);
  setEnv(t, name, undefined);
  const settings = path.join(home, '.config/palantir/session-host.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const configured = runtime(t);
  const alias = path.join(home, 'alias');
  fs.symlinkSync(configured, alias);
  fs.writeFileSync(settings, JSON.stringify({ runtimeDir: alias }));

  const launcher = require('../sessionHost/launcher');
  let selected;
  t.mock.method(launcher, 'createClient', ({ runtimeDir }) => {
    selected = runtimeDir;
    return { async connect() {}, close() {}, async list() { return { sessions: [] }; } };
  });
  const fixture = require('./helpers/session-hub-fixture.cjs').fixture(t);
  const app = () => fixture.app({ sessionHubActive: false });
  app();
  assert.equal(selected, configured);

  const { main: peer } = require('../../scripts/manager-peer.cjs');
  const request = { op: 'sessions', directory: fs.realpathSync(process.cwd()) };
  const connectPeer = async () => assert.deepEqual(await peer(Readable.from([Buffer.from(JSON.stringify(request))])), []);
  await connectPeer();
  assert.equal(selected, configured);

  fs.writeFileSync(settings, JSON.stringify({ runtimeDir: `${configured}/..` }));
  assert.throws(() => resolveSessionHostRuntimeDir(), { code: 'invalid_session_host_runtime_dir' });
  fs.writeFileSync(settings, '{');
  assert.throws(() => resolveSessionHostRuntimeDir(), { code: 'invalid_session_host_runtime_dir' });
  const override = runtime(t);
  process.env[name] = override;
  app();
  assert.equal(selected, override);
  await connectPeer();
  assert.equal(selected, override);
});

test('runtime directory rejects noncanonical spelling and resolves directory aliases', t => {
  const root = runtime(t);
  const target = path.join(root, 'target');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias);
  const name = 'PALANTIR_SESSION_HOST_RUNTIME_DIR';
  setEnv(t, name, alias);
  assert.equal(resolveSessionHostRuntimeDir(), target);

  for (const invalid of [`${root}//target`, `${root}/./target`, `${root}/../target`, `${target}/`]) {
    process.env[name] = invalid;
    assert.throws(() => resolveSessionHostRuntimeDir(), { code: 'invalid_session_host_runtime_dir' });
  }
});

test('capability must be a bounded regular file before connecting', async t => {
  const runtimeDir = runtime(t);
  const capability = path.join(runtimeDir, 'capability');
  const target = path.join(runtimeDir, 'source');
  fs.writeFileSync(target, 'secret');
  t.mock.method(net, 'createConnection', () => assert.fail('invalid capability reached the socket'));
  const check = async () => {
    const client = createClient({ runtimeDir });
    await assert.rejects(client.connect(), { code: 'invalid_host_storage' });
    fs.rmSync(capability, { recursive: true });
  };
  fs.symlinkSync(target, capability);
  await check();
  fs.mkdirSync(capability);
  await check();
  fs.writeFileSync(capability, Buffer.alloc(64 * 1024));
  await check();
});

test('capability lookup shares the handshake deadline', async t => {
  const runtimeDir = runtime(t);
  fs.writeFileSync(path.join(runtimeDir, 'capability'), 'secret');
  let release;
  const lookup = new Promise(resolve => { release = resolve; });
  t.after(() => release({ isFile: () => true, size: 6 }));
  t.mock.method(fs.promises, 'lstat', () => lookup);
  const open = t.mock.method(fs.promises, 'open', () => assert.fail('expired lookup opened the capability'));
  const client = createClient({ runtimeDir, timeoutMs: 25 });
  t.after(() => client.close());
  await assert.rejects(client.connect(), { message: 'handshake_timeout' });
  release({ isFile: () => true, size: 6 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(open.mock.callCount(), 0);
});

test('unit mode starts through guarded systemctl and retries until an authenticated hello', async t => {
  const runtimeDir = runtime(t);
  const unit = 'palantir-session-host@ocr2.service';
  setEnv(t, 'PALANTIR_SESSION_HOST_UNIT', unit);
  const systemctlEnv = { HOME: '/home/palantir', PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', USER: 'palantir' };
  for (const [key, value] of Object.entries(systemctlEnv)) setEnv(t, key, value);
  setEnv(t, 'PALANTIR_TOKEN', 'fixture-only');
  setEnv(t, 'EXTRA_SETTING', 'fixture-only');
  const calls = [];
  const timeoutMs = 1000;
  let host;
  t.after(async () => { await host?.stop(); });
  const options = { runtimeDir, timeoutMs,
    assertSpawnAllowed: ({ command }) => calls.push(['guard', command]),
    execFile(command, argv, options, done) {
      calls.push(['exec', command, argv, options]);
      done(null);
    },
    spawn: () => assert.fail('unit mode spawned a host'),
  };
  const lstat = fs.promises.lstat;
  let readsAfterStart = 0;
  t.mock.method(fs.promises, 'lstat', async (file, ...args) => {
    if (file === path.join(runtimeDir, 'capability') && calls.length && ++readsAfterStart === 2) {
      host = await fakeHost({ runtimeDir, noIdleExit: true });
    }
    return lstat(file, ...args);
  });

  const client = await ensureHost(options);
  t.after(() => client.close());
  assert.deepEqual(calls.map(call => call.slice(0, 3)),
    [['guard', 'systemctl'], ['exec', 'systemctl', ['--user', 'start', '--', unit]]]);
  const execOptions = calls[1][3];
  assert.equal(execOptions.shell, false);
  assert.deepEqual(execOptions.env, systemctlEnv);
  assert.ok(execOptions.timeout > 0 && execOptions.timeout <= timeoutMs);
  assert.equal(client.hostBootId, host.hostBootId);
  assert.equal(PROTOCOL_GENERATION, 1);
  assert.equal(EXPECTED_PROTOCOL_GENERATION, PROTOCOL_GENERATION);
  assert.equal(client.hostProtocolGeneration, PROTOCOL_GENERATION);

  setEnv(t, 'PALANTIR_SESSION_HOST_RUNTIME_DIR', runtimeDir);
  const service = createOwnedSessionService();
  t.after(() => service.shutdown());
  assert.equal((await service.list()).host_protocol_generation, PROTOCOL_GENERATION);
  assert.equal((await service.reconnect()).host_protocol_generation, PROTOCOL_GENERATION);
  const reconnected = await ensureHost(options);
  reconnected.close();
  assert.equal(calls.length, 2);
});

test('systemctl failures and a missing handshake use the existing start timeout', async t => {
  const runtimeDir = runtime(t);
  setEnv(t, 'PALANTIR_SESSION_HOST_UNIT', 'palantir-session-host.service');
  let calls = 0;
  const options = { runtimeDir, timeoutMs: 100, assertSpawnAllowed() {},
    spawn: () => assert.fail('unit mode fell back to detached spawn') };
  for (const error of [new Error('systemctl failed'), null]) {
    await assert.rejects(ensureHost({ ...options, execFile(_command, _argv, _options, done) {
      calls++;
      done(error);
    } }), { message: 'host_start_timeout' });
  }
  assert.equal(calls, 2);
});

test('a successful handshake wins while systemctl is still running', { timeout: 2000 }, async t => {
  const runtimeDir = runtime(t);
  setEnv(t, 'PALANTIR_SESSION_HOST_UNIT', 'palantir-session-host.service');
  let starting;
  let finish;
  let timer;
  t.after(async () => { clearTimeout(timer); await (await starting)?.stop(); });
  const client = await ensureHost({ runtimeDir, timeoutMs: 1000, assertSpawnAllowed() {},
    execFile(_command, _argv, _options, done) {
      starting = fakeHost({ runtimeDir, noIdleExit: true });
      finish = done;
      timer = setTimeout(() => { finish = undefined; done(new Error('late systemctl failure')); }, 500);
    },
    spawn: () => assert.fail('unit mode spawned a host'),
  });
  t.after(() => client.close());
  assert.equal(typeof finish, 'function');
  assert.equal(client.hostBootId, (await starting).hostBootId);
  clearTimeout(timer);
  finish(new Error('late systemctl failure'));
  assert.deepEqual((await client.list()).sessions, []);
});

test('unit mode probes once more when its polling deadline expires', async t => {
  const runtimeDir = runtime(t);
  const host = await fakeHost({ runtimeDir, noIdleExit: true });
  t.after(() => host.stop());
  setEnv(t, 'PALANTIR_SESSION_HOST_UNIT', 'palantir-session-host.service');
  let now = Date.now();
  const timeoutMs = 100;
  let started = false;
  t.mock.method(Date, 'now', () => now);
  const lstat = fs.promises.lstat;
  const capability = path.join(runtimeDir, 'capability');
  t.mock.method(fs.promises, 'lstat', async (file, ...args) => {
    if (file === capability && !started) throw Object.assign(new Error('not ready'), { code: 'ENOENT' });
    return lstat(file, ...args);
  });

  const client = await ensureHost({ runtimeDir, timeoutMs, assertSpawnAllowed() {},
    execFile(_command, _argv, _options, done) { started = true; now += timeoutMs; done(null); },
    spawn: () => assert.fail('unit mode spawned a host'),
  });
  t.after(() => client.close());
  assert.equal(client.hostBootId, host.hostBootId);
});

test('invalid unit names fail before either process runner is called', async t => {
  const runtimeDir = runtime(t);
  const name = 'PALANTIR_SESSION_HOST_UNIT';
  setEnv(t, name, undefined);
  const forbidden = () => assert.fail('invalid unit reached a process runner');
  for (const invalid of ['', 'host', '/host.service', 'host.service\n', 'host;id.service', 'two units.service', '-host.service']) {
    process.env[name] = invalid;
    await assert.rejects(ensureHost({ runtimeDir, timeoutMs: 30, execFile: forbidden, spawn: forbidden, assertSpawnAllowed: forbidden }),
      { code: 'invalid_session_host_unit' });
  }
});

test('unset unit preserves the detached Node launch', async t => {
  const runtimeDir = runtime(t);
  setEnv(t, 'PALANTIR_SESSION_HOST_UNIT', undefined);
  let starting;
  t.after(async () => { await (await starting)?.stop(); });
  let unrefs = 0;
  const entry = '/fixture/host.js';
  const client = await ensureHost({ runtimeDir, entry,
    execFile: () => assert.fail('detached mode called systemctl'),
    spawn(command, argv, options) {
      assert.equal(command, process.execPath);
      assert.deepEqual(argv, [entry, '--runtime-dir', fs.realpathSync(runtimeDir)]);
      assert.deepEqual(options, { detached: true, stdio: 'ignore', env: hostEnvironment() });
      starting = fakeHost({ runtimeDir });
      const child = new EventEmitter();
      child.unref = () => { unrefs++; };
      return child;
    },
  });
  t.after(() => client.close());
  const host = await starting;
  assert.equal(unrefs, 1);
  assert.equal(client.hostBootId, host.hostBootId);
});

test('only safe positive protocol generations are reported and all can connect', async t => {
  const runtimeDir = runtime(t);
  const capability = 'fixture-capability';
  fs.writeFileSync(path.join(runtimeDir, 'capability'), capability);
  let generation = EXPECTED_PROTOCOL_GENERATION + 1;
  const server = net.createServer(socket => socket.once('data', line => {
    assert.deepEqual(JSON.parse(line), { type: 'hello', capability });
    socket.write(JSON.stringify({ type: 'hello', host_boot_id: 'fixture', protocol_generation: generation }) + '\n');
  }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path.join(runtimeDir, 'host.sock'), resolve);
  });
  const services = [];
  t.after(async () => {
    for (const service of services) await service.shutdown();
    await new Promise(resolve => server.close(resolve));
  });

  const cases = [
    [EXPECTED_PROTOCOL_GENERATION + 1, EXPECTED_PROTOCOL_GENERATION + 1],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    [Number.MAX_SAFE_INTEGER + 1, undefined], [0, undefined], [-1, undefined],
    [1.5, undefined], ['1', undefined], [null, undefined], [undefined, undefined],
  ];
  for (const [advertised, expected] of cases) {
    generation = advertised;
    const service = createOwnedSessionService({ runtimeDir });
    services.push(service);
    assert.deepEqual(await service.reconnect(), { host: 'running', host_boot_id: 'fixture',
      ...(expected === undefined ? {} : { host_protocol_generation: expected }) });
  }
});

test('--no-idle-exit leaves the socket and core ticks running past idleMs', async t => {
  const startHost = hostProcess.startHost;
  const idleMs = 20;
  let ticks = 0;
  t.mock.method(hostProcess, 'startHost', options => {
    const identityProbe = createFakeIdentityProbe();
    return startHost({ ...options, identityProbe, adapter: createFakeAdapter({ identityProbe }), idleMs,
      faults: { hit(point) { if (point === 'db_write') ticks++; } } });
  });

  const regular = await main(['--runtime-dir', runtime(t)]);
  t.after(() => regular.stop());
  assert.equal(fs.existsSync(regular.address), true);
  await poll(() => !fs.existsSync(regular.address));

  const persistent = await main(['--runtime-dir', runtime(t), '--no-idle-exit']);
  t.after(() => persistent.stop());
  const initialTicks = ticks;
  await delay(idleMs * 4);
  assert.ok(ticks > initialTicks, 'core.tick stopped');
  const socket = net.createConnection(persistent.address);
  try {
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  } finally { socket.destroy(); }
});

test('unit template uses an empty environment and the fixed SH1 entry point', () => {
  const unit = fs.readFileSync(path.join(__dirname, '../../deploy/systemd/palantir-session-host.service.in'), 'utf8');
  const lines = unit.split('\n');
  assert.ok(lines.includes('ExecStart=/usr/bin/env "-i" "HOME=@HOME@" "PATH=@PATH@" "LANG=C.UTF-8" "USER=@USER@" "TMPDIR=@TMPDIR@" ' +
    '"@NODE@" "@SH1_ROOT@/server/sessionHost/main.js" "--runtime-dir" "@RUNTIME_DIR@" "--no-idle-exit"'));
  assert.doesNotMatch(unit, /EnvironmentFile|PALANTIR_TOKEN/);
  for (const directive of ['KillMode=mixed', 'TimeoutStopSec=60', 'Restart=on-failure', 'UMask=0077']) {
    assert.ok(lines.includes(directive), directive);
  }
});

test('unit rendering refuses whitespace and systemd substitution characters', () => {
  const { fillSessionHostUnit } = require('../../deploy/systemd/fillSessionHostUnit.cjs');
  const values = { NODE: '/usr/bin/node', SH1_ROOT: '/opt/palantir', RUNTIME_DIR: '/run/user/1000/sh1',
    HOME: '/home/palantir', PATH: '/usr/bin:/bin', USER: 'palantir', TMPDIR: '/tmp' };
  const rendered = fillSessionHostUnit(values);
  assert.match(rendered, /"\/usr\/bin\/node" "\/opt\/palantir\/server\/sessionHost\/main\.js" "--runtime-dir" "\/run\/user\/1000\/sh1"/);
  assert.doesNotMatch(rendered, /@[A-Z0-9_]+@/);
  for (const invalid of ['/run/session host', '/run/"host', "/run/'host", '/run/%h', '/run/$USER', '/run/\\host', '/run/host\x7f']) {
    assert.throws(() => fillSessionHostUnit({ ...values, RUNTIME_DIR: invalid }),
      { code: 'invalid_session_host_unit_value', field: 'RUNTIME_DIR' });
  }
});
