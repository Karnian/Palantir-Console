const listenMode = process.env.PALANTIR_LISTEN_MODE === 'socket' ? 'socket' : 'direct';
let expectedListen;
if (listenMode === 'socket') {
  if (process.env.LISTEN_PID !== String(process.pid)
    || process.env.LISTEN_FDS !== '1'
    || process.env.LISTEN_FDNAMES !== 'palantir-http') {
    console.error('[boot] invalid_socket_activation');
    process.exit(1);
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('LISTEN_')) delete process.env[key];
  }
  const { SocketAddress } = require('node:net');
  expectedListen = SocketAddress.parse(process.env.PALANTIR_EXPECT_LISTEN ?? '');
  if (!expectedListen?.port) {
    console.error('[boot] invalid_expected_listen_address');
    process.exit(1);
  }
  // Exercise the same spawn path as app children. Node may reuse descriptor
  // 3 in the child, so check whether it is a socket instead of requiring EBADF.
  const { spawnSync } = require('node:child_process');
  const probe = spawnSync(process.execPath, ['-e', `
    try {
      if (require('node:fs').fstatSync(3).isSocket()) process.exit(1);
    } catch (error) {
      if (error.code !== 'EBADF') process.exit(1);
    }
  `], { stdio: 'ignore', timeout: 3000 });
  if (probe.status !== 0) {
    console.error('[boot] socket_activation_fd_inherited');
    process.exit(1);
  }
}

const {
  prepareActorTokenEnvironment,
  resolveDotEnvPath,
  buildActorTokenAppOptions,
} = require('./services/actorTokenPolicy');

// Actor credentials must never live in the repository .env that a
// Top/Operator CLI can read. A one-shot mode-0600 JSON file is validated,
// consumed, and unlinked before dotenv or any agent starts.
// Resolve the path once and pass that exact path to both the security check
// and dotenv. dotenv.config() does not itself honor DOTENV_CONFIG_PATH.
const dotenvPath = resolveDotEnvPath();
const actorTokenBootstrap = prepareActorTokenEnvironment({ envPath: dotenvPath });

// quiet: true — dotenv prints a promotional "tip" line (linking an unrelated
// third-party site) on every load by default; suppress it for clean boot logs.
// PALANTIR_SKIP_DOTENV opts out entirely — playwright.config.js sets it for
// both e2e webServers so a developer's local .env (PALANTIR_TOKEN, PORT,
// etc.) can't leak into test runs that assume no-auth on the default port.
if (!process.env.PALANTIR_SKIP_DOTENV) {
  require('dotenv').config({ quiet: true, path: dotenvPath });
}

const { createApp } = require('./app');
const { createDatabase, openOwnedDatabase } = require('./db/database');
const { bootstrapClaudeAuthFromEnv } = require('./services/authResolver');
const { cleanupStaleTmuxStartupArtifacts } = require('./services/executionEngine');

// Bootstrap removes inherited OAuth by default. Only the explicit legacy
// mode persists credentials to .claude-auth.json or restores them from it.
bootstrapClaudeAuthFromEnv();

// A SIGKILL between persisting a worker's stdin/capability and the tmux
// bootstrap consuming it bypasses in-process cleanup. Sweep only Palantir's
// exact one-shot artifact names before any worker can be recovered or spawned.
const staleTmuxArtifacts = cleanupStaleTmuxStartupArtifacts();
if (staleTmuxArtifacts.prompts || staleTmuxArtifacts.capabilities) {
  console.warn(
    `[security] Removed stale tmux worker artifacts: prompts=${staleTmuxArtifacts.prompts} capabilities=${staleTmuxArtifacts.capabilities}`,
  );
}

const port = process.env.PORT || 4177;
const dbPath = process.env.PALANTIR_DB || require('node:path').join(__dirname, 'palantir.db');
const controlSocket = process.env.PALANTIR_CONTROL_SOCKET;
const ownedDatabase = listenMode === 'socket' || Boolean(controlSocket) || process.env.PALANTIR_DB_OWNER_LOCK === '1';
let database;
let app;
try {
  if (dbPath === ':memory:' && ownedDatabase) throw new Error('invalid_database_path');
  database = ownedDatabase ? openOwnedDatabase(dbPath) : createDatabase(dbPath);
  app = createApp({
    ...buildActorTokenAppOptions({ env: process.env, actorTokenBootstrap }),
    database,
    listenMode,
    controlSocket,
  });
} catch (err) {
  database?.close();
  console.error('[boot]', err);
  process.exit(1);
}

