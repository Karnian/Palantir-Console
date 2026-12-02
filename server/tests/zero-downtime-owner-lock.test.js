const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openOwnedDatabase } = require('../db/database');
const { startApp, testDirectory } = require('./fixtures/zero-downtime');

test('direct boots can still use a private in-memory database', async t => {
  const root = testDirectory(t);
  const app = startApp(t, { root, env: { PALANTIR_DB: ':memory:' } });
  await app.waitFor(/Palantir Console running at http:\/\/127\.0\.0\.1:0\n/);
  assert.equal(fs.existsSync(path.join(root, ':memory:')), false);
});

test('ordinary direct boots accept a symlinked database and leave no ownership sidecar', async t => {
  const root = testDirectory(t);
  const database = path.join(root, 'actual.db');
  const alias = path.join(root, 'alias.db');
  fs.writeFileSync(database, '');
  fs.symlinkSync(database, alias);
  const app = startApp(t, { root, env: { PALANTIR_DB: alias } });
  await app.waitFor(/Palantir Console running at http:\/\/127\.0\.0\.1:0\n/);
  assert.equal(fs.existsSync(database + '.owner'), false);
  assert.equal(fs.existsSync(alias + '.owner'), false);
  app.child.kill('SIGTERM');
  assert.deepEqual(await app.exited, [0, null]);
  const controlled = startApp(t, { root, env: { PALANTIR_DB: alias, PALANTIR_CONTROL_SOCKET: path.join(root, 'control.sock') } });
  assert.deepEqual(await controlled.exited, [1, null]);
  assert.match(controlled.output, /invalid_database_path/);
});

test('one process owns the canonical database until it shuts down', async t => {
  const root = testDirectory(t);
  const app = startApp(t, { root, env: { PALANTIR_DB_OWNER_LOCK: '1' } });
  await app.waitFor(/Palantir Console running/);
  const dbPath = path.join(root, 'app.db');
  const alias = path.join(root, 'alias');
  fs.symlinkSync(root, alias, 'dir');
  const contender = startApp(t, { root, env: { PALANTIR_DB_OWNER_LOCK: '1', PALANTIR_DB: path.join(alias, 'app.db') } });
  assert.deepEqual(await contender.exited, [1, null]);
  assert.match(contender.output, /db_owner_locked/);

  // Maintenance uses node:sqlite against the same sidecar.
  const { acquireLock } = await import('../../scripts/deploy/database.mjs');
  assert.throws(() => acquireLock(dbPath + '.owner', 'db_owner_locked', { owner: true }), /db_owner_locked/);

  app.child.kill('SIGTERM');
  assert.deepEqual(await app.exited, [0, null]);
  const owned = openOwnedDatabase(path.join(alias, 'app.db'));
  try {
    assert.equal(owned.dbPath, fs.realpathSync(dbPath));
  } finally {
    owned.close();
  }
});

test('database symlinks and hard links are refused', t => {
  const root = testDirectory(t);
  const file = path.join(root, 'app.db');
  fs.writeFileSync(file, '');
  const symlink = path.join(root, 'symlink.db');
  fs.symlinkSync(file, symlink);
  assert.throws(() => openOwnedDatabase(symlink), /invalid_database_path/);

  const hardlink = path.join(root, 'hardlink.db');
  fs.linkSync(file, hardlink);
  assert.throws(() => openOwnedDatabase(hardlink), /invalid_database_path/);
  assert.throws(() => openOwnedDatabase(file), /invalid_database_path/);
  assert.equal(fs.existsSync(file + '.owner'), false);
});
