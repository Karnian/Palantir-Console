const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inheritedListener, startApp, testDirectory } = require('./fixtures/zero-downtime');

test('socket activation adopts fd 3 with a string PID and clears activation from children', async t => {
  const listener = await inheritedListener(t);
  const root = testDirectory(t);
  const inspectChild = `
    const http = require('node:http');
    const emit = http.Server.prototype.emit;
    http.Server.prototype.emit = function(event, ...args) {
      const result = emit.call(this, event, ...args);
      if (event === 'listening') {
        const check = require('node:child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(`
          const assert = require('node:assert/strict');
          const fs = require('node:fs');
          assert.deepEqual(Object.keys(process.env).filter(key => key.startsWith('LISTEN_')), []);
          try { assert.equal(fs.fstatSync(3).isSocket(), false); }
          catch (err) { if (err.code !== 'EBADF') throw err; }
        `)}], { stdio: 'inherit' });
        console.log('child fd check status=' + check.status);
      }
      return result;
    };
  `;
  const app = startApp(t, { root, listener, setup: inspectChild, env: { LISTEN_TEST: 'clear-me' } });
  await app.waitFor(/child fd check status=0/);
  const response = await fetch(`http://${listener.address}:${listener.port}/api/health`);
  assert.equal(response.status, 200);
});

test('socket activation refuses to boot if its child inherits the listener', async t => {
  const listener = await inheritedListener(t);
  const setup = `
    const children = require('node:child_process');
    const spawn = children.spawnSync;
    children.spawnSync = (command, args, options) =>
      spawn(command, args, { ...options, stdio: ['ignore', 'ignore', 'ignore', 3] });
  `;
  const app = startApp(t, { root: testDirectory(t), listener, setup });
  assert.deepEqual(await app.exited, [1, null]);
  assert.match(app.output, /socket_activation_fd_inherited/);
});

for (const [name, env, setListenPid, expected] of [
  ['wrong PID', {}, 'process.env.LISTEN_PID = "0";', /invalid_socket_activation/],
  ['wrong descriptor count', { LISTEN_FDS: '2' }, undefined, /invalid_socket_activation/],
  ['wrong descriptor name', { LISTEN_FDNAMES: 'http' }, undefined, /invalid_socket_activation/],
  ['missing expected address', { PALANTIR_EXPECT_LISTEN: '' }, undefined, /invalid_expected_listen_address/],
  ['different address', { PALANTIR_EXPECT_LISTEN: '127.0.0.2:4177' }, undefined, /socket_activation_address_mismatch/],
]) {
  test(`socket activation refuses ${name}`, async t => {
    const listener = await inheritedListener(t);
    const app = startApp(t, { root: testDirectory(t), listener, env, setListenPid });
    assert.deepEqual(await app.exited, [1, null]);
    assert.match(app.output, expected);
    assert.doesNotMatch(app.output, /Palantir Console running/);
  });
}
