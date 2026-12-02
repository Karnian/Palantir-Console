#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  atomicWrite, DeployError, fail, readSettings, removeDurably, runCommand, safeError,
  SERVICE, SHA, SOCKET, syncDirectory,
} from './common.mjs';
import {
  acquireLock, backupAndMigrate, canonicalDb, databaseChecksum, databaseMatchesBackup, planReleaseMigrations,
  restoreBeforeAdmit, sameMigrationState, verifyBackup,
} from './database.mjs';
import { createControlClient, healthProbe, listenOverflows, shGeneration, WORK_KINDS } from './probes.mjs';
import { candidateGeneration, installedReleases, resolveCandidate, withRelease } from './releases.mjs';

const script = fileURLToPath(import.meta.url);
const phases = new Set(['draining', 'switching', 'committing', 'restarting', 'rolling_back', 'admitted',
  'maintenance_stopping', 'maintenance_migrating', 'maintenance_starting', 'maintenance_rolling_back']);
const states = new Set(['held', 'accepting', 'draining', 'committed']);
const SYSTEMCTL_TIMEOUT_MS = 70_000;
const STOP_RESERVE_MS = SYSTEMCTL_TIMEOUT_MS + 2000;
const idPattern = /^[a-zA-Z0-9-]{1,80}$/;
const idle = status => WORK_KINDS.every(kind => status.inflight?.[kind] === 0);
const restartLoop = unit => unit.active === 'activating' && unit.sub === 'auto-restart';
const unavailableUnit = unit => (['inactive', 'failed'].includes(unit.active) && unit.job === 0)
  || restartLoop(unit);
const shellQuote = arg => "'" + arg.replaceAll("'", "'\"'\"'") + "'";