// Bind policy (PR1 / NEW-S1 + P0-1): do NOT expose an unauthenticated
// console to the network. Default to loopback. Allow 0.0.0.0 only when:
//   (a) PALANTIR_TOKEN is set (auth enforced), OR
//   (b) the operator explicitly sets HOST (e.g. HOST=0.0.0.0).
// This is a breaking change for deployments that previously relied on the
// implicit 0.0.0.0 bind — see README "Binding policy" for the migration.
const hasAuth = Boolean(actorTokenBootstrap?.authToken || process.env.PALANTIR_TOKEN);
const explicitHost = process.env.HOST;
let host;
if (explicitHost) {
  host = explicitHost;
  if (!hasAuth && (host === '0.0.0.0' || host === '::')) {
    console.warn(`[security] WARNING: HOST=${host} without PALANTIR_TOKEN — listening on all interfaces WITHOUT authentication. Set PALANTIR_TOKEN or bind to 127.0.0.1.`);
  }
} else {
  host = hasAuth ? '0.0.0.0' : '127.0.0.1';
}

if (!hasAuth) {
  console.warn('[security] No PALANTIR_TOKEN set — auth disabled.');
  console.warn(`[security] Listening on ${host}. Set PALANTIR_TOKEN to require auth and expose on 0.0.0.0.`);
}
if (hasAuth && process.env.PALANTIR_AGENT_PROCESS_ISOLATION !== 'verified') {
  console.warn('[security] Agent API capabilities disabled: managers/workers are not declared OS-user/container isolated.');
}

const bootInfo = app.bootInfo || {};
console.log(`[boot] packageVersion=${bootInfo.packageVersion || 'null'} gitSha=${bootInfo.gitSha || 'null'} startedAt=${bootInfo.startedAt || 'null'} bootId=${bootInfo.bootId || 'null'}`);

const server = expectedListen ? app.listen({ fd: 3, backlog: 128 }) : app.listen(port, host);
server.on('error', (err) => {
  const code = err?.code || err?.message || 'UNKNOWN';
  console.error(`[boot] listen failed on ${host}:${port}: ${code}`);
  process.exit(1);
});
server.once('listening', async () => {
  if (expectedListen) {
    const actual = server.address();
    if (actual?.address !== expectedListen.address || actual.port !== expectedListen.port) {
      console.error('[boot] socket_activation_address_mismatch');
      process.exit(1);
    }
  }
  if (!expectedListen && !controlSocket) {
    const display = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    console.log(`Palantir Console running at http://${display}:${port}`);
    return;
  }
  try { await app.deployControl.listen(server, app.deployStatusInfo); }
  catch (err) {
    console.error('[boot] control socket failed:', err.message);
    process.exit(1);
  }
  const address = server.address();
  const display = ['0.0.0.0', '::'].includes(address.address) ? 'localhost'
    : address.family === 'IPv6' ? `[${address.address}]` : address.address;
  console.log(`Palantir Console running at http://${display}:${address.port}`);
});

// Graceful shutdown: wire OS signals to app.shutdown() which disposes
// manager sessions, stops lifecycle monitor, and closes the database.
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} received, shutting down...`);
  // Watchdog FIRST: installed before any await so a hung in-flight distill drain
  // (or a rejecting app.shutdown) can never block exit (Codex BLOCKER).
  const configuredWatchdogMs = Number(process.env.PALANTIR_SHUTDOWN_WATCHDOG_MS);
  const watchdogMs = Number.isFinite(configuredWatchdogMs) && configuredWatchdogMs > 0
    ? configuredWatchdogMs
    : 20000;
  const committed = app.deployControl.currentState() === 'committed';
  const shutdownWatchdogMs = committed ? Math.min(2500, watchdogMs) : watchdogMs;
  const watchdog = setTimeout(() => {
    console.warn('[shutdown] Forcing exit after timeout');
    process.exit(committed ? 0 : 1);
  }, shutdownWatchdogMs);
  watchdog.unref();
  // Refuse new connections BEFORE the (possibly slow) async cleanup, so requests
  // don't arrive against torn-down services / a closing DB (Codex SERIOUS).
  app.deployControl.close();
  if (!committed) server.close(() => console.log('[shutdown] HTTP server closed'));
  // PR5b: app.shutdown() may return a promise (waits for an in-flight distill
  // drain before closing the DB).
  try {
    if (app.shutdown) await app.shutdown();
  } catch (err) {
    console.warn('[shutdown] app.shutdown error:', err && err.message);
  }
  clearTimeout(watchdog);
  process.exit(0);
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
