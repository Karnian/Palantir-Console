const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fixture, capture, recordingSpawn, descendantProbe, NOW } = require('./fixtures/session-snapshot/helpers.cjs');
const api = import('../../scripts/lib/sessionSnapshotBundle.mjs');
const cli = import('../../scripts/session-snapshot.mjs');
function args(f, extra = []) {
  return ['remote', '--host', 'synthetic@host', 'snapshot', '--now', NOW,
    '--out-dir', f.out, '--orca-bin', f.request.orca_bin, ...extra];
}
test('CLI validation adds fixed hints without exposing unknown argument values', async t => {
  const f = fixture(t);
  const entrypoint = path.resolve(__dirname, '../../scripts/session-snapshot.mjs');
  const env = { ...f.env };
  delete env.PALANTIR_OBSERVE_SNAPSHOT_DIR;
  for (const [argv, hint] of [
    [['snapshot'], 'hint: snapshot 에는 --out-dir 또는 PALANTIR_OBSERVE_SNAPSHOT_DIR 이 필요합니다'],
    [['snapshot', '--unknown'], 'hint: 사용법: session-snapshot.mjs [remote --host <user@host>] snapshot|exclude ...'],
    [['snapshot', '--password=hunter2'], 'hint: 사용법: session-snapshot.mjs [remote --host <user@host>] snapshot|exclude ...'],
  ]) {
    const result = spawnSync(process.execPath, [entrypoint, ...argv], { env, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.deepEqual(result.stderr.split('\n'), ['request_invalid', hint, '']);
    assert.equal(result.stderr.includes('--password=hunter2'), false);
    assert.equal(result.stderr.includes('hunter2'), false);
  }
});

test('CLI validation distinguishes usage, host, date, label and exclude target hints', async t => {
  const f = fixture(t);
  const denied = recordingSpawn(t);
  for (const [argv, hint] of [
    [[], 'hint: 사용법:'],
    [['remote', '--host', '-bad', 'snapshot'], 'hint: --host 에는'],
    [['snapshot', '--now', 'bad'], 'hint: --now 에는'],
    [['snapshot', '--now', '2026-99-99'], 'hint: --now 에는'],
    [['snapshot', '--label', '-bad'], 'hint: --label 은'],
    [['exclude'], 'hint: exclude 에는'],
    [['exclude', '--session', 'claude:s', '--instruction', 'i#r'], 'hint: exclude 에는'],
  ]) {
    const result = await invoke(f, argv, '', f.env, denied.spawnImpl);
    assert.equal(result.code, 2);
    const lines = result.errors().split('\n');
    assert.equal(lines[0], 'request_invalid');
    assert.ok(lines[1].startsWith(hint), result.errors());
    assert.equal(lines.length, 3);
    assert.equal(result.spawns(), 0);
  }
  assert.equal(denied.calls.length, 0);
});
async function invoke(f, argv, input = '', env = f.env, executorSpawn, timeoutMs) {
  const io = capture(input, executorSpawn);
  let timeoutKills = 0;
  if (timeoutMs !== undefined) {
    const originalSpawn = io.spawnImpl;
    io.spawnImpl = (...args) => {
      const child = originalSpawn(...args);
      const originalKill = child.kill.bind(child);
      let watchdogKilled = false;
      child.once('exit', (_, signal) => { if (signal === 'SIGKILL' && !watchdogKilled) timeoutKills++; });
      // Bound regression runs even when main ignores timeoutMs.
      const watchdog = setTimeout(() => { watchdogKilled = true; originalKill('SIGKILL'); }, 3000);
      child.once('close', () => clearTimeout(watchdog));
      return child;
    };
  }
  const code = await (await cli).main(argv, { ...io, env, timeoutMs });
  return { ...io, code, timeoutKills };
}
async function initialize(f) {
  const result = await invoke(f, args(f));
  assert.equal(result.code, 0, result.errors());
  assert.equal(result.spawns(), 1);
  const file = path.join(f.out, fs.readdirSync(f.out).find(name => name.endsWith('.json')));
  const bytes = fs.readFileSync(file);
  const snapshot = JSON.parse(bytes);
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(snapshot.instructions.length, 1);
  assert.equal(snapshot.instructions[0].text, 'Synthetic instruction A');
  return { file, bytes, snapshot };
}
test('CLI rejects public output paths before spawn or directory creation', async t => {
  const f = fixture(t);
  await initialize(f);
  const publicDir = fs.realpathSync(path.resolve(__dirname, '../public'));
  const target = path.join(publicDir, 'observe-snapshots-test-' + path.basename(f.root));
  assert.equal(fs.existsSync(target), false);
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  const alias = path.join(f.root, 'public-link');
  fs.symlinkSync(publicDir, alias);
  for (const outDir of [target, publicDir, path.join(alias, 'new', 'nested')]) {
    const argv = args(f);
    argv[argv.indexOf('--out-dir') + 1] = outDir;
    const denied = recordingSpawn(t);
    const result = await invoke(f, argv, '', f.env, denied.spawnImpl);
    assert.equal(result.code, 2);
    assert.equal(result.errors(), 'out_dir_public\n');
    assert.equal(result.output(), '');
    assert.equal(result.spawns(), 0);
    assert.equal(denied.calls.length, 0);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(path.join(alias, 'new')), false);
  }
});
async function operation(f, request, overrides) {
  const m = await api;
  const bundle = m.buildBundle({ request, sourceOverrides: overrides });
  const result = await m.runExecutor({ target: f.target, bundle,
    sshBin: f.env.PALANTIR_OBSERVE_SSH_BIN, env: f.env });
  assert.equal(result.exitCode, 0);
  return JSON.parse(result.stdout);
}
function exclusionArgs(f) {
  return ['remote', '--host', 'synthetic@host', 'exclude', '--session', 'claude:s',
    '--now', NOW, '--orca-bin', f.request.orca_bin];
}
test('CLI writes a snapshot and preserves exact existing bytes on every rejected response', async t => {
  const f = fixture(t);
  const initial = await initialize(f);
  for (const mode of ['hang', 'flood', 'exit3', 'envelope_then_exit3', 'two_envelopes', 'garbage', 'unsanitized',
    'build_mismatch', 'status_bad_code', 'status_bad_counts']) {
    const result = await invoke(f, args(f), '', { ...f.env, FAKE_SSH_MODE: mode },
      undefined, mode === 'hang' ? 100 : undefined);
    assert.equal(result.code, 1, mode);
    assert.equal((result.output() + result.errors()).includes('UNTRUSTED_SENTINEL'), false);
    assert.deepEqual(fs.readFileSync(initial.file), initial.bytes);
    assert.deepEqual(fs.readdirSync(f.out).filter(name => name.endsWith('.json')), [path.basename(initial.file)]);
    if (mode === 'hang') assert.equal(result.timeoutKills, 1);
  }
  const noisy = await invoke(f, args(f), '', { ...f.env, FAKE_ORCA_STDERR: 'ORCA_SENTINEL' });
  assert.equal(noisy.code, 0);
  assert.equal((noisy.output() + noisy.errors()).includes('ORCA_SENTINEL'), false);
  assert.equal(noisy.output().includes('Synthetic instruction A'), false);
});
test('CLI timeout terminates inherited-pipe descendants and preserves snapshot bytes', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const initial = await initialize(f);
  const listing = fs.readdirSync(f.out);
  const probe = descendantProbe(t, f.root);
  const io = capture();
  const timeoutMs = 1000;
  const started = performance.now();
  const pending = (await cli).main(args(f), { ...io, timeoutMs,
    env: { ...f.env, FAKE_SSH_MODE: 'hang_descendant', FAKE_SSH_DESCENDANT_PID: probe.pidFile } });
  const pid = await probe.readPid();
  const code = await pending;
  if (t.signal.aborted) return;
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs <= timeoutMs + 3000, String(elapsedMs));
  assert.equal(code, 1);
  assert.equal(io.spawns(), 1);
  assert.deepEqual(fs.readFileSync(initial.file), initial.bytes);
  assert.deepEqual(fs.readdirSync(f.out), listing);
  await probe.waitForExit();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  t.diagnostic(JSON.stringify({ elapsedMs, descendantExited: true }));
});
test('Mac validation and Orca guard reject before spawn; target metacharacters remain request data', async t => {
  const f = fixture(t);
  await initialize(f);
  const denied = recordingSpawn(t);
  for (const host of ['-oProxyCommand=x', 'space host', 'a;b', '']) {
    const result = await invoke(f, ['remote', '--host', host, 'snapshot', '--out-dir', f.out,
      '--orca-bin', f.request.orca_bin], '', f.env, denied.spawnImpl);
    assert.equal(result.code, 2);
    assert.equal(result.spawns(), 0);
  }
  for (const node of ['relative/node', '/$(x)']) {
    const result = await invoke(f, [...args(f), '--remote-node', node], '', f.env, denied.spawnImpl);
    assert.equal(result.code, 2);
    assert.equal(result.spawns(), 0);
  }
  for (const argv of [['snapshot'], [...args(f), '--now', 'bad'],
    ['snapshot', '--now', NOW, '--out-dir', f.out, '--orca-bin', '/bin/true']]) {
    const before = fs.readFileSync(f.env.FAKE_ORCA_SPAWN_LOG);
    const result = await invoke(f, argv, '', f.env, denied.spawnImpl);
    assert.equal(result.code, 2);
    assert.equal(result.spawns(), 0);
    if (argv.includes('/bin/true')) assert.equal(result.errors(), 'PALANTIR_SPAWN_BLOCKED\n');
    assert.deepEqual(fs.readFileSync(f.env.FAKE_ORCA_SPAWN_LOG), before);
  }
  assert.equal(denied.calls.length, 0);
  const malicious = 'claude:s;"$(x)';
  const argv = exclusionArgs(f);
  argv[argv.indexOf('claude:s')] = malicious;
  const result = await invoke(f, argv, 'yes\n');
  assert.equal(result.code, 1);
  assert.equal(result.spawns(), 1);
  assert.match(result.output(), /request_invalid/);
  assert.equal(fs.readFileSync(f.env.FAKE_SSH_ARGV_LOG, 'utf8').includes(malicious), false);
});
test('CLI entrypoint propagates invalid input exit status and writes a real fixture snapshot', async t => {
  const f = fixture(t);
  const entrypoint = path.resolve(__dirname, '../../scripts/session-snapshot.mjs');
  const invalid = spawnSync(process.execPath, [entrypoint, 'remote', '--host', '-bad', 'snapshot',
    '--now', NOW, '--out-dir', f.out, '--orca-bin', f.request.orca_bin], { env: f.env, encoding: 'utf8' });
  assert.equal(invalid.error, undefined);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
  assert.equal(invalid.stderr, 'request_invalid\nhint: --host 에는 유효한 호스트 이름 또는 user@host 가 필요합니다\n');
  assert.equal(fs.existsSync(f.out), false);
  const valid = spawnSync(process.execPath, [entrypoint, ...args(f)], { env: f.env, encoding: 'utf8' });
  assert.equal(valid.error, undefined);
  assert.equal(valid.status, 0, valid.stderr);
  const files = fs.readdirSync(f.out).filter(name => name.endsWith('.json'));
  assert.equal(files.length, 1);
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.out, files[0])));
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(snapshot.instructions.length, 1);
  assert.equal(snapshot.instructions[0].text, 'Synthetic instruction A');
});
test('exclude query is read only, default No never spawns commit, yes registers once', async t => {
  const f = fixture(t);
  await initialize(f);
  const original = fs.readFileSync(f.config);
  assert.deepEqual(JSON.parse(original).exclude.sessions, []);
  for (const answer of ['\n', '', 'n\n']) {
    const result = await invoke(f, exclusionArgs(f), answer);
    assert.equal(result.code, 1);
    assert.equal(result.spawns(), 1);
    assert.match(result.output(), /equiv_count: 1/);
    assert.deepEqual(fs.readFileSync(f.config), original);
  }
  const accepted = await invoke(f, exclusionArgs(f), 'YES\n');
  assert.equal(accepted.code, 0);
  assert.equal(accepted.spawns(), 2);
  assert.match(accepted.output(), /스냅샷을 다시 생성하세요/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config)).exclude.sessions, ['claude:s']);
  const after = fs.readFileSync(f.config);
  const repeat = await invoke(f, exclusionArgs(f), 'y\n');
  assert.equal(repeat.code, 0);
  assert.match(repeat.output(), /"registered":0/);
  assert.deepEqual(fs.readFileSync(f.config), after);
});
test('confirmation binds source, build, machine and target; missing keys never regenerate', async t => {
  const f = fixture(t);
  const initial = await initialize(f);
  const instruction = initial.snapshot.instructions[0];
  const target = { kind: 'instruction', instrId: instruction.id, ref: instruction.ref };
  const query = { ...f.request, op: 'exclude_query', target };
  const preview = await operation(f, query);
  assert.equal(preview.preview, 'Synthetic instruction A');
  assert.equal(preview.equiv_count, 1);
  const original = fs.readFileSync(f.config);
  const commit = { ...query, op: 'exclude_commit', token: preview.token };
  f.write('Synthetic instruction B');
  assert.equal((await operation(f, commit)).code, 'confirm_mismatch');
  assert.deepEqual(fs.readFileSync(f.config), original);
  f.write();
  const source = fs.readFileSync(path.resolve(__dirname, '../../scripts/lib/sessionSnapshotReader.cjs'), 'utf8');
  assert.equal((await operation(f, commit, { 'scripts/lib/sessionSnapshotReader.cjs': source + ' ' })).code,
    'confirm_mismatch');
  assert.deepEqual(fs.readFileSync(f.config), original);
  assert.equal((await operation(f, { ...commit, target: { kind: 'session', provider: 'claude', sessionId: 's' } }))
    .code, 'confirm_mismatch');
  for (const change of [{ machine_id: 'other_machine' }, { local_key: undefined }, { key_fingerprint: 'bad' }]) {
    fs.writeFileSync(f.config, JSON.stringify({ ...JSON.parse(original), ...change }));
    const before = fs.readFileSync(f.config);
    const status = await operation(f, commit);
    assert.equal(status.code, change.machine_id ? 'confirm_mismatch' : 'key_unavailable');
    assert.deepEqual(fs.readFileSync(f.config), before);
  }
  fs.writeFileSync(f.config, original);
  const committed = await operation(f, commit);
  assert.equal(committed.counts.registered, 1);
  assert.equal(committed.machine_id, initial.snapshot.machine.id);
  const after = fs.readFileSync(f.config);
  assert.equal(JSON.parse(after).exclude.instructions.length, 1);
  assert.equal((await operation(f, commit)).counts.registered, 0);
  assert.deepEqual(fs.readFileSync(f.config), after);
});
test('ordinal rewrite before query produces target_changed', async t => {
  const f = fixture(t);
  const filename = path.join(f.home, '.codex/sessions/s.jsonl');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  function write(messages) {
    const timestamp = '2026-10-08T02:00:00.000Z';
    const rows = [{ type: 'session_meta', timestamp,
      payload: { id: 'c', cwd: '/synthetic', source: 'cli', thread_source: 'user' } }];
    rows.push(...messages.map(text => ({ type: 'response_item', timestamp,
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })));
    fs.writeFileSync(filename, rows.map(JSON.stringify).join('\n'));
  }
  write(['A', 'B', 'C']);
  const result = await invoke(f, args(f));
  assert.equal(result.code, 0);
  const snapshotFile = fs.readdirSync(f.out).find(name => name.endsWith('.json'));
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.out, snapshotFile)));
  assert.deepEqual(snapshot.instructions.filter(item => item.id.startsWith('codex:')).map(item => item.text),
    ['A', 'B', 'C']);
  const instruction = snapshot.instructions.find(item => item.text === 'B');
  const original = fs.readFileSync(f.config);
  write(['A', 'C']);
  assert.equal((await operation(f, { ...f.request, op: 'exclude_query',
    target: { kind: 'instruction', instrId: instruction.id, ref: instruction.ref } })).code, 'target_changed');
  assert.deepEqual(fs.readFileSync(f.config), original);
});
test('concurrent exclusion preserves rules and held lock returns config_busy', async t => {
  const f = fixture(t);
  const initial = await initialize(f);
  const query = { ...f.request, op: 'exclude_query', target: { kind: 'session', provider: 'claude', sessionId: 's' } };
  const preview = await operation(f, query);
  assert.equal(preview.equiv_count, 1);
  const commit = { ...query, op: 'exclude_commit', token: preview.token };
  const original = JSON.parse(fs.readFileSync(f.config));
  original.exclude.sessions.push('claude:existing');
  fs.writeFileSync(f.config, JSON.stringify(original));
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config)).exclude.sessions, ['claude:existing']);
  fs.writeFileSync(f.config + '.lock', 'synthetic lock');
  assert.equal((await operation(f, commit)).code, 'config_busy');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config)).exclude.sessions, ['claude:existing']);
  fs.unlinkSync(f.config + '.lock');
  const item = initial.snapshot.instructions[0];
  const otherQuery = { ...query, target: { kind: 'instruction', instrId: item.id, ref: item.ref } };
  const otherPreview = await operation(f, otherQuery);
  const responses = await Promise.all([operation(f, commit), operation(f,
    { ...otherQuery, op: 'exclude_commit', token: otherPreview.token })]);
  assert.ok(responses.every(response => ['ok', 'config_busy'].includes(response.code)));
  assert.ok(responses.some(response => response.code === 'ok'));
  const config = JSON.parse(fs.readFileSync(f.config));
  assert.ok(config.exclude.sessions.includes('claude:existing'));
  if (responses[0].code === 'ok') assert.ok(config.exclude.sessions.includes('claude:s'));
  if (responses[1].code === 'ok') {
    assert.equal(config.exclude.instructions.length, 1);
    assert.equal(config.exclude.instructions[0].id, item.id);
  }
  const m = await cli;
  assert.equal(m.escapeTerminal('normal\u001b[31m\u0000\u0085'), 'normal\\u001b[31m\\u0000\\u0085');
});
test('terminal confirmation displays escaped preview and never displays ssh stderr', async t => {
  const f = fixture(t);
  await initialize(f);
  f.write('Synthetic \u001b[31m\u0001 instruction');
  const snapshotResult = await invoke(f, args(f));
  assert.equal(snapshotResult.code, 0);
  const snapshotFile = fs.readdirSync(f.out).find(name => name.endsWith('.json'));
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.out, snapshotFile)));
  assert.equal(snapshot.instructions.length, 1);
  const item = snapshot.instructions[0];
  assert.equal(item.text, 'Synthetic \u001b[31m\u0001 instruction');
  const preview = await invoke(f, ['remote', '--host', 'synthetic@host', 'exclude',
    '--now', NOW, '--instruction', item.id + '#' + item.ref, '--orca-bin', f.request.orca_bin], 'n\n',
  { ...f.env, FAKE_SSH_STDERR: 'RAW_SSH_SENTINEL' });
  assert.equal(preview.spawns(), 1);
  assert.equal(preview.code, 1);
  assert.match(preview.output(), /Synthetic \\u001b\[31m\\u0001 instruction/);
  assert.equal(preview.output().includes('\u001b'), false);
  assert.equal(preview.output().includes('\u0001'), false);
  assert.equal((preview.output() + preview.errors()).includes('RAW_SSH_SENTINEL'), false);
});

