'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { shortTempBase } = require('./short-temp-base');

function nodeForIdentityProbe(t) {
  if (process.platform !== 'linux') return process.execPath;
  const dir = fs.mkdtempSync(path.join(shortTempBase(), 'palantir-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Linux checks unreadable processes by comm. Keep the random part within
  // its 15-byte limit so this pin cannot collide with other Node processes.
  const executable = path.join(dir, `sh1-${randomBytes(5).toString('hex')}`);
  fs.copyFileSync(process.execPath, executable);
  fs.chmodSync(executable, 0o755);
  return executable;
}

module.exports = { nodeForIdentityProbe };