function readIntent(settings) {
  let intent;
  try { intent = JSON.parse(fs.readFileSync(settings.intent, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('invalid_deploy_intent');
  }
  if (!idPattern.test(intent?.deployId ?? '') || !phases.has(intent.phase) || !SHA.test(intent.to ?? '')
    || (intent.from === null ? intent.mode !== 'maintenance' : !SHA.test(intent.from ?? ''))) fail('invalid_deploy_intent');
  return intent;
}

function currentRelease(settings) {
  let link;
  try { link = fs.readlinkSync(settings.current); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('invalid_current_symlink');
  }
  const target = path.resolve(settings.root, link);
  if (path.dirname(target) !== settings.releases || !SHA.test(path.basename(target))) fail('invalid_current_symlink');
  return path.basename(target);
}

function switchRelease(settings, sha) {
  if (sha === null) {
    removeDurably(settings.current);
    return;
  }
  const target = path.join(settings.releases, sha);
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) fail('release_not_installed');
  const temp = `${settings.current}.${randomUUID()}.tmp`;
  try {
    fs.symlinkSync(path.relative(settings.root, target), temp);
    fs.renameSync(temp, settings.current);
    syncDirectory(settings.root);
  } finally { fs.rmSync(temp, { force: true }); }
}

function profileSupported(services) {
  return services?.agentApi === false && services?.operatorScheduler === false
    && (services?.memoryDistillScheduler ?? services?.memoryDistill) === false;
}

class Deployment {
  constructor(deps) {
    Object.assign(this, deps);
  }

  async systemctl(...argv) {
    return this.run('systemctl', ['--user', ...argv], { env: this.commandEnv, timeout: SYSTEMCTL_TIMEOUT_MS });
  }

  async unitState(unit) {
    return this.unitProperty(unit, 'ActiveState');
  }

  async unitProperty(unit, property) {
    const { stdout } = await this.systemctl('show', `--property=${property}`, '--value', unit);
    return stdout.trim();
  }

  async unitDetails(unit) {
    const { stdout } = await this.systemctl('show', '--all', '--property=ActiveState,SubState,Job', unit);
    const fields = new Map(stdout.trim().split('\n').map(line => line.split('=', 2)));
    const active = fields.get('ActiveState');
    const sub = fields.get('SubState');
    const job = fields.get('Job');
    if (!active || !sub || job === undefined || !/^\d*$/.test(job)) fail('unit_state_unverified');
    return { active, sub, job: Number(job) };
  }

  async verifyUnitEnvironment() {
    const files = await this.unitProperty(SERVICE, 'EnvironmentFiles');
    const match = /^(\/[^\r\n]+) \(ignore_errors=(?:yes|no)\)$/.exec(files);
    if (!match || /[*?\[\]]/.test(match[1])) fail('unit_environment_unverified');
    let actual;
    try {
      actual = fs.realpathSync(match[1]);
      if (actual !== fs.realpathSync(this.settings.envFile)) fail('unit_environment_mismatch');
    } catch (error) {
      if (error instanceof DeployError) throw error;
      fail('unit_environment_unverified');
    }
    const settings = readSettings({ home: this.settings.home, envFile: actual });
    if (!settings.db) fail('db_path_unverified');
    try { settings.db = canonicalDb(settings.db); }
    catch { fail('db_path_unverified'); }
    this.settings = settings;
  }

  dbAgrees(status) {
    if (typeof status?.dbPath !== 'string' || !path.isAbsolute(status.dbPath)) return false;
    try { return canonicalDb(status.dbPath) === this.settings.db; }
    catch { return false; }
  }

  async status(timeoutMs) {
    const status = await this.control('status', undefined, timeoutMs);
    if (!states.has(status.state) || typeof status.bootId !== 'string' || !status.bootId
      || !SHA.test(status.gitShaFull ?? '') || typeof status.ready !== 'boolean') fail('invalid_control_status');
    return status;
  }

  async availableStatus(timeoutMs) {
    try { return await this.status(timeoutMs); }
    catch (error) {
      if (error instanceof DeployError && error.message === 'control_unavailable') return null;
      throw error;
    }
  }

  release(sha) { return path.join(this.settings.releases, sha); }
  backupPath(intent) { return path.join(this.settings.deployDir, `maintenance-${intent.deployId}.sqlite`); }

  mark(intent, phase, fields = {}) {
    Object.assign(intent, fields, { phase });
    atomicWrite(this.settings.intent, JSON.stringify(intent) + '\n');
  }

  finish(intent, result) {
    const { history } = this.settings;
    const overflowAfter = this.overflows();
    const listenOverflowsDelta = Number.isInteger(intent.overflowBefore) && Number.isInteger(overflowAfter)
      ? overflowAfter - intent.overflowBefore : null;
    const record = {
      deployId: intent.deployId, from: intent.from, to: intent.to, mode: intent.mode ?? 'deploy',
      result, gapMs: Number.isFinite(intent.openedAt) && Number.isFinite(intent.closedAt)
        ? Math.max(0, intent.openedAt - intent.closedAt) : null,
      gapEstimated: Boolean(intent.gapEstimated), aborted: intent.aborted ?? null,
      listenOverflowsDelta, finishedAt: new Date(this.now()).toISOString(),
      ...(intent.mode === 'maintenance' && fs.existsSync(this.backupPath(intent)) ? { backup: this.backupPath(intent) } : {}),
    };
    const entries = this.history();
    if (!entries.some(entry => entry.deployId === intent.deployId)) {
      // Rewrite atomically so a process exit cannot leave a partial JSONL record.
      atomicWrite(history, [...entries, record].map(entry => JSON.stringify(entry)).join('\n') + '\n');
    }
    removeDurably(this.settings.intent);
    if (record.gapMs > 15_000 && record.mode === 'deploy') this.print('warning: replacement_gap_over_15s');
    if (result === 'accepting_unverified') this.print('warning: candidate_already_accepting');
    this.print(JSON.stringify(record));
    return record;
  }

  history() {
    try { return fs.readFileSync(this.settings.history, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      fail('invalid_deploy_history');
    }
  }

  manual(intent, status, unitState) {
    if (intent.mode === 'maintenance' && fs.existsSync(this.backupPath(intent))) {
      // Operator action only, after checking that no work was admitted and stopping both units.
      const command = [this.settings.node, script, 'restore-db', intent.deployId, '--confirm-before-admit'];
      this.print('Restore command (only after operator verification): PALANTIR_DEPLOY_ENV_FILE='
        + shellQuote(this.settings.envFile) + ' ' + command.map(shellQuote).join(' '));
    }
    this.print(JSON.stringify({ phase: intent.phase, current: currentRelease(this.settings), unitState,
      state: status?.state, bootId: status?.bootId, gitShaFull: status?.gitShaFull }));
    fail('manual_recovery_required');
  }

  isOld(intent, status) {
    return Boolean(status) && status.bootId === intent.oldBootId && status.gitShaFull === intent.from;
  }

  async cancel(intent, status, result = 'cancelled') {
    if (!this.isOld(intent, status) || !['accepting', 'draining'].includes(status.state)
      || (status.state === 'draining' && status.deployId !== intent.deployId)) this.manual(intent, status);
    if (currentRelease(this.settings) !== intent.from) switchRelease(this.settings, intent.from);
    if (status.state === 'draining') {
      try { await this.control('cancel', { deployId: intent.deployId }); }
      catch {
        const latest = await this.availableStatus();
        if (!this.isOld(intent, latest) || latest.state !== 'accepting') this.manual(intent, latest);
      }
    }
    return this.finish(intent, result);
  }

  async confirmedHealth(status, mode, timeoutMs) {
    try {
      const health = await this.probe(this.settings, timeoutMs);
      return health?.bootId === status.bootId && health.gitShaFull === status.gitShaFull
        && health.listenMode === 'socket' && health.ready === true && health.control === mode;
    } catch { return false; }
  }

  async preflight(from) {
    if (!from || await this.unitState(SOCKET) !== 'active') fail('socket_mode_required');
    const old = await this.status();
    if (old.state !== 'accepting' || old.ready !== true || old.gitShaFull !== from) fail('active_release_mismatch');
    if (!this.dbAgrees(old)) fail('db_path_unverified');
    if (!profileSupported(old.services)) fail('profile_unsupported');
    if (!await this.confirmedHealth(old, 'accepting', 1500)) fail('socket_mode_required');
    return old;
  }

  async checkSh1(release) {
    const actual = await shGeneration(this.settings);
    if (actual === null) {
      const state = await this.unitState(this.settings.shUnit);
      if (state !== 'inactive' && state !== 'failed') fail('sh1_generation_unavailable');
    } else if (actual !== await candidateGeneration(release)) fail('sh1_generation_mismatch');
  }

  async drain(intent, old, codexWait) {
    const start = this.now();
    const standard = start + this.drainMs;
    const extended = Math.max(standard, start + codexWait);
    const waitUntil = old.inflight?.codex_turn > 0 ? extended : standard;
    const deadlineMs = waitUntil + (intent.mode === 'maintenance' ? STOP_RESERVE_MS : 0);
    if (intent.mode === 'maintenance') this.mark(intent, 'draining', { drainDeadlineMs: deadlineMs });
    try { await this.control('drain', { deployId: intent.deployId, deadlineMs }); }
    catch {
      return { result: await this.cancel(intent, await this.availableStatus(), 'drain_rejected') };
    }
    while (this.now() < waitUntil) {
      const status = await this.availableStatus(Math.max(1, Math.min(1500, waitUntil - this.now())));
      if (status && (!this.isOld(intent, status) || status.state !== 'draining' || status.deployId !== intent.deployId)) {
        return { result: await this.cancel(intent, status, 'drain_cancelled') };
      }
      if (status && idle(status) && this.now() < waitUntil) return { status };
      if (this.now() >= standard && status && WORK_KINDS.some(kind =>
        kind !== 'codex_turn' && status.inflight?.[kind] !== 0)) break;
      await this.sleep(Math.max(0, Math.min(this.pollMs, waitUntil - this.now())));
    }
    return { result: await this.cancel(intent, await this.availableStatus(), 'drain_deadline') };
  }

  async waitCandidate(intent, sha, { excludeBootId = intent.oldBootId } = {}) {
    const deadline = this.now() + this.verifyMs;
    let status = null;
    while (this.now() < deadline) {
      const remaining = () => Math.max(1, deadline - this.now());
      status = await this.availableStatus(Math.min(1500, remaining()));
      if (status && status.gitShaFull === sha && status.bootId !== excludeBootId) {
        if (status.state === 'accepting') return { status, accepting: true };
        if (status.state === 'held' && status.ready && this.now() < deadline
          && await this.confirmedHealth(status, 'held', Math.min(1500, remaining()))) {
          const latest = await this.availableStatus(Math.min(1500, remaining()));
          if (latest?.bootId === status.bootId && latest.gitShaFull === sha) {
            if (latest.state === 'accepting') return { status: latest, accepting: true };
            if (latest.state === 'held' && latest.ready && this.now() < deadline) {
              const verified = this.dbAgrees(latest);
              return { status: latest, held: verified, dbUnverified: !verified };
            }
          }
        }
      }
      await this.sleep(Math.max(0, Math.min(this.pollMs, deadline - this.now())));
    }
    return { status };
  }

  async admit(intent, status, result) {
    if (intent.admitBootId && intent.admitBootId !== status.bootId) this.manual(intent, status);
    this.mark(intent, intent.phase, { admitBootId: status.bootId });
    try { await this.control('admit', { deployId: intent.deployId, bootId: status.bootId }); }
    catch { /* A lost reply still requires confirmation of this exact boot. */ }
    return this.confirmAdmission(intent, status.gitShaFull, result);
  }

  async confirmAdmission(intent, sha, result) {
    let latest;
    try { latest = await this.status(); }
    catch { this.manual(intent); }
    if (latest.bootId !== intent.admitBootId || latest.gitShaFull !== sha || latest.state !== 'accepting'
      || !latest.ready || !this.dbAgrees(latest) || !await this.confirmedHealth(latest, 'accepting', 1500)) {
      if (this.recovering && this.candidateAccepting(intent, latest)) return this.acceptingCandidate(intent);
      this.manual(intent, latest);
    }
    this.mark(intent, 'admitted', { result, openedAt: this.now() });
    return this.finish(intent, result);
  }

  alreadyAccepting(intent, result) {
    this.mark(intent, 'admitted', { result, openedAt: this.now(), gapEstimated: true });
    return this.finish(intent, result);
  }

  candidateAccepting(intent, status) {
    return status?.gitShaFull === intent.to && status.state === 'accepting';
  }

  startFields() {
    return { startIssuedAt: this.now(), admitTimeoutMs: this.settings.admitTimeoutMs };
  }

  insideAdmitWindow(intent) {
    if (!Number.isFinite(intent.startIssuedAt)) return false;
    const timeout = Math.min(this.settings.admitTimeoutMs, intent.admitTimeoutMs ?? this.settings.admitTimeoutMs);
    const elapsed = this.now() - intent.startIssuedAt;
    return elapsed >= 0 && elapsed < timeout;
  }

  async neverAccepted(intent, unit, status) {
    if (status) return status.gitShaFull === intent.to && status.bootId !== intent.oldBootId && status.state === 'held';
    if (intent.admitBootId || !unavailableUnit(unit) || !this.insideAdmitWindow(intent)) return false;
    // A missing or reset systemd timestamp isn't evidence. Require a recorded
    // activation older than this restart and still be inside the admit window.
    let stdout;
    try {
      ({ stdout } = await this.systemctl('show', '--timestamp=us+utc', '--property=ActiveEnterTimestamp', '--value', SERVICE));
    } catch { return false; }
    const match = /^[A-Za-z]{3} (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{6}) UTC$/.exec(stdout.trim());
    const activeAt = match ? Date.parse(`${match[1]}T${match[2]}Z`) : NaN;
    return activeAt < intent.startIssuedAt && this.insideAdmitWindow(intent);
  }

  async rollbackGate(intent, { beforeRestart = false } = {}) {
    // Only stopped/failed units or the observed held boot are safe. An active
    // unit without a valid control response is an unknown state.
    const unit = await this.unitDetails(SERVICE);
    const status = await this.availableStatus();
    if (this.candidateAccepting(intent, status)) {
      if (this.recovering) return { status, accepting: true };
      if (beforeRestart) {
        if (currentRelease(this.settings) === intent.from) switchRelease(this.settings, intent.to);
        this.manual(intent, status, unit);
      }
      if (currentRelease(this.settings) !== intent.to) this.manual(intent, status, unit);
      return { status, accepting: true };
    }
    if (beforeRestart && this.isOld(intent, status) && status.state === 'committed'
      && status.deployId === intent.deployId) return { status };
    if (status?.gitShaFull === intent.to && status.bootId !== intent.oldBootId && status.state === 'held'
      && (!intent.admitBootId || intent.admitBootId === status.bootId)) {
      // Leave room for the durable rollback write and systemd dispatch before
      // the app's own admit timer can expire.
      if (Number.isFinite(intent.startIssuedAt)
        && this.now() - intent.startIssuedAt + 5000 >= this.settings.admitTimeoutMs) this.manual(intent, status, unit);
      return { status };
    }
    if (!status && !intent.admitBootId && unavailableUnit(unit)) {
      if (!this.recovering || !restartLoop(unit)) return { status };
      if (await this.neverAccepted(intent, unit, status)) {
        const latest = await this.availableStatus();
        if (this.candidateAccepting(intent, latest)) return { status: latest, accepting: true };
        if (latest ? await this.neverAccepted(intent, unit, latest) : this.insideAdmitWindow(intent)) {
          return { status: latest };
        }
        this.manual(intent, latest, unit);
      }
    }
    this.manual(intent, status, unit);
  }

  async verify(intent) {
    const candidate = await this.waitCandidate(intent, intent.to);
    if (candidate.accepting) return this.acceptingCandidate(intent);
    if (candidate.dbUnverified) this.print('warning: db_path_unverified');
    if (candidate.held) {
      if (intent.from !== null || await this.firstCutoverCgroups()) return this.admit(intent, candidate.status, 'deployed');
      this.print('warning: first_cutover_requires_distinct_app_and_sh1_cgroups');
    }
    if (intent.mode === 'maintenance') return this.revertMaintenanceCode(intent);
    const gate = await this.rollbackGate(intent);
    if (gate.accepting) return this.acceptingCandidate(intent);
    return this.rollbackRegular(intent);
  }

  async restart(intent) {
    if (currentRelease(this.settings) !== intent.to) this.manual(intent, await this.availableStatus());
    this.mark(intent, 'restarting', this.startFields());
    try { await this.systemctl('restart', SERVICE); }
    catch { /* The observed unit and boot state determine whether rollback is allowed. */ }
    return this.verify(intent);
  }

  async rollbackRegular(intent) {
    if (intent.phase !== 'rolling_back') this.mark(intent, 'rolling_back', { admitBootId: null });
    switchRelease(this.settings, intent.from);
    await this.systemctl('reset-failed', SERVICE);
    const gate = await this.rollbackGate(intent, { beforeRestart: true });
    if (gate.accepting) return this.acceptingCandidate(intent);
    try { await this.systemctl('restart', SERVICE); } catch { /* Inspect the resulting state. */ }
    return this.verifyRollback(intent);
  }

  async verifyRollback(intent) {
    const old = await this.waitCandidate(intent, intent.from);
    if (old.accepting) return intent.admitBootId
      ? this.confirmAdmission(intent, intent.from, 'rolled_back') : this.alreadyAccepting(intent, 'rolled_back');
    if (old.held) return this.admit(intent, old.status, 'rolled_back');
    this.manual(intent, old.status);
  }

  acceptingCandidate(intent) {
    if (this.recovering) {
      if (currentRelease(this.settings) !== intent.to) switchRelease(this.settings, intent.to);
      return this.alreadyAccepting(intent, 'accepting_unverified');
    }
    return intent.admitBootId
      ? this.confirmAdmission(intent, intent.to, 'deployed') : this.alreadyAccepting(intent, 'accepting_unverified');
  }

  async regular(intent, old, codexWait) {
    this.mark(intent, 'draining');
    const drain = await this.drain(intent, old, codexWait);
    if (drain.result) return drain.result;
    this.mark(intent, 'switching');
    switchRelease(this.settings, intent.to);
    this.mark(intent, 'committing', { commitStartedAt: this.now() });
    try { await this.checkSh1(this.release(intent.to)); }
    catch (error) {
      await this.cancel(intent, await this.availableStatus(), 'sh1_check_failed');
      throw error;
    }
    let committed;
    try { committed = await this.control('commit', { deployId: intent.deployId }); }
    catch (error) {
      const status = await this.availableStatus();
      if (this.isOld(intent, status) && status.state === 'committed' && status.deployId === intent.deployId) {
        this.mark(intent, 'committing', { closedAt: intent.commitStartedAt, aborted: status.aborted, gapEstimated: true });
        return this.restart(intent);
      }
      if (error.message === 'control_unavailable' && status?.state === 'draining') {
        // A timed-out commit can still be processing. Recovery must inspect it
        // after the in-progress response has settled.
        this.manual(intent, status);
      }
      return this.cancel(intent, status, error.message === 'not_idle' ? 'not_idle' : 'commit_rejected');
    }
    const closedAt = Number.isFinite(committed.closedAt) ? committed.closedAt : Date.parse(committed.closedAt);
    this.mark(intent, 'committing', {
      closedAt: Number.isFinite(closedAt) ? closedAt : intent.commitStartedAt,
      gapEstimated: !Number.isFinite(closedAt), aborted: committed.aborted,
    });
    return this.restart(intent);
  }

  async stopped() {
    const socket = await this.unitDetails(SOCKET);
    const service = await this.unitDetails(SERVICE);
    return [socket, service].every(unit => unit.active === 'inactive' && unit.job === 0);
  }

  async stop() {
    await this.systemctl('stop', SOCKET, SERVICE);
    if (!await this.stopped()) fail('maintenance_units_not_inactive');
  }

  async start() {
    try { await this.systemctl('start', SOCKET, SERVICE); }
    catch { /* Verification checks the resulting boot and unit state. */ }
  }

  async firstCutoverCgroups() {
    const app = await this.unitProperty(SERVICE, 'ControlGroup');
    const sh1 = await this.unitProperty(this.settings.shUnit, 'ControlGroup');
    return Boolean(app && sh1 && app !== sh1);
  }

  async migrate(intent, { verifyDrain = false, allowLiveRestore = false } = {}) {
    if (verifyDrain) {
      const latest = await this.availableStatus();
      if (!this.isOld(intent, latest) || latest.state !== 'draining' || latest.deployId !== intent.deployId
        || !idle(latest) || !this.dbAgrees(latest) || this.now() + SYSTEMCTL_TIMEOUT_MS >= intent.drainDeadlineMs) {
        return this.cancel(intent, latest, 'drain_cancelled');
      }
    }
    await this.stop();
    try {
      await backupAndMigrate({ file: this.settings.db, backupPath: this.backupPath(intent),
        release: this.release(intent.to),
        onBackup: backupSha256 => this.mark(intent, 'maintenance_migrating', { closedAt: this.now(), backupSha256 }) });
    } catch (error) {
      if (intent.phase === 'maintenance_migrating') {
        if (allowLiveRestore) return this.restoreMaintenance(intent);
        this.manual(intent);
      }
      throw error;
    }
    this.mark(intent, 'maintenance_starting', this.startFields());
    switchRelease(this.settings, intent.to);
    await this.start();
    return this.verify(intent);
  }

  async maintenance(intent, old) {
    if (old) {
      this.mark(intent, 'draining');
      const drain = await this.drain(intent, old, this.codexWait);
      if (drain.result) return drain.result;
    } else if (!await this.stopped()) fail('first_cutover_units_not_inactive');
    this.mark(intent, 'maintenance_stopping');
    return this.migrate(intent, { verifyDrain: Boolean(old), allowLiveRestore: true });
  }

  async revertMaintenanceCode(intent) {
    const current = currentRelease(this.settings);
    if (current !== intent.to) this.manual(intent, await this.availableStatus());
    this.mark(intent, 'maintenance_rolling_back', { rollbackStep: 'stopping_candidate' });
    const unit = await this.unitDetails(SERVICE);
    const status = await this.availableStatus();
    if (this.candidateAccepting(intent, status)) return this.acceptingCandidate(intent);
    if (!await this.neverAccepted(intent, unit, status)) this.manual(intent, status, unit);
    if (!status) {
      const latest = await this.availableStatus();
      if (this.candidateAccepting(intent, latest)) return this.acceptingCandidate(intent);
      if (latest ? !await this.neverAccepted(intent, unit, latest)
        : !this.insideAdmitWindow(intent)) this.manual(intent, latest, unit);
    }
    try { await this.stop(); }
    catch (error) {
      this.print(safeError(error));
      this.manual(intent);
    }
    this.mark(intent, 'maintenance_rolling_back', { rollbackStep: 'current_reverted' });
    switchRelease(this.settings, intent.from);
    this.manual(intent);
  }

  async restoreMaintenance(intent) {
    if (this.recovering) this.manual(intent);
    const current = currentRelease(this.settings);
    const status = await this.availableStatus();
    if (status || !await this.stopped() || (current !== intent.from && current !== intent.to)
      || (intent.dbPath && intent.dbPath !== this.settings.db)) this.manual(intent, status);
    try { verifyBackup(this.backupPath(intent), intent.backupSha256); }
    catch (error) {
      this.print(safeError(error));
      this.manual(intent);
    }
    this.mark(intent, 'maintenance_rolling_back', { rollbackStep: 'current_reverted', admitBootId: null });
    if (current !== intent.from) switchRelease(this.settings, intent.from);
    this.mark(intent, 'maintenance_rolling_back', { rollbackStep: 'db_restored' });
    try {
      if (!/^[a-f0-9]{64}$/.test(intent.backupSha256 ?? '')) fail('maintenance_backup_checksum_unavailable');
      restoreBeforeAdmit(this.settings.db, this.backupPath(intent), intent.deployId, { expectedChecksum: intent.backupSha256 });
    } catch (error) {
      this.print(safeError(error));
      this.manual(intent);
    }
    return this.resumeRestoredRelease(intent);
  }

  async resumeRestoredRelease(intent) {
    if (intent.from === null) return this.finish(intent, 'first_cutover_rolled_back');
    this.mark(intent, 'maintenance_rolling_back', { rollbackStep: 'starting_previous' });
    await this.start();
    return this.verifyRollback(intent);
  }

  verifiedRestoredDatabase(intent) {
    try {
      verifyBackup(this.backupPath(intent), intent.backupSha256);
      return databaseMatchesBackup(this.settings.db, intent.backupSha256);
    } catch { return false; }
  }

  verifyRestoredMigrationState(intent) {
    try {
      verifyBackup(this.backupPath(intent), intent.backupSha256);
      return sameMigrationState(this.settings.db, this.backupPath(intent));
    } catch { return false; }
  }

  async recover(intent) {
    this.recovering = true;
    try { return await this.recoverIntent(intent); }
    finally { this.recovering = false; }
  }

  async recoverIntent(intent) {
    if (intent.phase === 'admitted') return this.finish(intent, intent.result ?? 'deployed');
    const current = currentRelease(this.settings);
    const status = await this.availableStatus();
    if (current !== intent.from && current !== intent.to) this.manual(intent, status);
    if (this.candidateAccepting(intent, status)) return this.acceptingCandidate(intent);
    const unit = await this.unitDetails(SERVICE);
    if (intent.mode === 'maintenance' && ((intent.dbPath && intent.dbPath !== this.settings.db)
      || (status && !this.dbAgrees(status)))) this.manual(intent, status, unit);
    switch (intent.phase) {
      case 'draining':
        if (current === intent.from && this.isOld(intent, status)) return this.cancel(intent, status);
        break;
      case 'switching':
      case 'committing':
        if (this.isOld(intent, status)) {
          if (status.state !== 'committed') return this.cancel(intent, status);
          if (current !== intent.to || status.deployId !== intent.deployId) break;
          if (!Number.isFinite(intent.closedAt)) this.mark(intent, intent.phase, {
            closedAt: intent.commitStartedAt ?? this.now(), aborted: status.aborted, gapEstimated: true,
          });
          return this.restart(intent);
        }
        break;
      case 'restarting':
        if (current !== intent.to) break;
        if (this.isOld(intent, status) && status.state === 'committed' && status.deployId === intent.deployId) {
          if (!Number.isFinite(intent.closedAt)) this.mark(intent, intent.phase, {
            closedAt: intent.commitStartedAt ?? this.now(), aborted: status.aborted, gapEstimated: true,
          });
          return this.restart(intent);
        }
        if (status?.gitShaFull === intent.to && status.state === 'held' && status.bootId !== intent.oldBootId) {
          return this.verify(intent);
        }
        if (!status && unavailableUnit(unit)) {
          const gate = await this.rollbackGate(intent);
          if (gate.accepting) return this.acceptingCandidate(intent);
          return this.rollbackRegular(intent);
        }
        break;
      case 'rolling_back':
        if (current === intent.from && status?.gitShaFull === intent.from && status.bootId !== intent.oldBootId
          && ['held', 'accepting'].includes(status.state)) return this.verifyRollback(intent);
        if (status && this.isOld(intent, status) && status.state === 'committed' && status.deployId === intent.deployId) {
          return this.rollbackRegular(intent);
        }
        if (!status && unavailableUnit(unit) && !intent.admitBootId) {
          const gate = await this.rollbackGate(intent);
          if (gate.accepting) return this.acceptingCandidate(intent);
          return this.rollbackRegular(intent);
        }
        if (status?.gitShaFull === intent.to && status.bootId !== intent.oldBootId && status.state === 'held') {
          const gate = await this.rollbackGate(intent);
          if (gate.accepting) return this.acceptingCandidate(intent);
          return this.rollbackRegular(intent);
        }
        break;
      case 'maintenance_stopping': {
        if (current !== intent.from) break;
        const socket = await this.unitDetails(SOCKET);
        const service = await this.unitDetails(SERVICE);
        if (socket.job || service.job || [socket, service].some(value => value.active === 'deactivating')) break;
        if (socket.active === 'active' && ['listening', 'running'].includes(socket.sub)
          && service.active === 'active' && service.sub === 'running' && this.isOld(intent, status)) {
          return this.cancel(intent, await this.availableStatus());
        }
        if ([socket, service].every(value => value.active === 'inactive') && !await this.availableStatus()) {
          // No migration was started if the backup phase is absent.
          if (fs.existsSync(this.backupPath(intent))) {
            const backupSha256 = databaseChecksum(this.backupPath(intent));
            this.mark(intent, intent.phase, { backupSha256 });
            if (this.verifiedRestoredDatabase(intent)) return this.resumeRestoredRelease(intent);
            break;
          }
          fs.rmSync(`${this.backupPath(intent)}.tmp`, { force: true });
          return this.migrate(intent);
        }
        break;
      }
      case 'maintenance_migrating':
        if (current === intent.from && !status && await this.stopped() && this.verifiedRestoredDatabase(intent)) {
          return this.resumeRestoredRelease(intent);
        }
        break;
      case 'maintenance_starting':
        if (current === intent.from && !status && !intent.admitBootId && await this.stopped()) {
          this.mark(intent, 'maintenance_starting', this.startFields());
          switchRelease(this.settings, intent.to);
          await this.start();
          return this.verify(intent);
        }
        if (current === intent.to) return this.verify(intent);
        break;
      case 'maintenance_rolling_back':
        if (current === intent.from && intent.rollbackStep === 'starting_previous' && status?.gitShaFull === intent.from
          && status.bootId !== intent.oldBootId && ['held', 'accepting'].includes(status.state)) {
          if (!this.verifyRestoredMigrationState(intent)) this.manual(intent, status, unit);
          return this.verifyRollback(intent);
        }
        if (current === intent.to) return this.revertMaintenanceCode(intent);
        if (!status && !intent.admitBootId && await this.stopped() && this.verifiedRestoredDatabase(intent)) {
          return this.resumeRestoredRelease(intent);
        }
        break;
    }
    this.manual(intent, status, unit);
  }

  async describe(intent) {
    const status = await this.availableStatus();
    const result = {
      socket: await this.unitState(SOCKET), service: await this.unitState(SERVICE), current: currentRelease(this.settings),
      control: status, intent,
    };
    this.print(JSON.stringify(result));
    return result;
  }

  async gc(intent) {
    const current = currentRelease(this.settings);
    const status = await this.availableStatus();
    if (!status && !['inactive', 'failed'].includes(await this.unitState(SERVICE))) fail('gc_boot_unknown');
    const entries = installedReleases(this.settings);
    const prior = this.history().findLast(entry => entry.to === current && entry.result === 'deployed')?.from;
    const keep = new Set([current, status?.gitShaFull, intent?.from, intent?.to, prior, ...entries.slice(0, 2).map(entry => entry.sha)]);
    const removed = [];
    for (const { sha } of entries) {
      if (keep.has(sha)) continue;
      await this.git('worktree', 'remove', '--force', this.release(sha));
      removed.push(sha);
    }
    this.print(JSON.stringify({ removed }));
    return { removed };
  }
}

function parseCommand(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: { 'dry-run': { type: 'boolean' }, 'no-install': { type: 'boolean' },
        'codex-wait': { type: 'string' }, foreground: { type: 'boolean' },
        'confirm-before-admit': { type: 'boolean' } },
    });
  } catch { fail('invalid_deploy_arguments'); }
  const { values, positionals: [command, sha, ...extra] } = parsed;
  const mutating = ['deploy', 'maintenance'].includes(command);
  const manualRestore = command === 'restore-db';
  if (extra.length || (mutating || manualRestore ? !sha : sha || !['status', 'recover', 'gc'].includes(command))
    || (command !== 'deploy' && (values['dry-run'] || values['no-install'] || values['codex-wait'] !== undefined))
    || (manualRestore ? !values['confirm-before-admit'] || !idPattern.test(sha) : values['confirm-before-admit'])
    || (!mutating && values.foreground)) fail('invalid_deploy_arguments');
  if (mutating && !/^[a-fA-F0-9]{7,40}$/.test(sha)) fail('invalid_candidate_sha');
  if (values['codex-wait'] !== undefined && (!/^\d+$/.test(values['codex-wait'])
    || !Number.isSafeInteger(Number(values['codex-wait']) * 1000))) fail('invalid_codex_wait');
  return { command, sha, values, mutating };
}

