'use strict';
const { EventEmitter } = require('node:events');
const hostProcess = require('./hostProcess');
const { loadSdkAdapter, bundledExecutable } = require('./sdkAdapter');
const { createPlatformIdentityProbe } = require('./psIdentity');
function unavailableAdapter() {
  const unavailable = () => { throw new Error('adapter_unavailable'); };
  return { unavailable: true, events: new EventEmitter(), checkSettings: () => Promise.reject(new Error('adapter_unavailable')),
    accountInfo: () => Promise.reject(new Error('adapter_unavailable')),
    facts: () => ({ exited: true, aborted: false }),
    start: unavailable, send: unavailable, decide: unavailable, interrupt: unavailable, close: unavailable, signal: unavailable };
}
async function main(args = process.argv.slice(2)) {
  if (process.env.PALANTIR_LEGACY_CLAUDE_CREDENTIAL_ACCESS === '1') throw new Error('legacy_credential_mode');
  const index = args.indexOf('--runtime-dir');
  if (index === -1 || !args[index + 1]) throw new Error('runtime_dir_required');
  const noIdleExit = args.some((arg, position) => position !== index + 1 && arg === '--no-idle-exit');
  let adapter = unavailableAdapter();
  let identityProbe = { findMarked: () => ({ status: 'query_failed' }), check: () => 'query_failed' };
  try {
    const executablePath = bundledExecutable();
    identityProbe = createPlatformIdentityProbe({ pinnedPath: executablePath });
    adapter = await loadSdkAdapter({ executablePath, identityProbe });
  } catch { /* Missing SDK or bundled executable keeps the host available for diagnostics. */ }
  return hostProcess.startHost({ runtimeDir: args[index + 1], adapter, identityProbe, noIdleExit });
}
if (require.main === module) main().catch(error => {
  process.stderr.write((['legacy_credential_mode', 'host_locked'].includes(error.message) ? error.message : 'host_start_failed') + '\n');
  process.exitCode = 1;
});
module.exports = { main, unavailableAdapter };