test('PR1c B CLI snapshot label persists locally and remotely and preserves other config bytes', async t => {
  const f = fixture(t);
  await initialize(f);
  const before = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  for (const remote of [true, false]) {
    const argv = remote ? args(f, ['--label', 'codev2'])
      : ['snapshot', '--now', NOW, '--out-dir', f.out, '--orca-bin', f.request.orca_bin, '--label', 'Mac'];
    const result = await invoke(f, argv);
    assert.equal(result.code, 0, result.errors());
    assert.equal(result.spawns(), 1);
    const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
    const snapshotFile = fs.readdirSync(f.out).find(name => name.endsWith('.json'));
    const snapshot = JSON.parse(fs.readFileSync(path.join(f.out, snapshotFile), 'utf8'));
    assert.equal(snapshot.machine.label, remote ? 'codev2' : 'Mac');
    assert.equal(config.machine_label, snapshot.machine.label);
    config.machine_label = before.machine_label;
    assert.equal(JSON.stringify(config), JSON.stringify(before));
  }
});

test('PR1c B invalid labels and labels on exclude are rejected by Mac with zero spawn', async t => {
  const f = fixture(t);
  const good = await initialize(f);
  const allowed = await invoke(f, args(f, ['--label', 'codev2']));
  assert.equal(allowed.code, 0, allowed.errors());
  assert.equal(allowed.spawns(), 1);
  const before = fs.readFileSync(f.config);
  const denied = recordingSpawn(t);
  for (const argv of ['a b', '-x', 'x'.repeat(33), ''].map(function invalidLabel(label) {
    return args(f, ['--label', label]);
  }).concat([args(f, ['--label']), args(f, ['--label', 'Mac', '--label', 'codev2']),
    [...exclusionArgs(f), '--label', 'codev2']])) {
    const result = await invoke(f, argv, '', f.env, denied.spawnImpl);
    assert.equal(result.code, 2);
    assert.match(result.errors(), /^request_invalid\nhint: [^\n]+\n$/);
    assert.equal(result.spawns(), 0);
    assert.deepEqual(fs.readFileSync(f.config), before);
  }
  assert.equal(denied.calls.length, 0);
  assert.equal(fs.existsSync(good.file), true);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`CLI ${signal} reaps its detached executor and descendant before returning`, async t => {
    const f = fixture(t);
    const good = await initialize(f);
    const before = fs.readFileSync(good.file);
    const probe = descendantProbe(t, f.root);
    const env = { ...f.env, FAKE_SSH_MODE: 'hang_descendant', FAKE_SSH_DESCENDANT_PID: probe.pidFile };
    const running = invoke(f, args(f), '', env);
    await probe.readPid();
    process.emit(signal);
    const result = await running;
    assert.equal(result.code, 1);
    await probe.waitForExit();
    assert.deepEqual(fs.readFileSync(good.file), before);
    assert.equal(process.listenerCount(signal), 0);
  });
}

