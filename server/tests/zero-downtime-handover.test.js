'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { inheritedListener, startApp, testDirectory, health } = require('./fixtures/zero-downtime');

test('fd 3 stays reachable while 32 health clients span drain, commit and replacement', { timeout: 20_000 }, async t => {
  const { createControlClient } = await import('../../scripts/deploy/probes.mjs');
  const root = testDirectory(t);
  const listener = await inheritedListener(t);
  const socketPath = path.join(root, 'control.sock');
  const control = createControlClient(socketPath);
  const options = { root, listener, env: { PALANTIR_CONTROL_SOCKET: socketPath } };
  const appA = startApp(t, options);
  await appA.waitFor(/Palantir Console running/);
  const old = await control('status');
  assert.equal(old.state, 'held');
  assert.equal(old.ready, true);
  const deployId = 'handover';
  await control('admit', { deployId, bootId: old.bootId });

  let running = true;
  let completed = 0;
  const errors = [];
  const observedBoots = new Set();
  const allStarted = Promise.withResolvers();
  const loops = Array.from({ length: 32 }, async () => {
    while (running) {
      try {
        const response = await health(listener.port);
        assert.equal(response.statusCode, 200);
        assert.equal(response.listenMode, 'socket');
        observedBoots.add(response.bootId);
      } catch (err) {
        errors.push(err.code ?? err.message);
      }
      if (++completed === 32) allStarted.resolve();
    }
  });
  t.after(() => { running = false; });
  try {
    await allStarted.promise;
    await control('drain', { deployId, deadlineMs: Date.now() + 10_000 });
    const { closedAt, aborted } = await control('commit', { deployId });
    const stoppingAt = performance.now();
    appA.child.kill('SIGTERM');
    assert.deepEqual(await appA.exited, [0, null]);
    assert.ok(performance.now() - stoppingAt < 3000);
    const appB = startApp(t, options);
    await appB.waitFor(/Palantir Console running/);
    const candidate = await control('status');
    assert.notEqual(candidate.bootId, old.bootId);
    assert.equal(candidate.state, 'held');
    assert.equal(candidate.ready, true);
    const candidateHealth = await health(listener.port);
    assert.equal(candidateHealth.bootId, candidate.bootId);
    assert.equal(candidateHealth.control, 'held');
    const gapMs = Date.now() - closedAt;
    await control('admit', { deployId, bootId: candidate.bootId });
    assert.equal((await health(listener.port)).control, 'accepting');
    running = false;
    await Promise.all(loops);
    assert.deepEqual(errors, []);
    assert.deepEqual(observedBoots, new Set([old.bootId, candidate.bootId]));
    assert.equal(aborted, 0);
    t.diagnostic(`gap_ms=${gapMs} requests=${completed} connection_errors=${errors.length}`);
    appB.child.kill('SIGTERM');
    assert.deepEqual(await appB.exited, [0, null]);
  } finally {
    running = false;
  }
});
