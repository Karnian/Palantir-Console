import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, fail, SHA } from './common.mjs';

const smokeScript = fileURLToPath(new URL('./smoke.cjs', import.meta.url));
const installedMarker = '.git-palantir-installed';

export async function resolveCandidate(git, name) {
  if (!/^[a-fA-F0-9]{7,40}$/.test(name)) fail('invalid_candidate_sha');
  const { stdout } = await git('rev-parse', '--verify', `${name}^{commit}`);
  const sha = stdout.trim();
  if (!SHA.test(sha)) fail('invalid_candidate_sha');
  try { await git('merge-base', '--is-ancestor', sha, 'origin/main'); }
  catch { fail('candidate_not_on_origin_main'); }
  return sha;
}

function fixtureEnv(fixture) {
  return {
    HOME: fixture,
    TMPDIR: fixture,
    TMUX_TMPDIR: fixture,
    XDG_CONFIG_HOME: path.join(fixture, 'config'),
    XDG_DATA_HOME: path.join(fixture, 'data'),
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOST: '127.0.0.1',
    PORT: '0',
    NODE_TEST_CONTEXT: 'palantir-deploy-smoke',
    PALANTIR_BLOCK_REAL_SPAWN: '1',
    PALANTIR_SKIP_DOTENV: '1',
    PALANTIR_LISTEN_MODE: 'direct',
    PALANTIR_DB: path.join(fixture, 'palantir.db'),
    PALANTIR_OBSERVE_SNAPSHOT_DIR: path.join(fixture, 'snapshots'),
    PALANTIR_SESSION_HUB_DIR: path.join(fixture, 'session-hub'),
    PALANTIR_SESSION_HOST_RUNTIME_DIR: path.join(fixture, 'session-host'),
    PALANTIR_MEMORY_DISTILL: '0',
    PALANTIR_MASTER_XPROJECT_SCAN: '0',
    PALANTIR_FLEET_HEARTBEAT: '0',
  };
}

export function validateProductionConfig(release, settings) {
  const require = createRequire(path.join(release, 'package.json'));
  try {
    require('./server/services/snapshotTargets.js').parseSnapshotTargets(settings.env.PALANTIR_SNAPSHOT_TARGETS);
    // The app uses JSON.parse for these values and derives actor policy without
    // opening the one-shot token file or booting services.
    const peers = JSON.parse(settings.env.PALANTIR_MANAGER_PEERS || '{}');
    if (!peers || Array.isArray(peers) || typeof peers !== 'object') fail('invalid_manager_peers');
    require('./server/services/actorTokenPolicy.js').resolveActorTokenPolicy(settings.env);
  } catch { fail('production_configuration_invalid'); }
}

export async function candidateGeneration(release) {
  const require = createRequire(path.join(release, 'package.json'));
  try {
    const { PROTOCOL_GENERATION } = require('./server/sessionHost/protocol.js');
    if (Number.isSafeInteger(PROTOCOL_GENERATION)) return PROTOCOL_GENERATION;
  } catch { /* Surface the same error for an unreadable candidate contract. */ }
  fail('sh1_generation_unavailable');
}

export async function withRelease(ctx, sha, { dryRun, noInstall, protectedSha, check }, operation) {
  const { settings, run, git, commandEnv } = ctx;
  const release = path.join(settings.releases, sha);
  const mark = path.join(release, installedMarker);
  const existing = fs.lstatSync(release, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) fail('release_worktree_mismatch');
  const installed = fs.existsSync(mark);
  if (installed) {
    if (fs.readFileSync(mark, 'utf8').trim() !== sha) fail('release_worktree_mismatch');
    await check?.(release);
    validateProductionConfig(release, settings);
    return operation(release);
  }
  if (noInstall) fail('release_not_installed');
  if (!dryRun && sha === protectedSha) fail('active_release_installation_unverified');

  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'palantir-deploy-')));
  const target = dryRun ? path.join(scratch, sha) : release;
  let added = false;
  try {
    if (!dryRun) fs.mkdirSync(settings.releases, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(target)) {
      await git('worktree', 'add', '--detach', target, sha);
      added = true;
    } else {
      const { stdout } = await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: target, env: commandEnv });
      if (stdout.trim() !== sha) fail('release_worktree_mismatch');
    }
    const nodeDir = path.dirname(settings.node);
    try {
      await run(settings.node, [path.join(nodeDir, 'npm'), 'ci', '--omit=dev'], {
        cwd: target,
        timeout: 600_000,
        env: {
          ...commandEnv,
          PATH: `${nodeDir}:${commandEnv.PATH}`,
          NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt',
        },
      });
    } catch { fail('npm_install_failed'); }
    await check?.(target);
    const fixture = fs.mkdtempSync(path.join(scratch, 'fixture-'));
    try {
      await run(settings.node, [
        '--permission', '--allow-fs-read=*', `--allow-fs-write=${fixture}`, '--allow-addons',
        smokeScript, path.join(target, 'server/index.js'),
      ], { cwd: fixture, env: fixtureEnv(fixture), timeout: 20_000 });
    } catch { fail('release_smoke_failed'); }
    validateProductionConfig(target, settings);
    if (!dryRun) atomicWrite(path.join(target, installedMarker), `${sha}\n`);
    return await operation(target);
  } finally {
    try {
      if (dryRun && (added || fs.existsSync(target))) await git('worktree', 'remove', '--force', target);
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }
}

export function installedReleases(settings) {
  if (!fs.existsSync(settings.releases)) return [];
  return fs.readdirSync(settings.releases, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && SHA.test(entry.name))
    .flatMap(entry => {
      const mark = path.join(settings.releases, entry.name, installedMarker);
      return fs.existsSync(mark) ? [{ sha: entry.name, time: fs.statSync(mark).mtimeMs }] : [];
    })
    .sort((a, b) => b.time - a.time || a.sha.localeCompare(b.sha));
}
