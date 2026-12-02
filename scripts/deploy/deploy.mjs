#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  atomicWrite, DeployError, deployPaths, fail, readSettings, removeDurably, runCommand, safeError,
  SERVICE, SHA, SOCKET, syncDirectory,
} from './common.mjs';
import {
  acquireLock, backupAndMigrate, canonicalDb, planReleaseMigrations, restoreBeforeAdmit, verifyBackup,
} from './database.mjs';
import { createControlClient, healthProbe, listenOverflows, shGeneration, WORK_KINDS } from './probes.mjs';
import { candidateGeneration, installedReleases, resolveCandidate, withRelease } from './releases.mjs';

const script = fileURLToPath(import.meta.url);
const phases = new Set(['draining', 'switching', 'committing', 'restarting', 'rolling_back', 'admitting', 'admitted',
  'maintenance_stopping', 'maintenance_migrating', 'maintenance_starting', 'maintenance_rolling_back']);
const states = new Set(['held', 'accepting', 'draining', 'committed']);
const SYSTEMCTL_TIMEOUT_MS = 70_000;
const STOP_RESERVE_MS = SYSTEMCTL_TIMEOUT_MS + 2000;
const idPattern = /^[a-zA-Z0-9-]{1,80}$/;
const idle = status => WORK_KINDS.every(kind => status.inflight?.[kind] === 0);
const restartLoop = unit => unit.active === 'activating' && unit.sub === 'auto-restart';
const unavailableUnit = unit => (['inactive', 'failed'].includes(unit.active) && unit.job === 0)
  || restartLoop(unit);
const cancelPhases = new Set(['draining', 'switching', 'committing']);
const rollbackPhases = new Set(['restarting', 'rolling_back']);
const manualRunbook = 'docs/runbook-ocr2-ops.md#중단된-배포-수동-복구';

const validAdmitTarget = item => SHA.test(item?.sha ?? '') && typeof item.bootId === 'string' && item.bootId.length > 0;
const previousAdmits = intent => intent.previousAdmitSentFor ?? [];

function admitWasSent(intent) {
  // Older intents have no SHA for the attempted admission, so the target is unknown.
  if (Object.hasOwn(intent, 'admitBootId')) return true;
  return Boolean(intent.admitSentFor) || previousAdmits(intent).length > 0;
}

function refusePendingAdmission(file, print) {
  let phase = 'unknown';
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isFile()) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))?.phase;
      if (typeof saved === 'string' && /^[a-z][a-z0-9_-]{0,79}$/.test(saved)) phase = saved;
    }
  } catch { /* An unreadable intent must also block admission. */ }
  print(JSON.stringify({ phase, runbook: manualRunbook, next: 'Finish or abandon the pending deployment first.' }));
  fail('admit_pending_intent');
}

