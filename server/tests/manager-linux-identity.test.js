'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createLinuxIdentityProbe } = require('../sessionHost/linuxIdentity');

function fixture(t, { executableName } = {}) {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'palantir-proc-'));
  t.after(() => fs.rmSync(proc, { recursive: true, force: true }));
  const id = randomUUID(), bootId = randomUUID();
  const boot = path.join(proc, 'sys/kernel/random/boot_id');
  fs.mkdirSync(path.dirname(boot), { recursive: true });
  fs.writeFileSync(boot, bootId);
  const exe = executableName ?
    path.join(fs.realpathSync(proc), executableName) : fs.realpathSync(process.execPath);
  if (executableName) fs.writeFileSync(exe, '');
  function add(pid, ppid, marker = id, executable = exe, comm = 'name ) space') {
    const dir = path.join(proc, String(pid));
    fs.mkdirSync(dir);
    const fields = ['S', ppid, ...Array(17).fill('0'), '9812'];
    fs.writeFileSync(path.join(dir, 'stat'), Buffer.concat([
      Buffer.from(`${pid} (`), Buffer.from(comm), Buffer.from(`) ${fields.join(' ')}`),
    ]));
    fs.writeFileSync(path.join(dir, 'environ'), 'PALANTIR_OWNED_INCARNATION=' + marker + '\0');
    fs.symlinkSync(executable, path.join(dir, 'exe'));
    return dir;
  }
  const signals = [];
  const probe = createLinuxIdentityProbe({
    proc,
    pinnedPath: exe,
    uid: fs.statSync(proc).uid,
    kill: (...args) => signals.push(args),
  });
  return { id, boot, startTime: bootId + '/9812', add, probe, signals };
}

function failRead(t, method, file, code, when = () => true) {
  const original = fs[method];
  t.mock.method(fs, method, (filename, ...args) => {
    if (filename === file && when()) throw Object.assign(Error(code), { code });
    return original(filename, ...args);
  });
}

test('Linux recovery requires one pinned root, exact incarnation, boot ID and start ticks, fails closed on incomplete enumeration', (t) => {
  const { id, boot, add, probe, signals } = fixture(t);
  add(100, 1);
  add(101, 100, id, '/worker');
  const unrelated = add(102, 1, randomUUID());
  const [root] = probe.findMarked(id).pids;
  assert.equal(root.pid, 100);
  assert.deepEqual(
    probe.listMarkedDescendants(id).pids.map((p) => p.pid),
    [101]
  );
  assert.equal(probe.verifyThenSignal(root.pid, root.startedAt, 'SIGTERM'), 'match');
  fs.writeFileSync(boot, randomUUID());
  assert.equal(probe.verifyThenSignal(root.pid, root.startedAt, 'SIGTERM'), 'mismatch_confirmed');
  assert.equal(signals.length, 1);
  fs.unlinkSync(path.join(unrelated, 'environ'));
  fs.mkdirSync(path.join(unrelated, 'environ'));
  assert.equal(probe.findMarked(id).status, 'query_failed');
  assert.equal(probe.listMarkedDescendants(id).status, 'query_failed');
});

test('Linux probes count and skip unrelated permission errors while finding marked descendants', (t) => {
  const { id, startTime, add, probe } = fixture(t);
  const child = process.pid + 1, grandchild = child + 1;
  add(child, process.pid);
  add(grandchild, child, id, '/worker');
  const unreadableEnv = add(child + 2, 1, randomUUID());
  failRead(t, 'readFileSync', path.join(unreadableEnv, 'environ'), 'EACCES');
  const diagnostics = { skippedUnreadable: 1 };
  assert.deepEqual(probe.findMarked(id), {
    status: 'ok', pids: [{ pid: child, startedAt: startTime }], diagnostics,
  });
  assert.deepEqual(probe.listMarkedDescendants(id), {
    status: 'ok', pids: [{ pid: grandchild, startedAt: startTime }], diagnostics,
  });
});

test('Linux probes fail closed for a possible orphan with a matching truncated comm', (t) => {
  const { id, add, probe } = fixture(t, { executableName: 'worker) abcdefé-tail' });
  // Linux stores 15 bytes of comm. Here the last byte cuts a UTF-8 character.
  const orphan = add(process.pid + 1, 1, id, undefined, Buffer.from('worker) abcdef\xc3', 'latin1'));
  failRead(t, 'readFileSync', path.join(orphan, 'environ'), 'EACCES');
  const failed = { status: 'query_failed', diagnostics: { skippedUnreadable: 0 } };
  assert.deepEqual(probe.findMarked(id), failed);
  assert.deepEqual(probe.listMarkedDescendants(id), failed);
});

for (const code of ['EPERM', 'ENOENT']) {
  test(`Linux probes fail closed when a matching marker's exe read returns ${code}`, (t) => {
    const { id, add, probe } = fixture(t);
    const orphan = add(process.pid + 1, 1);
    failRead(t, 'readlinkSync', path.join(orphan, 'exe'), code);
    const failed = { status: 'query_failed', diagnostics: { skippedUnreadable: 0 } };
    assert.deepEqual(probe.findMarked(id), failed);
    assert.deepEqual(probe.listMarkedDescendants(id), failed);
  });
}

