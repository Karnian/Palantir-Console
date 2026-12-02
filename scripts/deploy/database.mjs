import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { DeployError, fail, syncDirectory, syncFile } from './common.mjs';

export function acquireLock(file, busyCode, { owner = false } = {}) {
  let db;
  try {
    if (!fs.existsSync(file)) {
      try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    if (owner) {
      db.exec('CREATE TABLE IF NOT EXISTS deploy_owner_heartbeat (pid INTEGER NOT NULL)');
      db.exec('DELETE FROM deploy_owner_heartbeat');
      db.prepare('INSERT INTO deploy_owner_heartbeat VALUES (?)').run(process.pid);
      db.exec('COMMIT');
    }
    return () => db.close();
  } catch (error) {
    db?.close();
    if (error.errcode === 5 || error.errcode === 6) fail(busyCode);
    fail('sqlite_lock_failed');
  }
}

export function canonicalDb(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) fail('invalid_database_path');
    return fs.realpathSync(file);
  } catch { fail('invalid_database_path'); }
}

export function planReleaseMigrations(release, file) {
  const require = createRequire(path.join(release, 'package.json'));
  let planMigrations;
  try { ({ planMigrations } = require('./server/db/database.js')); }
  catch { fail('migration_check_unavailable'); }
  if (typeof planMigrations !== 'function') fail('migration_check_unavailable');
  let db;
  try {
    const Database = require('better-sqlite3');
    const directory = path.join(release, 'server/db/migrations');
    const files = fs.readdirSync(directory).filter(name => name.endsWith('.sql')).sort().map(file => {
      const sql = fs.readFileSync(path.join(directory, file), 'utf8');
      return { file, version: Number.parseInt(file, 10), sql, checksum: createHash('sha256').update(sql).digest('hex') };
    });
    db = new Database(canonicalDb(file), { readonly: true, fileMustExist: true });
    const plan = planMigrations(db, files);
    const fields = ['pending', 'missing', 'checksumMismatch', 'checksumNull'];
    if (!fields.every(key => Array.isArray(plan?.[key]))) fail('migration_check_unavailable');
    if (fields.some(key => plan[key].length)) {
      fail(`migration_plan_not_empty (${fields.map(key => `${key}=${plan[key].length}`).join(', ')})`);
    }
  } catch (error) {
    if (error instanceof DeployError) throw error;
    fail('migration_check_unavailable');
  } finally { db?.close(); }
}

function integrityCheck(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || rows[0].integrity_check !== 'ok') fail('database_integrity_check_failed');
  } finally { db.close(); }
}

export function databaseChecksum(file) {
  const digest = createHash('sha256');
  const buffer = Buffer.alloc(64 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, bytes));
    return digest.digest('hex');
  } finally { fs.closeSync(fd); }
}

export function verifyBackup(file, expectedChecksum) {
  if (expectedChecksum !== databaseChecksum(file)) fail('maintenance_backup_checksum_mismatch');
  integrityCheck(file);
}

export function databaseMatchesBackup(file, expectedChecksum) {
  return !fs.existsSync(file + '-wal') && !fs.existsSync(file + '-shm') && databaseChecksum(file) === expectedChecksum;
}

export function sameMigrationState(file, backupPath) {
  const read = filePath => {
    const db = new DatabaseSync(filePath, { readOnly: true });
    try { return db.prepare('SELECT * FROM schema_version ORDER BY version').all(); }
    finally { db.close(); }
  };
  try { return JSON.stringify(read(file)) === JSON.stringify(read(backupPath)); }
  catch { return false; }
}

export async function backupAndMigrate({ file, backupPath, release, onBackup }) {
  const dbPath = canonicalDb(file);
  const unlock = acquireLock(`${dbPath}.owner`, 'db_owner_locked', { owner: true });
  const tmp = `${backupPath}.tmp`;
  try {
    if (fs.existsSync(backupPath)) fail('maintenance_backup_already_exists');
    fs.closeSync(fs.openSync(tmp, 'wx', 0o600));
    const source = new DatabaseSync(dbPath, { readOnly: true });
    try { await backup(source, tmp); } finally { source.close(); }
    integrityCheck(tmp);
    syncFile(tmp);
    fs.renameSync(tmp, backupPath);
    syncDirectory(path.dirname(backupPath));
    onBackup(databaseChecksum(backupPath));
    const require = createRequire(path.join(release, 'package.json'));
    const database = require('./server/db/database.js').createDatabase(dbPath);
    try { database.migrate(); } finally { database.close(); }
  } finally {
    try { fs.rmSync(tmp, { force: true }); }
    finally { unlock(); }
  }
}

export function restoreBeforeAdmit(file, backupPath, deployId, { expectedChecksum } = {}) {
  const dbPath = canonicalDb(file);
  const unlock = acquireLock(`${dbPath}.owner`, 'db_owner_locked', { owner: true });
  const preserved = `${dbPath}.before-restore-${deployId}`;
  const tmp = `${dbPath}.restore-${deployId}.tmp`;
  try {
    if (expectedChecksum !== undefined) {
      verifyBackup(backupPath, expectedChecksum);
      if (databaseMatchesBackup(dbPath, expectedChecksum)) return;
    }
    fs.rmSync(tmp, { force: true });
    fs.copyFileSync(backupPath, tmp, fs.constants.COPYFILE_EXCL);
    if (expectedChecksum !== undefined && databaseChecksum(tmp) !== expectedChecksum) {
      fail('maintenance_backup_checksum_mismatch');
    }
    integrityCheck(tmp);
    syncFile(tmp);
    // Keep the live main file in place until the atomic replacement. WAL
    // sidecars must be moved out before the restored main file is opened.
    if (!fs.existsSync(preserved)) {
      const copy = `${preserved}.tmp`;
      fs.copyFileSync(dbPath, copy);
      syncFile(copy);
      fs.renameSync(copy, preserved);
      syncDirectory(path.dirname(dbPath));
    }
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        if (fs.existsSync(preserved + suffix)) fail('database_restore_sidecar_exists');
        fs.renameSync(dbPath + suffix, preserved + suffix);
      }
    }
    syncDirectory(path.dirname(dbPath));
    fs.renameSync(tmp, dbPath);
    syncDirectory(path.dirname(dbPath));
  } finally {
    try { fs.rmSync(tmp, { force: true }); }
    finally { unlock(); }
  }
}
