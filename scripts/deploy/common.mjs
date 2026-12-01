import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { isIP, SocketAddress } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify, parseEnv } from 'node:util';

const require = createRequire(import.meta.url);
const { assertSpawnAllowed } = require('../../server/utils/spawnGuard');
const exec = promisify(execFile);
export const SOCKET = 'palantir-console.socket';
export const SERVICE = 'palantir-console.service';
export const SHA = /^[a-f0-9]{40}$/;

export class DeployError extends Error {}
export function fail(code) {
  throw new DeployError(code);
}

export async function runCommand(command, args, options) {
  assertSpawnAllowed({ command, source: 'deploy' });
  try {
    return await exec(command, args, { timeout: 90_000, maxBuffer: 1024 * 1024, ...options });
  } catch (error) {
    // execFile errors can contain the complete command and subprocess output.
    throw new DeployError('command_failed', { cause: { exitCode: error.code } });
  }
}

export function safeError(error) {
  return error instanceof DeployError ? error.message : 'unexpected_deploy_error';
}

export function readSettings({ home = homedir(), envFile = process.env.PALANTIR_DEPLOY_ENV_FILE
  || path.join(home, '.config/palantir/server.env'), overrides = {} } = {}) {
  envFile = path.resolve(envFile);
  let env;
  try { env = parseEnv(fs.readFileSync(envFile, 'utf8')); }
  catch { fail('environment_file_unreadable'); }
  const root = path.join(home, '.local/share/palantir');
  const deployDir = path.join(root, 'deploy');
  const host = overrides.host ?? env.HOST;
  const port = Number(overrides.port ?? env.PORT ?? 4177);
  const family = typeof host === 'string' ? isIP(host) : 0;
  const ipv6 = family === 6 ? new SocketAddress({ address: host, family: 'ipv6' }).address : null;
  if (!family || host === '0.0.0.0' || ipv6 === '::' || ipv6 === '::ffff:0.0.0.0') {
    fail('wildcard_or_invalid_listen_address');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('invalid_listen_port');
  const listen = isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  const controlSocket = overrides.controlSocket ?? env.PALANTIR_CONTROL_SOCKET ?? path.join(root, 'run/control.sock');
  const shRuntime = overrides.shRuntime ?? env.PALANTIR_SESSION_HOST_RUNTIME_DIR ?? path.join(root, 'run/session-host');
  const shUnit = overrides.shUnit ?? env.PALANTIR_SESSION_HOST_UNIT ?? 'palantir-session-host.service';
  const node = overrides.node ?? env.PALANTIR_DEPLOY_NODE ?? path.join(home, '.local/opt/node/v22.23.4/bin/node');
  const db = env.PALANTIR_DB;
  const admitTimeoutMs = Number(env.PALANTIR_ADMIT_TIMEOUT_MS ?? 300_000);
  if (!Number.isInteger(admitTimeoutMs) || admitTimeoutMs < 1 || admitTimeoutMs > 2_147_483_647) {
    fail('invalid_admit_timeout');
  }
  if ([envFile, controlSocket, shRuntime, node, ...(db ? [db] : [])].some(file =>
    !path.isAbsolute(file) || /[\u0000-\u001f\u007f"\\%$]/.test(file))) fail('invalid_deploy_path');
  if (!/^[A-Za-z0-9_.@-]+\.service$/.test(shUnit) || shUnit === SERVICE) fail('invalid_session_host_unit');
  if ((env.PALANTIR_LISTEN_MODE !== undefined && env.PALANTIR_LISTEN_MODE !== 'socket')
    || (env.PALANTIR_EXPECT_LISTEN !== undefined && env.PALANTIR_EXPECT_LISTEN !== listen)
    || (env.PALANTIR_CONTROL_SOCKET !== undefined && env.PALANTIR_CONTROL_SOCKET !== controlSocket)
    || (env.PALANTIR_SESSION_HOST_UNIT !== undefined && env.PALANTIR_SESSION_HOST_UNIT !== shUnit)
    || (env.PALANTIR_SESSION_HOST_RUNTIME_DIR !== undefined && env.PALANTIR_SESSION_HOST_RUNTIME_DIR !== shRuntime)) {
    fail('conflicting_unit_environment');
  }
  return { home, envFile, env, root, deployDir, host, port, listen, controlSocket, shRuntime, shUnit, node, db, admitTimeoutMs,
    repo: path.join(home, 'palantir-console'), releases: path.join(root, 'releases'), current: path.join(root, 'current'),
    lock: path.join(deployDir, 'lock.sqlite'), intent: path.join(deployDir, 'intent.json'),
    history: path.join(deployDir, 'history.jsonl') };
}

export function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function syncFile(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function atomicWrite(file, text, mode = 0o600) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', mode);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function removeDurably(file) {
  fs.rmSync(file, { force: true });
  syncDirectory(path.dirname(file));
}
