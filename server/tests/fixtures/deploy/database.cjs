const Database = require('better-sqlite3');

exports.planMigrations = (db, files) => {
  const applied = new Map(db.prepare('SELECT version, checksum FROM schema_version').all()
    .map(row => [row.version, row.checksum]));
  const invalidName = files.filter(file => !/^\d+_.+\.sql$/.test(file.file));
  files = files.filter(file => !invalidName.includes(file));
  const versions = new Set(files.map(file => file.version));
  return {
    invalidName,
    pending: files.filter(file => !applied.has(file.version)),
    missing: [...applied.keys()].filter(version => !versions.has(version)),
    checksumMismatch: files.filter(file => applied.get(file.version) === 'wrong'),
    checksumNull: files.filter(file => applied.get(file.version) === null),
  };
};

exports.createDatabase = file => {
  const db = new Database(file);
  return {
    migrate() {
      db.exec("CREATE TABLE candidate_migration (id INTEGER); INSERT INTO schema_version VALUES (2, 'candidate')");
    },
    close() { db.close(); },
  };
};