for (const [file, method, code] of [
  ['environ', 'readFileSync', 'EACCES'],
  ['exe', 'readlinkSync', 'EPERM'],
]) {
  test(`Linux probes fail closed when a descendant's ${file} is unreadable`, (t) => {
    const { id, add, probe } = fixture(t);
    const child = process.pid + 1, intermediate = child + 1;
    add(child, process.pid);
    add(intermediate, child, randomUUID());
    const descendant = add(intermediate + 1, intermediate);
    failRead(t, method, path.join(descendant, file), code);
    const failed = { status: 'query_failed', diagnostics: { skippedUnreadable: 0 } };
    assert.deepEqual(probe.findMarked(id), failed);
    assert.deepEqual(probe.listMarkedDescendants(id), failed);
  });
}

test('Linux probes ignore ENOENT while enumerating and rechecking a vanished process', (t) => {
  const { id, startTime, add, probe } = fixture(t);
  const child = process.pid + 1, vanished = child + 1;
  add(child, process.pid);
  const lateExit = add(vanished, child);
  const earlyExit = add(vanished + 1, child);
  fs.unlinkSync(path.join(earlyExit, 'stat'));
  let reads = 0;
  failRead(t, 'readFileSync', path.join(lateExit, 'stat'), 'ENOENT', () => ++reads % 2 === 0);
  const diagnostics = { skippedUnreadable: 0 };
  assert.deepEqual(probe.findMarked(id), {
    status: 'ok', pids: [{ pid: child, startedAt: startTime }], diagnostics,
  });
  assert.deepEqual(probe.listMarkedDescendants(id), { status: 'ok', pids: [], diagnostics });
});

test('Linux recovery uses the verified parent after a marked intermediary exits', (t) => {
  const { id, startTime, add, probe } = fixture(t);
  const subreaper = process.pid + 1, worker = subreaper + 1, adopted = worker + 1;
  add(subreaper, 1);
  const workerStat = path.join(add(worker, subreaper, id, '/worker'), 'stat');
  const adoptedStat = path.join(add(adopted, worker, id, '/task'), 'stat');
  let workerReads = 0, adoptedReads = 0;
  failRead(t, 'readFileSync', workerStat, 'ENOENT', () => ++workerReads >= 2);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const stat = read(file, ...args);
    return file === adoptedStat && ++adoptedReads >= 2
      ? stat.replace(`) S ${worker} `, `) S ${subreaper} `) : stat;
  });

  const diagnostics = { skippedUnreadable: 0 };
  assert.deepEqual(probe.findMarked(id), {
    status: 'ok', pids: [{ pid: subreaper, startedAt: startTime }], diagnostics,
  });
  assert.deepEqual(probe.listMarkedDescendants(id), {
    status: 'ok', pids: [{ pid: adopted, startedAt: startTime }], diagnostics,
  });
});

test('Linux recovery returns the live marked process when the original root becomes a zombie', (t) => {
  const { id, startTime, add, probe } = fixture(t);
  const root = process.pid + 1, child = root + 1;
  const rootStat = path.join(add(root, 1), 'stat');
  const childStat = path.join(add(child, root), 'stat');
  const read = fs.readFileSync;
  let rootReads = 0, childReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const stat = read(file, ...args);
    if (file === rootStat && ++rootReads >= 2) return stat.replace(') S 1 ', ') Z 1 ');
    if (file === childStat && ++childReads >= 2) return stat.replace(`) S ${root} `, ') S 1 ');
    return stat;
  });

  assert.deepEqual(probe.findMarked(id), {
    status: 'ok', pids: [{ pid: child, startedAt: startTime }], diagnostics: { skippedUnreadable: 0 },
  });
});

test('Linux probes fail closed when an unreadable PID is reparented during the scan', (t) => {
  const { id, add, probe } = fixture(t);
  const child = process.pid + 1;
  add(child, process.pid);
  const moved = child + 1;
  const dir = add(moved, 1);
  const stat = path.join(dir, 'stat');
  const environ = path.join(dir, 'environ');
  const original = fs.readFileSync;
  const before = original(stat, 'utf8');
  const after = before.replace(') S 1 ', `) S ${child} `);
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === environ) {
      fs.writeFileSync(stat, after);
      throw Object.assign(Error('EACCES'), { code: 'EACCES' });
    }
    return original(file, ...args);
  });

  const failed = { status: 'query_failed', diagnostics: { skippedUnreadable: 0 } };
  assert.deepEqual(probe.findMarked(id), failed);
  fs.writeFileSync(stat, before);
  assert.deepEqual(probe.listMarkedDescendants(id), failed);
});

for (const code of ['EACCES', 'EPERM']) {
  test(`Linux hidepid tolerates ${code} on stat only for another UID`, (t) => {
    const { id, startTime, add, probe } = fixture(t);
    const child = process.pid + 1;
    add(child, process.pid);
    const hidden = add(child + 1, 1, randomUUID());
    const stat = fs.statSync;
    const uid = stat(hidden).uid;
    let hiddenUid = uid + 1;
    t.mock.method(fs, 'statSync', (file, ...args) => {
      if (file === hidden) return { uid: hiddenUid };
      return stat(file, ...args);
    });
    failRead(t, 'readFileSync', path.join(hidden, 'stat'), code);
    const diagnostics = { skippedUnreadable: 0 };
    assert.deepEqual(probe.findMarked(id), {
      status: 'ok', pids: [{ pid: child, startedAt: startTime }], diagnostics,
    });
    assert.deepEqual(probe.listMarkedDescendants(id), { status: 'ok', pids: [], diagnostics });

    hiddenUid = uid;
    assert.deepEqual(probe.findMarked(id), { status: 'query_failed', diagnostics });
    assert.deepEqual(probe.listMarkedDescendants(id), { status: 'query_failed', diagnostics });
  });
}
