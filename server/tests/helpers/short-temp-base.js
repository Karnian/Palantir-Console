'use strict';
const fs = require('node:fs');
const os = require('node:os');

function shortTempBase() {
  // Darwin's default TMPDIR can be too long for Unix socket paths. Linux has
  // no /private/tmp, so use its configured temp directory. Resolve symlinks
  // on both platforms so runtime directories pass canonical-path checks.
  return fs.realpathSync(process.platform === 'darwin' ? '/private/tmp' : os.tmpdir());
}

module.exports = { shortTempBase };
