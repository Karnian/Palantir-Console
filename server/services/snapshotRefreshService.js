'use strict';

const fs = require('node:fs');
const path = require('node:path');
const store = require('./observeSnapshotStore');
const { isSafeId, validateSnapshot } = require('./observeSnapshotPolicy');
const { reapProcessGroup } = require('../utils/reapProcessGroup');
const { acquireSnapshotRefreshLock } = require('../utils/snapshotRefreshLock');

const { parseSnapshotTargets } = require('./snapshotTargets');
const { prepareSnapshotCli, runSnapshotCli, reapCliRun, cancelCliRun } = require('./snapshotCliRunner');
const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
const expectedMachineId = target => target.machineId ?? target.expectedId;

function linkSnapshot(source, destination) {
  try { fs.linkSync(source, destination); }
  catch (err) {
    if (err.code === 'EEXIST') throw fail('machine_unlinked');
    throw err;
  }
}

function adoptSnapshot(root, dir, machineId, dest) {
  const existing = store.readSnapshot({ on: true, root }, machineId);
  if (existing.ok) return true;
  if (existing.reason === 'not_found') return false;
  if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory()) throw fail('invalid_output');

  // Check the displaced file before discarding it. A manual export may have
  // replaced the invalid file since it was read.
  const previousRoot = fs.mkdtempSync(path.join(dir, 'previous-'));
  const previous = path.join(previousRoot, path.basename(dest));
  try { fs.renameSync(dest, previous); }
  catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (fs.lstatSync(previous).isDirectory()) throw Object.assign(fail('invalid_output'), { preserveStaging: true });
  if (!store.readSnapshot({ on: true, root: previousRoot }, machineId).ok) return false;
  try { linkSnapshot(previous, dest); }
  catch (err) {
    if (err.code !== 'machine_unlinked') err.preserveStaging = true;
    throw err;
  }
  throw fail('machine_unlinked');
}

function integer(raw, fallback, minimum) {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(String(raw))) throw fail('snapshot_refresh_config_invalid');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > 2147483647) {
    throw fail('snapshot_refresh_config_invalid');
  }
  return value;
}

