const Database = require('better-sqlite3');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { readFileSync, readdirSync } = fs;
const { basename, dirname, join, resolve } = require('node:path');

function validateDatabaseFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('invalid_database_path');
  return stat;
}

function openOwnedDatabase(inputPath) {
  const absolute = resolve(inputPath);
  const dbPath = validateDatabaseFile(absolute)
    ? fs.realpathSync(absolute)
    : join(fs.realpathSync(dirname(absolute)), basename(absolute));
  const ownerPath = `${dbPath}.owner`;
  let owner;
  try {
    if (!validateDatabaseFile(ownerPath)) {
      try { fs.closeSync(fs.openSync(ownerPath, 'wx', 0o600)); }
      catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
    owner = new Database(ownerPath, { timeout: 0, fileMustExist: true });
    owner.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    // Match scripts/deploy/database.mjs and retain the exclusive lock after commit.
    owner.exec('CREATE TABLE IF NOT EXISTS deploy_owner_heartbeat (pid INTEGER NOT NULL); DELETE FROM deploy_owner_heartbeat');
    owner.prepare('INSERT INTO deploy_owner_heartbeat VALUES (?)').run(process.pid);
    owner.exec('COMMIT');
  } catch (cause) {
    owner?.close();
    throw new Error('db_owner_locked', { cause });
  }

  try {
    validateDatabaseFile(dbPath);
    const database = createDatabase(dbPath);
    return {
      ...database, dbPath,
      close() {
        database.close();
        owner.close();
      },
    };
  } catch (err) {
    owner.close();
    throw err;
  }
}

/**
 * Creates and initializes a SQLite database with WAL mode and migration support.
 * @param {string} dbPath - Path to the SQLite database file
 * @returns {{ db: Database, migrate: (migrationsDir?: string) => void, close: () => void }}
 */
function createDatabase(dbPath) {
  const db = new Database(dbPath);

  // Performance pragmas
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');

  function migrate(migrationsDir = join(__dirname, 'migrations')) {
    const seenVersions = new Map();
    const migrations = readdirSync(migrationsDir)
      .filter(file => file.endsWith('.sql'))
      .map(file => {
        const match = /^(\d+)_.+\.sql$/.exec(file);
        if (!match) {
          throw new Error(`malformed migration filename "${file}"; expected NNN_name.sql`);
        }

        const version = Number(match[1]);
        if (!Number.isSafeInteger(version) || version <= 0) {
          throw new Error(`migration version must be a positive integer: "${file}"`);
        }

        const duplicate = seenVersions.get(version);
        if (duplicate) {
          throw new Error(`duplicate migration version ${version}: "${duplicate}" and "${file}"`);
        }
        seenVersions.set(version, file);
        return { file, version };
      })
      .sort((a, b) => a.version - b.version);

    // Ensure schema_version table exists (bootstrap)
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT DEFAULT (datetime('now'))
      )
    `);

    const schemaVersionColumns = db.pragma('table_info(schema_version)');
    if (!schemaVersionColumns.some(column => column.name === 'content_sha256')) {
      try {
        db.exec('ALTER TABLE schema_version ADD COLUMN content_sha256 TEXT');
      } catch (err) {
        if (
          err.code !== 'SQLITE_ERROR' ||
          !/duplicate column name:\s*content_sha256/i.test(err.message)
        ) {
          throw err;
        }
      }
    }

    // migrate() is single-runner by design: it reads the applied set once here
    // and loops. Concurrent boot against one DB is unsupported (pre-existing —
    // this read, the ALTER above, and re-execution all assume a single runner;
    // the app runs one control-plane instance per DB). Under that assumption an
    // apply-path row is always created by the current migration's transaction,
    // so the unconditional checksum UPDATE below records the runner's
    // authoritative hash (correcting a migration that self-inserts its own
    // schema_version row). Full concurrent-boot safety is out of scope.
    const appliedRows = db.prepare(
      'SELECT version, content_sha256 FROM schema_version'
    ).all();
    const appliedVersions = appliedRows.map(row => Number(row.version));
    const applied = new Set(appliedVersions);
    const recordedChecksums = new Map(
      appliedRows.map(row => [Number(row.version), row.content_sha256])
    );
    let maxApplied = appliedVersions.length ? Math.max(...appliedVersions) : 0;

    for (const { file, version } of migrations) {
      if (applied.has(version)) {
        const sql = readFileSync(join(migrationsDir, file), 'utf-8');
        const currentChecksum = createHash('sha256').update(sql).digest('hex');
        const recordedChecksum = recordedChecksums.get(version);
        if (recordedChecksum !== null && recordedChecksum !== currentChecksum) {
          throw new Error(
            `migration ${file} content changed after it was applied ` +
            `(recorded ${recordedChecksum.slice(0, 8)} != current ${currentChecksum.slice(0, 8)})`
          );
        }
        continue;
      }
      if (version < maxApplied) {
        throw new Error(
          `retroactive migration ${file} is below the applied head (${maxApplied}) — renumber it above the head`
        );
      }

      const sql = readFileSync(join(migrationsDir, file), 'utf-8');
      const contentSha256 = createHash('sha256').update(sql).digest('hex');
      // Check if this migration opts into FK-off mode (exact first-line match only)
      const firstLine = sql.split('\n')[0].trim();
      const fkOff = firstLine === '-- migrate:no-foreign-keys';

      if (fkOff) {
        // FK-off safe-alter sequence (better-sqlite3 12.10 - pragma string form required)
        if (db.inTransaction) throw new Error('unexpected open txn before FK-off migration');
        db.pragma('foreign_keys = OFF');
        try {
          db.exec('BEGIN');
          db.exec(sql);
          const v = db.pragma('foreign_key_check');
          if (v.length) throw new Error('FK violation: ' + JSON.stringify(v[0]));
          if (!db.prepare('SELECT 1 FROM schema_version WHERE version = ?').get(version)) {
            db.prepare(
              'INSERT INTO schema_version (version, content_sha256) VALUES (?, ?)'
            ).run(version, contentSha256);
          } else {
            db.prepare(
              'UPDATE schema_version SET content_sha256 = ? WHERE version = ?'
            ).run(contentSha256, version);
          }
          db.exec('COMMIT');
        } catch (err) {
          if (db.inTransaction) {
            try { db.exec('ROLLBACK'); } catch (e) { err.rollbackError = e; }
          }
          throw err;
        } finally {
          if (!db.inTransaction) db.pragma('foreign_keys = ON');
        }
      } else {
        db.transaction(() => {
          if (version === 34) {
            // Slice 2a needs procedural evidence union before owner-unique
            // indexes are created; keep merge + DDL atomic in this migration tx.
            require('../services/ownerMergeSlice2a').runSlice2aMerge(db);
          }
          db.exec(sql);
          // If migration already inserts into schema_version, skip duplicate
          const exists = db.prepare(
            'SELECT 1 FROM schema_version WHERE version = ?'
          ).get(version);
          if (!exists) {
            db.prepare(
              'INSERT INTO schema_version (version, content_sha256) VALUES (?, ?)'
            ).run(version, contentSha256);
          } else {
            db.prepare(
              'UPDATE schema_version SET content_sha256 = ? WHERE version = ?'
            ).run(contentSha256, version);
          }
        })();
      }

      applied.add(version);
      maxApplied = version;
    }
  }

  function close() {
    db.close();
  }

  return { db, migrate, close };
}

function planMigrations(db, files) {
  const columns = db.pragma('table_info(schema_version)');
  const checksumColumn = columns.some(column => column.name === 'content_sha256')
    ? 'content_sha256' : 'NULL AS content_sha256';
  const applied = new Map((columns.length
    ? db.prepare(`SELECT version, ${checksumColumn} FROM schema_version ORDER BY version`).all()
    : []).map(row => [Number(row.version), row.content_sha256]));
  const versions = new Set();
  const plan = { pending: [], missing: [], checksumMismatch: [], checksumNull: [] };
  for (const file of files) {
    if (!Number.isSafeInteger(file.version) || file.version <= 0 || versions.has(file.version)) {
      throw new Error(`invalid or duplicate migration version: ${file.file}`);
    }
    versions.add(file.version);
    if (!applied.has(file.version)) plan.pending.push(file);
    else if (applied.get(file.version) === null) plan.checksumNull.push(file);
    else if (applied.get(file.version) !== file.checksum) plan.checksumMismatch.push(file);
  }
  plan.missing = [...applied.keys()].filter(version => !versions.has(version));
  return plan;
}

module.exports = { createDatabase, openOwnedDatabase, planMigrations };