test('CLI opt-in flags serialize identically for local and remote and off passes spawn guard', async t => {
  const f = fixture(t);
  const binDir = path.join(f.root, 'bin');
  fs.mkdirSync(binDir);
  fs.symlinkSync(f.request.orca_bin, path.join(binDir, 'orca'));
  const previousPath = process.env.PATH;
  process.env.PATH = binDir + path.delimiter + previousPath;
  f.env.PATH = process.env.PATH;
  t.after(() => { process.env.PATH = previousPath; });
  for (const remote of [false, true]) {
    for (const [flags, bin] of [[[], null], [['--orca'], 'orca'], [['--orca-bin', f.request.orca_bin], f.request.orca_bin]]) {
      const argv = [...(remote ? ['remote', '--host', 'synthetic@host'] : []),
        'snapshot', '--now', NOW, '--out-dir', f.out, ...flags];
      let request;
      const io = capture();
      const code = await (await cli).main(argv, { ...io, env: f.env,
        spawnImpl(command, args, options) {
          const child = require('node:child_process').spawn(command, args, options);
          const original = child.stdin.end.bind(child.stdin);
          child.stdin.end = (data, ...rest) => {
            request = JSON.parse(data.toString().split('\n')[0].slice('const REQUEST = '.length, -1));
            return original(data, ...rest);
          };
          return child;
        } });
      assert.equal(code, 0, io.errors());
      assert.equal(request.orca_bin, bin);
    }
  }
  for (const flags of [['--orca', '--orca-bin', f.request.orca_bin], ['--orca', '--orca']]) {
    const denied = recordingSpawn(t);
    const result = await invoke(f, ['snapshot', '--out-dir', f.out, ...flags], '', f.env, denied.spawnImpl);
    assert.equal(result.code, 2);
    assert.match(result.errors(), /^request_invalid/);
    assert.equal(denied.calls.length, 0);
  }
  for (const flag of ['--orca', '--orca-bin']) {
    const result = await invoke(f, ['answer', '--instruction', 'claude:s:uu#' + 'a'.repeat(16),
      '--file-fp', 'b'.repeat(16), flag, ...(flag === '--orca-bin' ? [f.request.orca_bin] : [])]);
    assert.equal(result.code, 2);
  }
});