function createSnapshotRefreshService(options = {}) {
  const env = { ...(options.env || process.env) };
  const observe = options.observeState || { on: false };
  let targets = []; let code = null; let intervalMs = 0; let timeoutMs = 120000;
  try {
    targets = parseSnapshotTargets(env.PALANTIR_SNAPSHOT_TARGETS);
    intervalMs = integer(env.PALANTIR_SNAPSHOT_REFRESH_MS, 300000, 0);
    timeoutMs = integer(env.PALANTIR_SNAPSHOT_TIMEOUT_MS, 120000, 1);
  } catch (err) {
    code = err.code || 'snapshot_targets_invalid';
    (options.warn || console.warn)(code);
  }
  const registry = options.registry;
  registry?.setConfiguredTargets(targets);
  const configValid = !code;
  const configured = observe.on && configValid;
  let enabled = configured && (targets.length > 0 || !!registry);
  let releaseLock;
  if (enabled) {
    try {
      releaseLock = acquireSnapshotRefreshLock(stagingBase(), { kill: options.lockKill });
      if (!releaseLock) { enabled = false; code = 'snapshot_refresh_locked'; }
      else cleanOldStaging();
    } catch (err) {
      releaseLock?.(); releaseLock = null;
      enabled = false; code = err.code === 'snapshot_refresh_locked' ? err.code : 'snapshot_staging_invalid';
      (options.warn || console.warn)(code);
    }
  }
  code ||= !observe.on ? 'observe_off' : !targets.length && !registry ? 'snapshot_targets_unset' : null;
  const makeEntry = target => ({ target, running: false, last_success_at: null, last_attempt_at: null,
    last_result: null, locked: false, task: null, run: null, failedPgid: null });
  let entries = configValid ? targets.map(makeEntry) : [];
  const retired = new Set();
  let closed = false; let shutdownPromise; let timer;
  function reconcile() {
    if (!registry || !configured || closed) return;
    const old = new Map(entries.map(entry => [entry.target.name, entry]));
    entries = registry.list(targets).map(target => {
      const entry = old.get(target.name);
      if (entry && entry.target.generation === target.generation && entry.target.remoteNode === target.remoteNode &&
        entry.target.remotePathPrefix === target.remotePathPrefix && entry.target.invalid === target.invalid) {
        old.delete(target.name);
        entry.target = target;
        return entry;
      }
      return makeEntry(target);
    });
    for (const entry of old.values()) {
      if (entry.run) cancelCliRun(entry.run, 'cancelled');
      if (entry.running || entry.locked) {
        retired.add(entry);
        entry.task?.finally(() => { if (!entry.locked) retired.delete(entry); });
      }
    }
  }
  function state() {
    reconcile();
    return { enabled: !!(enabled && entries.length), code: code || (!entries.length ? 'snapshot_targets_unset' : null),
      ...(registry && !closed && observe.on ? { inactive_devices: registry.inactiveDevices() } : {}),
      closed, auto_interval_ms: enabled && entries.length ? intervalMs : 0,
      targets: entries.map(entry => ({ name: entry.target.name, machine_id: entry.target.machineId,
        ...(entry.target.node ? { node_id: entry.target.node, display_name: entry.target.displayName } : {}),
        running: entry.running, last_success_at: entry.last_success_at, last_attempt_at: entry.last_attempt_at,
        last_result: entry.last_result ? { ...entry.last_result } : null, locked: entry.locked })) };
  }

  function privateDirectory(dir) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
      throw fail('invalid_output');
    }
    fs.chmodSync(dir, 0o700);
  }
  function stagingBase() {
    if (!observe.on || fs.realpathSync(observe.root) !== observe.root) throw fail('invalid_output');
    const base = path.join(observe.root, '.staging');
    privateDirectory(base);
    return base;
  }
  function cleanOldStaging() {
    const base = stagingBase();
    for (const name of fs.readdirSync(base)) {
      if (name.startsWith('.')) continue;
      if (!isSafeId(name)) continue;
      const dir = path.join(base, name);
      privateDirectory(dir);
      for (const old of fs.readdirSync(dir)) fs.rmSync(path.join(dir, old), { recursive: true, force: true });
    }
  }
  function staging(entry) {
    const parent = path.join(stagingBase(), entry.target.machineId || entry.target.name);
    privateDirectory(parent);
    const dir = fs.mkdtempSync(path.join(parent, 'run-'));
    fs.chmodSync(dir, 0o700);
    return dir;
  }
  function argumentsFor(target, dir) {
    const argv = target.kind === 'ssh' ? ['remote', '--host', target.host] : [];
    if (target.port) argv.push('--port', String(target.port));
    if (target.remotePathPrefix) argv.push('--remote-path-prefix', target.remotePathPrefix);
    else if (target.remoteNode) argv.push('--remote-node', target.remoteNode);
    argv.push('snapshot', '--out-dir', dir);
    if (target.label) argv.push('--label', target.label);
    if (target.orcaBin) argv.push('--orca-bin', target.orcaBin);
    else if (target.orca === true) argv.push('--orca');
    return argv;
  }
  async function execute(entry, run) {
    let dir;
    let validating = false;
    let preserveStaging = false;
    const target = run.target;
    const expectedId = expectedMachineId(target);
    try {
      if (target.invalid) return { code: target.invalid };
      if (run.cancelled || closed || (target.generation && !registry.current(target, targets))) return { code: 'cancelled' };
      const cli = prepareSnapshotCli({ ...options, env, source: 'snapshot-refresh:cli' });
      dir = staging(entry); run.dir = dir;
      const result = await runSnapshotCli({ ...cli, argv: argumentsFor(target, dir), run,
        timeoutMs, reapOptions: options.reapOptions, spawn: options.spawn, maxStdoutBytes: 65536 });
      if (run.cancelled) return { code: run.cancelled };
      if (result.status_code !== 0) return result;
      validating = true;
      const batch = store.readAllSnapshots({ on: true, root: dir });
      if (!batch.ok || batch.snapshots.length !== 1) return { code: 'invalid_output' };
      const output = batch.snapshots[0];
      if (!output.ok) {
        // Store rejects filename/id disagreements too; inspect only its bounded, policy-valid candidate.
        if (expectedId != null && output.reason === 'policy_violation' && output.bytes <= store.STORE_LIMITS.fileBytes) {
          const filename = path.join(dir, `${output.machineId}.json`);
          const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          try {
            const stat = fs.fstatSync(fd);
            const size = stat.size;
            if (stat.isFile() && size <= store.STORE_LIMITS.fileBytes) {
              const raw = Buffer.alloc(size);
              fs.readSync(fd, raw, 0, size, 0);
              const candidate = JSON.parse(raw.toString('utf8'));
              if (validateSnapshot(candidate).ok && candidate.machine.id !== expectedId) {
                return { code: 'machine_mismatch' };
              }
            }
          } finally { fs.closeSync(fd); }
        }
        return { code: 'invalid_output' };
      }
      const machineId = output.snapshot.machine.id;
      if (expectedId != null && machineId !== expectedId) return { code: 'machine_mismatch' };
      if (run.cancelled || closed) return { code: run.cancelled || 'cancelled' };
      if (fs.realpathSync(observe.root) !== observe.root) return { code: 'invalid_output' };
      const source = path.join(dir, `${machineId}.json`);
      const dest = path.join(observe.root, `${machineId}.json`);
      const install = (replace, adopt) => {
        if (!replace && adopt && adoptSnapshot(observe.root, dir, machineId, dest)) return;
        fs.chmodSync(source, 0o600);
        if (replace) {
          fs.renameSync(source, dest);
          return;
        }
        // Staging cleanup unlinks the source after the pin transaction completes.
        linkSnapshot(source, dest);
      };
      if (target.generation)
        return { code: registry.publish(target, machineId, targets, install) };
      if (registry && !registry.current(target, targets)) return { code: 'target_changed' };
      install(true);
      return { code: 'ok' };
    } catch (err) {
      preserveStaging = err.preserveStaging;
      if (run.pgid) {
        try { await reap(run); } catch { entry.locked = true; return { code: 'reap_failed' }; }
      }
      if (err.code === 'reap_failed') { entry.locked = true; return { code: 'reap_failed' }; }
      if (err.code === 'machine_unlinked') return { code: err.code };
      return { code: run.cancelled || (validating ? 'invalid_output' : 'failed'),
        ...(!run.cancelled && !validating ? { status_code: null } : {}) };
    } finally {
      if (dir && !preserveStaging) fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const reap = run => reapCliRun(run, options.reapOptions);
  const cancel = cancelCliRun;
  function start(entry) {
    if (entry.running || entry.locked || closed) return entry.task;
    const target = entry.target;
    const machineId = expectedMachineId(target);
    if (!target.invalid && [...entries, ...retired].some(old => {
      if (old === entry || !(old.running || old.locked)) return false;
      const collecting = old.run?.target || old.target;
      return !collecting.invalid && ((target.node && collecting.node === target.node) ||
        (machineId && (expectedMachineId(collecting) === machineId || expectedMachineId(old.target) === machineId)));
    })) {
      entry.last_result = { code: 'previous_collection_pending' };
      return;
    }
    const run = { target, cancelled: null, pgid: null };
    run.cancellation = new Promise(resolve => { run.resolveCancellation = resolve; });
    entry.running = true; entry.run = run; entry.last_attempt_at = new Date().toISOString();
    entry.task = Promise.resolve().then(() => execute(entry, run)).then(result => {
      entry.last_result = result;
      if (entry.locked) entry.failedPgid = run.pgid;
      if (result.code === 'ok') entry.last_success_at = new Date().toISOString();
    }).finally(() => { entry.running = false; entry.run = null; });
    return entry.task;
  }
  function refresh(names) {
    if (closed) throw fail('snapshot_refresh_closed', 409);
    reconcile();
    if (!enabled || !entries.length) throw fail(code || 'snapshot_targets_unset', 503);
    if (names !== undefined && (!Array.isArray(names) || names.some(name =>
      typeof name !== 'string' || !entries.some(entry => entry.target.name === name)))) throw fail('request_invalid');
    const selected = names === undefined ? entries : entries.filter(entry => names.includes(entry.target.name));
    if (selected.some(entry => entry.locked)) throw fail('reap_failed', 409);
    for (const entry of selected) start(entry);
    return state();
  }
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    closed = true; (options.clearInterval || clearInterval)(timer);
    const all = [...entries, ...retired];
    for (const entry of all) if (entry.run) cancel(entry.run, 'cancelled');
    shutdownPromise = Promise.allSettled(all.map(entry => entry.task)).then(async () => {
      const cleanup = await Promise.allSettled(all.filter(entry => entry.locked).map(async entry => {
        await reapProcessGroup(entry.failedPgid, options.reapOptions);
        entry.failedPgid = null;
      }));
      if (cleanup.some(result => result.status === 'rejected')) throw fail('reap_failed', 503);
      releaseLock?.(); releaseLock = null;
    });
    return shutdownPromise;
  }
  if (enabled && intervalMs) {
    timer = (options.setInterval || setInterval)(() => {
      reconcile();
      if (!closed) for (const entry of entries) start(entry);
    }, intervalMs);
    timer.unref?.();
  }
  return { state, refresh, shutdown, settled: () => Promise.allSettled([...entries, ...retired].map(entry => entry.task)) };
}

module.exports = { createSnapshotRefreshService };