function readIntent(settings) {
  let intent;
  try { intent = JSON.parse(fs.readFileSync(settings.intent, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('invalid_deploy_intent');
  }
  if (!idPattern.test(intent?.deployId ?? '') || !phases.has(intent.phase) || !SHA.test(intent.to ?? '')
    || (intent.from === null ? intent.mode !== 'maintenance' : !SHA.test(intent.from ?? ''))
    || (Object.hasOwn(intent, 'admitSentFor') && !validAdmitTarget(intent.admitSentFor))
    || (Object.hasOwn(intent, 'previousAdmitSentFor') && (!Array.isArray(intent.previousAdmitSentFor)
      || !intent.previousAdmitSentFor.every(validAdmitTarget)))) fail('invalid_deploy_intent');
  return intent;
}

function currentLink(settings) {
  try { return fs.readlinkSync(settings.current); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('invalid_current_symlink');
  }
}

function releaseFromLink(settings, link) {
  if (link === null) return null;
  const target = path.resolve(settings.root, link);
  if (path.dirname(target) !== settings.releases || !SHA.test(path.basename(target))) fail('invalid_current_symlink');
  return path.basename(target);
}

function currentRelease(settings) {
  return releaseFromLink(settings, currentLink(settings));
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
      ...(intent.admitSentFor ? { admitSentFor: intent.admitSentFor } : {}),
      ...(previousAdmits(intent).length ? { previousAdmitSentFor: previousAdmits(intent) } : {}),
      ...(intent.dbRollbackDecision ? { dbRollbackDecision: intent.dbRollbackDecision } : {}),
      ...(intent.mode === 'maintenance' && fs.existsSync(this.backupPath(intent)) ? { backup: this.backupPath(intent) } : {}),
    };
    const entries = this.history();
    if (!entries.some(entry => entry.deployId === intent.deployId
      && (result !== 'accepting_unverified' || entry.result === result))) {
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
    if (this.candidateAccepting(intent, status) && !intent.acceptingObserved) {
      this.mark(intent, intent.phase, { acceptingObserved: true });
    }
    this.print(JSON.stringify({ phase: intent.phase, current: currentRelease(this.settings), unitState,
      state: status?.state, bootId: status?.bootId, gitShaFull: status?.gitShaFull }));
    this.printManualSteps(intent);
    fail('manual_recovery_required');
  }

  printManualSteps(intent) {
    const deployUnit = idPattern.test(intent.deployId ?? '') ? `-u palantir-deploy-${intent.deployId} ` : '';
    this.print(`journalctl --user ${deployUnit}-u ${SERVICE} -u ${SOCKET} --no-pager`);
    this.print(`systemctl --user show --all -p ActiveState,SubState,Job ${SOCKET} ${SERVICE}`);
    this.print('deploy_root="$HOME/.local/share/palantir/deploy"');
    this.print('cat "$deploy_root/intent.json"');
    this.print('if [ -f "$deploy_root/history.jsonl" ]; then tail -n 20 "$deploy_root/history.jsonl"; fi');
    this.print(`Compare intent.json and history.jsonl with the journal before choosing a release. Follow ${manualRunbook}.`);
    if (intent.mode === 'maintenance') {
      this.print(`For DB restore, verify that no admit was sent to a boot started after the backup. Then run the locked restore block in ${manualRunbook}.`);
    }
  }

  isOld(intent, status) {
    return Boolean(status) && status.bootId === intent.oldBootId && status.gitShaFull === intent.from;
  }

  async cancel(intent, status, result = 'cancelled', { recovery = false } = {}) {
    if (!this.isOld(intent, status) || !['accepting', 'draining'].includes(status.state)
      || (status.state === 'draining' && status.deployId !== intent.deployId)) this.manual(intent, status);
    if (currentRelease(this.settings) !== intent.from) switchRelease(this.settings, intent.from);
    if (status.state === 'draining') {
      try { await this.control('cancel', { deployId: intent.deployId }); }
      catch {
        const latest = await this.availableStatus();
        if (recovery && this.candidateAccepting(intent, latest)) return this.finishAcceptingRecovery(intent);
        if (recovery && (!this.isOld(intent, latest) || latest.state !== 'accepting')) return this.reportManualRecovery(intent);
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

  async admit(intent, status, result, { recovery = false } = {}) {
    const target = { sha: status.gitShaFull, bootId: status.bootId };
    const prior = intent.admitSentFor;
    const fields = { admitSentFor: target };
    if (prior && (prior.sha !== target.sha || prior.bootId !== target.bootId)) {
      fields.previousAdmitSentFor = [...previousAdmits(intent), prior];
    }
    this.mark(intent, intent.phase, fields);
    try { await this.control('admit', { deployId: intent.deployId, bootId: status.bootId }); }
    catch { /* A lost reply still requires confirmation of this exact boot. */ }
    return this.confirmAdmission(intent, result, { recovery });
  }

  async confirmAdmission(intent, result, { recovery = false } = {}) {
    let latest;
    try { latest = await this.status(); }
    catch {
      if (recovery) return this.reportManualRecovery(intent);
      this.manual(intent);
    }
    const target = intent.admitSentFor;
    if (latest.bootId !== target.bootId || latest.gitShaFull !== target.sha || latest.state !== 'accepting'
      || !latest.ready || !this.dbAgrees(latest) || !await this.confirmedHealth(latest, 'accepting', 1500)) {
      if (recovery) {
        if (this.candidateAccepting(intent, latest)) return this.finishAcceptingRecovery(intent);
        return this.reportManualRecovery(intent);
      }
      this.manual(intent, latest);
    }
    this.mark(intent, 'admitted', { result, openedAt: this.now() });
    return this.finish(intent, result);
  }

  async operatorAdmit(deployId) {
    const sha = currentRelease(this.settings);
    const status = await this.status();
    if (!sha || status.gitShaFull !== sha) fail('admit_current_mismatch');
    if (status.state !== 'held' || !status.ready) fail('admit_not_held_ready');
    if (!this.dbAgrees(status)) fail('db_path_unverified');
    if (!await this.confirmedHealth(status, 'held', 1500)) fail('admit_health_unverified');
    const latest = await this.status();
    if (currentRelease(this.settings) !== sha || latest.bootId !== status.bootId || latest.gitShaFull !== sha
      || latest.state !== 'held' || !latest.ready || !this.dbAgrees(latest)) fail('admit_boot_changed');

    const intent = {
      phase: 'admitting', mode: 'admit', deployId, from: sha, to: sha, oldBootId: null,
      dbPath: this.settings.db, overflowBefore: this.overflows(),
    };
    return this.admit(intent, latest, 'admitted');
  }

  alreadyAccepting(intent, result) {
    this.mark(intent, 'admitted', { result, openedAt: this.now(), gapEstimated: true });
    return this.finish(intent, result);
  }

  candidateAccepting(intent, status) {
    return status?.gitShaFull === intent.to && status.state === 'accepting';
  }

  heldCandidate(intent, status) {
    return status?.gitShaFull === intent.to && status.bootId !== intent.oldBootId && status.state === 'held';
  }

  async rollbackGate(intent, { beforeRestart = false, recovery = false } = {}) {
    // Only stopped/failed units or the observed held boot are safe. An active
    // unit without a valid control response is an unknown state.
    const unit = await this.unitDetails(SERVICE);
    const status = await this.availableStatus();
    if (this.candidateAccepting(intent, status)) {
      if (recovery) return { status, accepting: true };
      if (beforeRestart) {
        this.mark(intent, intent.phase, { acceptingObserved: true });
        if (currentRelease(this.settings) === intent.from) switchRelease(this.settings, intent.to);
        this.manual(intent, status, unit);
      }
      if (currentRelease(this.settings) !== intent.to) this.manual(intent, status, unit);
      return { status, accepting: true };
    }
    if (recovery) {
      if (!status && unavailableUnit(unit)) return { status };
      // The candidate changed state while the rollback was in progress.
      if (currentRelease(this.settings) === intent.from) switchRelease(this.settings, intent.to);
      return this.reportManualRecovery(intent);
    }
    if (beforeRestart && this.isOld(intent, status) && status.state === 'committed'
      && status.deployId === intent.deployId) return { status };
    if (this.heldCandidate(intent, status)) return { status };
    if (!status && unavailableUnit(unit) && !admitWasSent(intent) && !intent.acceptingObserved) return { status };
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
    this.mark(intent, 'restarting');
    try { await this.systemctl('restart', SERVICE); }
    catch { /* The observed unit and boot state determine whether rollback is allowed. */ }
    return this.verify(intent);
  }

  async rollbackRegular(intent, { recovery = false } = {}) {
    if (intent.phase !== 'rolling_back') this.mark(intent, 'rolling_back');
    switchRelease(this.settings, intent.from);
    await this.systemctl('reset-failed', SERVICE);
    const gate = await this.rollbackGate(intent, { beforeRestart: true, recovery });
    if (gate.accepting) return this.finishAcceptingRecovery(intent);
    try { await this.systemctl('restart', SERVICE); } catch { /* Inspect the resulting state. */ }
    return this.verifyRollback(intent, { recovery });
  }

  async verifyRollback(intent, { recovery = false } = {}) {
    if (intent.mode === 'maintenance' && !['restored', 'migration_not_started'].includes(intent.dbRollbackDecision)) {
      this.manual(intent);
    }
    const old = await this.waitCandidate(intent, intent.from);
    if (old.held) return this.admit(intent, old.status, 'rolled_back', { recovery });
    if (recovery) return this.reportManualRecovery(intent);
    this.manual(intent, old.status);
  }

  acceptingCandidate(intent) {
    return intent.admitSentFor?.sha === intent.to
      ? this.confirmAdmission(intent, 'deployed') : this.alreadyAccepting(intent, 'accepting_unverified');
  }

  finishAcceptingRecovery(intent) {
    const result = 'accepting_unverified';
    this.mark(intent, 'admitted', { result, openedAt: this.now(), gapEstimated: true });
    if (currentRelease(this.settings) !== intent.to) switchRelease(this.settings, intent.to);
    return this.finish(intent, result);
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

  async migrate(intent, { verifyDrain = false } = {}) {
    if (verifyDrain) {
      const latest = await this.availableStatus();
      if (!this.isOld(intent, latest) || latest.state !== 'draining' || latest.deployId !== intent.deployId
        || !idle(latest) || !this.dbAgrees(latest) || this.now() + SYSTEMCTL_TIMEOUT_MS >= intent.drainDeadlineMs) {
        return this.cancel(intent, latest, 'drain_cancelled');
      }
    }
    try { await this.stop(); }
    catch (error) {
      this.print(safeError(error));
      this.manual(intent);
    }
    try {
      await backupAndMigrate({ file: this.settings.db, backupPath: this.backupPath(intent),
        release: this.release(intent.to),
        onBackup: backupSha256 => this.mark(intent, 'maintenance_migrating', { closedAt: this.now(), backupSha256 }) });
    } catch (error) {
      if (intent.phase === 'maintenance_migrating') return this.restoreMaintenance(intent);
      this.print(safeError(error));
      if (intent.phase === 'maintenance_stopping') {
        // backupAndMigrate calls onBackup before opening the candidate migrator.
        return this.resumeMaintenanceRollback(intent, 'migration_not_started');
      }
      this.manual(intent);
    }
    this.mark(intent, 'maintenance_starting');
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
    return this.migrate(intent, { verifyDrain: Boolean(old) });
  }

  async revertMaintenanceCode(intent) {
    const current = currentRelease(this.settings);
    if (current !== intent.to) this.manual(intent, await this.availableStatus());
    this.mark(intent, 'maintenance_rolling_back', { rollbackStep: 'stopping_candidate' });
    const unit = await this.unitDetails(SERVICE);
    const status = await this.availableStatus();
    if (this.candidateAccepting(intent, status)) return this.acceptingCandidate(intent);
    if (admitWasSent(intent) || intent.acceptingObserved
      || (status ? !this.heldCandidate(intent, status) : !unavailableUnit(unit))) this.manual(intent, status, unit);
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
    const current = currentRelease(this.settings);
    const status = await this.availableStatus();
    if (admitWasSent(intent) || intent.acceptingObserved || status || !await this.stopped()
      || (current !== intent.from && current !== intent.to)
      || (intent.dbPath && intent.dbPath !== this.settings.db)) this.manual(intent, status);
    try { verifyBackup(this.backupPath(intent), intent.backupSha256); }
    catch (error) {
      this.print(safeError(error));
      this.manual(intent);
    }
    this.mark(intent, 'maintenance_rolling_back', { rollbackStep: 'current_reverted' });
    if (current !== intent.from) switchRelease(this.settings, intent.from);
    this.mark(intent, 'maintenance_rolling_back', { rollbackStep: 'restoring_database' });
    try {
      if (!/^[a-f0-9]{64}$/.test(intent.backupSha256 ?? '')) fail('maintenance_backup_checksum_unavailable');
      restoreBeforeAdmit(this.settings.db, this.backupPath(intent), intent.deployId, { expectedChecksum: intent.backupSha256 });
    } catch (error) {
      this.print(safeError(error));
      this.manual(intent);
    }
    return this.resumeMaintenanceRollback(intent, 'restored');
  }

  async resumeMaintenanceRollback(intent, dbRollbackDecision) {
    const status = await this.availableStatus();
    if (status || !await this.stopped() || currentRelease(this.settings) !== intent.from
      || !this.dbAgrees({ dbPath: intent.dbPath })) this.manual(intent, status);
    this.mark(intent, 'maintenance_rolling_back', { dbRollbackDecision,
      rollbackStep: dbRollbackDecision === 'restored' ? 'db_restored' : 'migration_not_started' });
    if (intent.from === null) return this.finish(intent, 'first_cutover_rolled_back');
    this.mark(intent, 'maintenance_rolling_back', { rollbackStep: 'starting_previous' });
    await this.start();
    return this.verifyRollback(intent);
  }

  async reportManualRecovery(intent) {
    const observeUnit = async name => {
      try {
        const unit = await this.unitDetails(name);
        return { ActiveState: unit.active, SubState: unit.sub, Job: unit.job };
      } catch (error) { return { error: safeError(error) }; }
    };
    const [socket, service, control] = await Promise.all([
      observeUnit(SOCKET),
      observeUnit(SERVICE),
      this.availableStatus().catch(error => ({ error: safeError(error) })),
    ]);
    let readlinkCurrent;
    try { readlinkCurrent = currentLink(this.settings); }
    catch (error) { readlinkCurrent = { error: safeError(error) }; }
    // A health request to the activation socket can start an inactive app.
    let publicHealth = { unavailable: 'no_responsive_active_app' };
    if (service.ActiveState === 'active' && control?.state && control.state !== 'committed') {
      try { publicHealth = await this.probe(this.settings, 1500); }
      catch { publicHealth = { unavailable: 'health_probe_failed' }; }
    }
    this.print(JSON.stringify({ intent, readlinkCurrent, units: { [SOCKET]: socket, [SERVICE]: service }, control, publicHealth }));
    this.printManualSteps(intent);
    fail('manual_recovery_required');
  }

  async recoverStored(options) {
    let intent;
    try { intent = readIntent(this.settings); }
    catch (error) { return this.reportManualRecovery({ error: safeError(error) }); }
    return intent ? this.recover(intent, options) : { result: 'nothing_to_recover' };
  }

  async recover(intent, { locked = true } = {}) {
    let current, status;
    try {
      current = currentRelease(this.settings);
      status = await this.availableStatus();
    } catch { return this.reportManualRecovery(intent); }

    let action;
    if (this.candidateAccepting(intent, status)) {
      action = 'keep';
    } else if (intent.mode === undefined || intent.mode === 'deploy') {
      if (cancelPhases.has(intent.phase) && (current === intent.from || current === intent.to)
        && this.isOld(intent, status) && (status.state === 'accepting'
          || (status.state === 'draining' && status.deployId === intent.deployId))) {
        if (current !== intent.from && !fs.statSync(this.release(intent.from), { throwIfNoEntry: false })?.isDirectory()) {
          return this.reportManualRecovery(intent);
        }
        action = 'cancel';
      } else if (rollbackPhases.has(intent.phase) && current === intent.to && !status
        && !admitWasSent(intent) && !intent.acceptingObserved) {
        try {
          if (this.history().some(entry => entry.deployId === intent.deployId
            && (admitWasSent(entry) || ['deployed', 'accepting_unverified'].includes(entry.result)))) {
            return this.reportManualRecovery(intent);
          }
          if (!fs.statSync(this.release(intent.from), { throwIfNoEntry: false })?.isDirectory()) {
            return this.reportManualRecovery(intent);
          }
          await this.verifyUnitEnvironment();
          const service = await this.unitDetails(SERVICE);
          status = await this.availableStatus();
          if (this.candidateAccepting(intent, status)) {
            action = 'keep';
          } else if (!status && unavailableUnit(service)) {
            action = 'rollback';
          }
        } catch { return this.reportManualRecovery(intent); }
      }
    }
    if (!action) return this.reportManualRecovery(intent);

    if (!locked) {
      // Inspection-only paths must not create lock.sqlite. When a legacy
      // intent has no lock, reclassify unless we already witnessed acceptance.
      const unlock = acquireLock(this.settings.lock, 'deploy_locked');
      try {
        syncDirectory(this.settings.deployDir);
        const pending = readIntent(this.settings);
        if (action === 'keep' && pending?.deployId === intent.deployId && pending.to === intent.to) {
          return this.finishAcceptingRecovery(pending);
        }
        return pending ? await this.recover(pending) : { result: 'nothing_to_recover' };
      } finally { unlock(); }
    }
    try {
      if (action === 'keep') return this.finishAcceptingRecovery(intent);
      if (action === 'cancel') return await this.cancel(intent, status, 'cancelled', { recovery: true });
      return await this.rollbackRegular(intent, { recovery: true });
    } catch (error) {
      if (error instanceof DeployError && error.message === 'manual_recovery_required') throw error;
      return this.reportManualRecovery(intent);
    }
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
        'codex-wait': { type: 'string' }, foreground: { type: 'boolean' } },
    });
  } catch { fail('invalid_deploy_arguments'); }
  const { values, positionals: [command, sha, ...extra] } = parsed;
  const mutating = ['deploy', 'maintenance'].includes(command);
  if (extra.length || (mutating ? !sha : sha || !['status', 'recover', 'gc', 'admit'].includes(command))
    || (command !== 'deploy' && (values['dry-run'] || values['no-install'] || values['codex-wait'] !== undefined))
    || (!mutating && values.foreground)) fail('invalid_deploy_arguments');
  if (mutating && !/^[a-fA-F0-9]{7,40}$/.test(sha)) fail('invalid_candidate_sha');
  if (values['codex-wait'] !== undefined && (!/^\d+$/.test(values['codex-wait'])
    || !Number.isSafeInteger(Number(values['codex-wait']) * 1000))) fail('invalid_codex_wait');
  return { command, sha, values, mutating };
}

export async function deployCli(argv, deps = {}) {
  const { command, sha, values, mutating } = parseCommand(argv);
  const print = deps.print ?? console.log;
  if (command === 'admit') refusePendingAdmission((deps.settings ?? deployPaths()).intent, print);
  const settings = deps.settings ?? readSettings();
  const run = deps.run ?? runCommand;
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
  if (command === 'recover' && !fs.existsSync(settings.lock)) {
    return ctx.recoverStored({ locked: false });
  }

  let unlock;
  if (!dryRun || fs.existsSync(settings.lock)) {
    if (!dryRun) fs.mkdirSync(settings.deployDir, { recursive: true, mode: 0o700 });
    try { unlock = acquireLock(settings.lock, 'deploy_locked'); }
    catch (error) {
      if (command === 'admit') refusePendingAdmission(settings.intent, print);
      throw error;
    }
    // SQLite owns the only descriptor for this inode while locked.
    if (!dryRun) syncDirectory(settings.deployDir);
  }
  try {
    if (command === 'recover') return await ctx.recoverStored();
    if (command === 'admit') {
      refusePendingAdmission(settings.intent, print);
      await ctx.verifyUnitEnvironment();
      return await ctx.operatorAdmit(deployId);
    }
    const pending = readIntent(settings);
    if (pending && dryRun) {
      const result = { result: 'recovery_required', phase: pending.phase, deployId: pending.deployId };
      print(JSON.stringify(result));
      return result;
    }
    if (command === 'gc') return await ctx.gc(pending);
    if (mutating) await ctx.verifyUnitEnvironment();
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
    if (!['recover', 'admit'].includes(process.argv[2]) && ['cancelled', 'drain_deadline', 'drain_cancelled', 'drain_rejected', 'not_idle', 'commit_rejected',
      'rolled_back', 'first_cutover_rolled_back', 'accepting_unverified', 'recovery_required'].includes(result.result)) process.exitCode = 1;
    if (['scheduled', 'nothing_to_recover'].includes(result.result)) console.log(JSON.stringify(result));
  }, error => {
    console.error(safeError(error));
    process.exitCode = 1;
  });
}
