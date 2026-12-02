const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createDatabase, planMigrations } = require('../db/database');
const { testDirectory } = require('./fixtures/zero-downtime');

const file = (version, sql = 'SELECT 1;') => ({
  version, file: `${version}_test.sql`, sql, checksum: createHash('sha256').update(sql).digest('hex'),
});

test('plan reports all four differences on a read-only DB without executing SQL', t => {
  const dbPath = path.join(testDirectory(t), 'app.db');
  const writable = new Database(dbPath);
  writable.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, content_sha256 TEXT)');
  const files = [file(1), file(3), file(4), file(5, 'CREATE TABLE must_not_run (id INTEGER);')];
  const insert = writable.prepare('INSERT INTO schema_version VALUES (?, ?)');
  insert.run(1, files[0].checksum);
  insert.run(2, 'missing from candidate');
  insert.run(3, 'old checksum');
  insert.run(4, null);
  writable.close();
  const before = fs.readFileSync(dbPath);
  const readonly = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(planMigrations(readonly, files), {
      pending: [files[3]], missing: [2], checksumMismatch: [files[1]], checksumNull: [files[2]], invalidName: [],
    });
  } finally {
    readonly.close();
  }
  assert.deepEqual(fs.readFileSync(dbPath), before);
});

test('plan handles legacy ledgers and absent schema_version without writing the schema', () => {
  const db = new Database(':memory:');
  try {
    const files = [file(1)];
    assert.deepEqual(planMigrations(db, files), {
      pending: files, missing: [], checksumMismatch: [], checksumNull: [], invalidName: [],
    });
    assert.deepEqual(db.pragma('table_info(schema_version)'), []);
    db.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY); INSERT INTO schema_version VALUES (1)');
    assert.deepEqual(planMigrations(db, files), {
      pending: [], missing: [], checksumMismatch: [], checksumNull: files, invalidName: [],
    });
    assert.deepEqual(db.pragma('table_info(schema_version)').map(row => row.name), ['version']);
  } finally {
    db.close();
  }
});

test('deploy tool can plan against the actual migrated database and candidate files', async t => {
  const dbPath = path.join(testDirectory(t), 'app.db');
  const db = createDatabase(dbPath);
  db.migrate();
  db.close();
  const { planReleaseMigrations } = await import('../../scripts/deploy/database.mjs');
  assert.doesNotThrow(() => planReleaseMigrations(path.resolve(__dirname, '../..'), dbPath));
});

test('planner and migration runner share filename and duplicate-version rules', t => {
  const root = testDirectory(t);
  const database = createDatabase(':memory:');
  t.after(database.close);
  const valid = file(1);
  fs.writeFileSync(path.join(root, valid.file), valid.sql);
  for (const [name, error] of [
    ['1test.sql', /malformed migration filename/],
    ['1_.sql', /malformed migration filename/],
    ['0_zero.sql', /positive integer/],
    ['9007199254740992_big.sql', /positive integer/],
    ['01_duplicate.sql', /duplicate migration version/],
  ]) {
    const invalid = { ...file(1), file: name };
    fs.writeFileSync(path.join(root, name), invalid.sql);
    const plan = planMigrations(database.db, [valid, invalid, { file: 'README.md' }]);
    assert.deepEqual(plan.invalidName, [invalid]);
    assert.deepEqual(plan.pending, [valid]);
    assert.throws(() => database.migrate(root), error);
    fs.unlinkSync(path.join(root, name));
  }
});
