const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openOwnedDatabase } = require('../db/database');
const { startApp, testDirectory } = require('./fixtures/zero-downtime');

test('one process owns the canonical database until it shuts down', async t => {
  const root = testDirectory(t);
  const app = startApp(t, { root });
  await app.waitFor(/Palantir Console running/);
  const dbPath = path.join(root, 'app.db');
  const alias = path.join(root, 'alias');
  fs.symlinkSync(root, alias, 'dir');
  const contender = startApp(t, { root, env: { PALANTIR_DB: path.join(alias, 'app.db') } });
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