test('U7 real local CLI collects transcripts without Orca installation or artifacts', t => {
  const f = fixture(t);
  const codex = path.join(f.home, '.codex/sessions/s.jsonl');
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.writeFileSync(codex, [
    { type: 'session_meta', timestamp: NOW, payload: { id: 'cx', cwd: '/synthetic/repo', source: 'cli', thread_source: 'user' } },
    { type: 'response_item', timestamp: NOW, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex instruction' }] } }
  ].map(JSON.stringify).join('\n'));
  const emptyPath = path.join(f.root, 'empty-bin');
  fs.mkdirSync(emptyPath);
  const env = { ...f.env, PATH: emptyPath };
  // The opt-in control must reach ENOENT rather than the test guard.
  delete env.NODE_TEST_CONTEXT;
  delete env.PALANTIR_BLOCK_REAL_SPAWN;
  const entry = path.resolve(__dirname, '../../scripts/session-snapshot.mjs');
  assert.equal(fs.existsSync(path.join(f.home, 'Library')), false);
  assert.equal(fs.existsSync(path.join(f.home, 'orchestration.db')), false);
  for (const flags of [[], ['--orca']]) {
    const value = spawnSync(process.execPath, [entry, 'snapshot', '--now', NOW, '--out-dir', f.out, ...flags],
      { env, encoding: 'utf8' });
    assert.equal(value.status, 0, value.stderr);
    const snapshot = JSON.parse(fs.readFileSync(path.join(f.out, fs.readdirSync(f.out).find(n => n.endsWith('.json')))));
    assert.ok(snapshot.sessions.length > 0);
    assert.ok(snapshot.instructions.length > 0);
    assert.deepEqual(snapshot.sessions.map(s => s.provider).sort(), ['claude', 'codex']);
    assert.equal(snapshot.coverage.orca.state, flags.length ? 'unavailable' : 'off');
  }
});

test('Fleet SSH ports are passed as SSH options, with invalid ports rejected before spawning', async t => {
  const f = fixture(t);
  const argv = args(f);
  const result = await invoke(f,[...argv,'--port','2217']);
  assert.equal(result.code,0,result.errors());
  const ssh = JSON.parse(fs.readFileSync(f.env.FAKE_SSH_ARGV_LOG));
  assert.deepEqual(ssh.slice(0,6), ['-o','BatchMode=yes','-p','2217','--','synthetic@host']);
  for (const port of ['0','65536','22x','-V']) {
    const invalid = await invoke(f,[...argv,'--port',port]);
    assert.equal(invalid.code,2);
    assert.equal(invalid.spawns(),0);
  }
});

test('remote Node PATH prefixes use a quoted sh command under POSIX and csh-like login shells', async t => {
  const f = fixture(t);
  const dirs = ['claude', 'node', 'default'].map(name => path.join(f.root, name));
  const [first, second, fallback] = dirs;
  for (const dir of dirs) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n', { mode: 0o700 });
  }
  const result = await invoke(f, args(f, ['--remote-path-prefix', first + ':' + second]));
  assert.equal(result.code, 0, result.errors());
  const ssh = JSON.parse(fs.readFileSync(f.env.FAKE_SSH_ARGV_LOG));
  assert.deepEqual(ssh.slice(0, 4), ['-o', 'BatchMode=yes', '--', 'synthetic@host']);
  const remoteCommand = ssh.slice(4).join(' ');
  assert.equal(remoteCommand, "/bin/sh -c 'PATH=" + first + ':' + second + ':"$PATH" exec node "$@"\' node --no-warnings -');
  const cshLike = path.join(f.root, 'csh-like');
  fs.writeFileSync(cshLike, '#!/bin/sh\ncase "$2" in [a-zA-Z_]*=*) exit 64;; esac\nexec /bin/sh "$@"\n', { mode: 0o700 });
  const shellOptions = { env: { PATH: fallback }, encoding: 'utf8' };
  assert.equal(spawnSync(cshLike, ['-c', 'PATH=/bin exec node'], shellOptions).status, 64);
  for (const dir of dirs) {
    const binary = path.join(dir, 'node');
    for (const shell of ['/bin/sh', cshLike]) {
      const probe = spawnSync(shell, ['-c', remoteCommand], shellOptions);
      assert.ifError(probe.error);
      assert.equal(probe.status, 0, probe.stderr);
      assert.equal(probe.stdout, binary + '\n--no-warnings\n-\n');
    }
    fs.unlinkSync(binary);
  }
  const denied = recordingSpawn(t);
  for (const argv of [
    ...['', 'relative', '/opt/bin:relative', '/opt/bin:', '/opt/bin::/node/bin', '/opt/bin\n',
      '/opt/bin:/node/$(pwd)', "/opt/bin:/node/'quoted", '/opt/bin;pwd'].map(prefix =>
      args(f, ['--remote-path-prefix', prefix])),
    args(f, ['--remote-path-prefix', '/opt/bin', '--remote-node', '/opt/bin/node']),
    ['snapshot', '--out-dir', f.out, '--remote-path-prefix', '/opt/bin'],
  ]) {
    const result = await invoke(f, argv, '', f.env, denied.spawnImpl);
    assert.equal(result.code, 2);
    assert.equal(result.spawns(), 0);
  }
  assert.deepEqual(denied.calls, []);
});