export async function deployCli(argv, deps = {}) {
  const { command, sha, values, mutating } = parseCommand(argv);
  const settings = deps.settings ?? readSettings();
  const run = deps.run ?? runCommand;
  const print = deps.print ?? console.log;
  const deployId = deps.deployId ?? process.env.PALANTIR_DEPLOY_ID ?? randomUUID();
  if (!idPattern.test(deployId)) fail('invalid_deploy_id');
  const commandEnv = {
    HOME: settings.home, PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
    ...Object.fromEntries(['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'USER', 'LOGNAME']
      .filter(key => process.env[key]).map(key => [key, process.env[key]])),
  };
  if (mutating && !values.foreground) {
    try {
      await run('systemd-run', ['--user', `--unit=palantir-deploy-${deployId}`, '--collect', '--property=Type=exec',
        `--setenv=PALANTIR_DEPLOY_ID=${deployId}`, `--setenv=PALANTIR_DEPLOY_ENV_FILE=${settings.envFile}`,
        '--', settings.node, script, ...argv, '--foreground'], { env: commandEnv });
    } catch { fail('deploy_unit_start_failed'); }
    return { result: 'scheduled', deployId };
  }

  const dryRun = Boolean(values['dry-run']);
  const ctx = new Deployment({
    settings, run, commandEnv, print, now: deps.now ?? Date.now, sleep: deps.sleep ?? sleep,
    drainMs: deps.drainMs ?? 210_000, verifyMs: deps.verifyMs ?? 60_000,
    pollMs: deps.pollMs ?? 250, codexWait: Number(values['codex-wait'] ?? 600) * 1000,
    overflows: deps.overflows ?? listenOverflows, probe: deps.probe ?? healthProbe,
    control: createControlClient(settings.controlSocket),
    git: (...argv) => run('git', argv, { cwd: settings.repo, env: commandEnv }),
  });
  if (command === 'status') return ctx.describe(readIntent(settings));

  let unlock;
  if (!dryRun || fs.existsSync(settings.lock)) {
    if (!dryRun) fs.mkdirSync(settings.deployDir, { recursive: true, mode: 0o700 });
    unlock = acquireLock(settings.lock, 'deploy_locked');
    // SQLite owns the only descriptor for this inode while locked.
    if (!dryRun) syncDirectory(settings.deployDir);
  }
  try {
    const pending = readIntent(settings);
    if (pending && dryRun) {
      const result = { result: 'recovery_required', phase: pending.phase, deployId: pending.deployId };
      print(JSON.stringify(result));
      return result;
    }
    if (command === 'gc') return await ctx.gc(pending);
    if (mutating || command === 'restore-db' || (command === 'recover' && pending && pending.phase !== 'admitted')) {
      await ctx.verifyUnitEnvironment();
    }
    if (command === 'recover') return pending ? await ctx.recover(pending) : { result: 'nothing_to_recover' };
    if (command === 'restore-db') {
      if (pending?.mode !== 'maintenance' || pending.deployId !== sha
        || !['maintenance_stopping', 'maintenance_migrating', 'maintenance_starting', 'maintenance_rolling_back'].includes(pending.phase)
        || !/^[a-f0-9]{64}$/.test(pending.backupSha256 ?? '')) fail('maintenance_restore_intent_unverified');
      return await ctx.restoreMaintenance(pending);
    }
    if (pending) await ctx.recover(pending);

    const from = currentRelease(settings);
    const to = await resolveCandidate(ctx.git, sha);
    const old = command === 'deploy' ? await ctx.preflight(from) : from ? await ctx.status() : null;
    if (command === 'maintenance' && from && (old.state !== 'accepting' || old.gitShaFull !== from)) fail('active_release_mismatch');
    if (old && !ctx.dbAgrees(old)) fail('db_path_unverified');

    const check = command === 'deploy' ? async release => {
      planReleaseMigrations(release, ctx.settings.db);
      await ctx.checkSh1(release);
    } : undefined;
    return await withRelease(ctx, to, { dryRun, noInstall: values['no-install'], protectedSha: from, check }, async () => {
      if (dryRun || from === to) {
        const result = { result: dryRun ? 'dry_run' : 'already_current', from, to };
        print(JSON.stringify(result));
        return result;
      }
      const latest = old ? await ctx.status() : null;
      if (old && (latest.state !== 'accepting' || latest.bootId !== old.bootId || latest.gitShaFull !== from)) {
        fail('active_release_changed');
      }
      if (latest && !ctx.dbAgrees(latest)) fail('db_path_unverified');
      if (command === 'deploy' && (!latest.ready || !profileSupported(latest.services))) fail('profile_unsupported');
      const intent = { mode: command, deployId, from, to, oldBootId: old?.bootId ?? null, dbPath: ctx.settings.db,
        overflowBefore: ctx.overflows() };
      return command === 'maintenance' ? ctx.maintenance(intent, latest) : ctx.regular(intent, latest, ctx.codexWait);
    });
  } finally { unlock?.(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  deployCli(process.argv.slice(2)).then(result => {
    if (['cancelled', 'drain_deadline', 'drain_cancelled', 'drain_rejected', 'not_idle', 'commit_rejected',
      'rolled_back', 'first_cutover_rolled_back', 'accepting_unverified', 'recovery_required'].includes(result.result)) process.exitCode = 1;
    if (['scheduled', 'nothing_to_recover'].includes(result.result)) console.log(JSON.stringify(result));
  }, error => {
    console.error(safeError(error));
    process.exitCode = 1;
  });
}
