'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createLinuxIdentityProbe } = require('../sessionHost/linuxIdentity');
test('Linux recovery requires one pinned root, exact incarnation, boot ID and start ticks, fails closed on incomplete enumeration', (t) => {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'palantir-proc-'));
  t.after(() => fs.rmSync(proc, { recursive: true, force: true }));
  const id = randomUUID(),
    boot = (root) => path.join(root, 'sys/kernel/random/boot_id');
  fs.mkdirSync(path.dirname(boot(proc)), { recursive: true });
  fs.writeFileSync(boot(proc), randomUUID());
  function add(pid, ppid, marker, exe) {
    const dir = path.join(proc, String(pid));
    fs.mkdirSync(dir);
    const fields = ['S', ppid, ...Array(17).fill('0'), '9812'];
    fs.writeFileSync(path.join(dir, 'stat'), pid + ' (name with ) space) ' + fields.join(' '));
    fs.writeFileSync(path.join(dir, 'environ'), 'PALANTIR_OWNED_INCARNATION=' + marker + '\0');
    fs.symlinkSync(exe, path.join(dir, 'exe'));
  }
  const exe = fs.realpathSync(process.execPath);
  add(100, 1, id, exe);
  add(101, 100, id, '/worker');
  add(102, 1, randomUUID(), exe);
  const signals = [];
  const probe = createLinuxIdentityProbe({
    proc,
    pinnedPath: exe,
    uid: fs.statSync(proc).uid,
    kill: (...args) => signals.push(args),
  });
  const [root] = probe.findMarked(id).pids;
  assert.equal(root.pid, 100);
  assert.deepEqual(
    probe.listMarkedDescendants(id).pids.map((p) => p.pid),
    [101]
  );
  assert.equal(probe.verifyThenSignal(root.pid, root.startedAt, 'SIGTERM'), 'match');
  fs.writeFileSync(boot(proc), randomUUID());
  assert.equal(probe.verifyThenSignal(root.pid, root.startedAt, 'SIGTERM'), 'mismatch_confirmed');
  assert.equal(signals.length, 1);
  fs.rmSync(proc + '/102/environ');
  fs.mkdirSync(proc + '/102/environ');
  assert.equal(probe.findMarked(id).status, 'query_failed');
  assert.equal(probe.listMarkedDescendants(id).status, 'query_failed');
});
