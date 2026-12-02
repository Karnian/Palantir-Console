'use strict';
const fs = require('node:fs');
const { validId } = require('./spawnEnv');

// Linux exposes process identity, executable and environment as separate kernel records.
// Never use command-line text to identify an owned process.
function createLinuxIdentityProbe({
  pinnedPath,
  proc = '/proc',
  uid = process.getuid(),
  kill = process.kill.bind(process),
} = {}) {
  const roots = new Map();
  const failed = () => ({ status: 'query_failed' });
  const absent = (err) => ['ENOENT', 'ESRCH'].includes(err.code);
  function readStat(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('invalid_pid');
    const stat = fs.readFileSync(proc + '/' + pid + '/stat', 'utf8');
    const fields = stat
      .slice(stat.lastIndexOf(') ') + 2)
      .trim()
      .split(' ');
    if (!stat.startsWith(pid + ' (') || !/^\d+$/.test(fields[1]) || !/^\d+$/.test(fields[19]))
      throw Error('invalid_stat');
    return { pid, ppid: Number(fields[1]), startTicks: fields[19], zombie: fields[0] === 'Z' };
  }
  function readBootId() {
    const boot = fs.readFileSync(proc + '/sys/kernel/random/boot_id', 'utf8').trim();
    if (!/^[a-f0-9-]{36}$/.test(boot)) throw Error('invalid_boot');
    return boot;
  }
  function startTime(pid) {
    const { startTicks } = readStat(pid);
    return readBootId() + '/' + startTicks;
  }
  function check(pid, startedAt) {
    try {
      return startTime(pid) === startedAt ? 'match' : 'mismatch_confirmed';
    } catch (err) {
      return absent(err) ? 'mismatch_confirmed' : 'query_failed';
    }
  }
  function isDescendant({ pid, ppid }, processes) {
    const visited = new Set([pid]);
    for (let parent = ppid; parent; parent = processes.get(parent)?.ppid) {
      if (parent === process.pid) return true;
      if (visited.has(parent)) throw Error('invalid_process_tree');
      visited.add(parent);
    }
    return false;
  }
  function markedExecutable(dir, id) {
    const marker = 'PALANTIR_OWNED_INCARNATION=';
    const env = fs
      .readFileSync(dir + '/environ', 'utf8')
      .split('\0')
      .filter((s) => s.startsWith(marker));
    if (!env.includes(marker + id)) return null;
    if (env.length !== 1) throw Error('ambiguous_marker');
    return fs.readlinkSync(dir + '/exe');
  }
  function marked(id, diagnostics) {
    if (!validId(id)) throw Error('invalid_id');
    const entries = fs.readdirSync(proc).filter((name) => /^\d+$/.test(name));
    if (entries.length > 16384) throw Error('scan_limit');
    // stat exposes parent PIDs even when Linux denies environ or exe reads.
    // Include other users in the ancestry map in case a parent changed UID.
    const processes = new Map();
    for (const name of entries) {
      try {
        const entry = readStat(Number(name));
        processes.set(entry.pid, entry);
      } catch (err) {
        if (!absent(err)) throw err;
      }
    }
    const boot = readBootId();
    const matches = [];
    for (const entry of processes.values()) {
      if (entry.zombie) continue;
      const dir = proc + '/' + entry.pid;
      try {
        if (fs.statSync(dir).uid !== uid) continue;
        let exe;
        try {
          exe = markedExecutable(dir, id);
        } catch (err) {
          // Non-dumpable processes can deny these reads even for the same UID.
          // An unreadable descendant could be owned, so fail closed for it.
          if (!['EACCES', 'EPERM'].includes(err.code) || isDescendant(entry, processes)) throw err;
          // Do not apply a stale ancestry record to a reused or reparented PID.
          const current = readStat(entry.pid);
          if (current.startTicks !== entry.startTicks || current.ppid !== entry.ppid) throw Error('process_changed');
          diagnostics.skippedUnreadable++;
          continue;
        }
        if (exe === null) continue;
        const startedAt = boot + '/' + entry.startTicks;
        if (startTime(entry.pid) !== startedAt) throw Error('process_changed');
        matches.push({ pid: entry.pid, ppid: entry.ppid, startedAt, exe });
      } catch (err) {
        if (!absent(err)) throw err;
      }
    }
    return matches;
  }
  function findMarked(id) {
    const diagnostics = { skippedUnreadable: 0 };
    try {
      const matches = marked(id, diagnostics);
      if (!matches.length) return { status: 'ok', pids: [], diagnostics };
      const top = matches.filter((p) => !matches.some((parent) => parent.pid === p.ppid));
      if (top.length !== 1 || !pinnedPath || top[0].exe !== fs.realpathSync(pinnedPath)) {
        return { ...failed(), diagnostics };
      }
      const { pid, startedAt } = top[0];
      roots.set(id, { pid, startedAt });
      return { status: 'ok', pids: [{ pid, startedAt }], diagnostics };
    } catch {
      return { ...failed(), diagnostics };
    }
  }
  function listMarkedDescendants(id) {
    const diagnostics = { skippedUnreadable: 0 };
    try {
      const root = roots.get(id);
      const pids = marked(id, diagnostics)
        .filter((p) => root?.pid !== p.pid || root.startedAt !== p.startedAt)
        .map(({ pid, startedAt }) => ({ pid, startedAt }));
      return { status: 'ok', pids, diagnostics };
    } catch {
      return { ...failed(), diagnostics };
    }
  }
  function verifyThenSignal(pid, startedAt, signal) {
    const status = check(pid, startedAt);
    if (status !== 'match') return status;
    try {
      kill(pid, signal);
      return 'match';
    } catch {
      return 'query_failed';
    }
  }
  return {
    check,
    register(id, root) {
      if (validId(id)) roots.set(id, root);
    },
    exit(id) {
      roots.delete(id);
    },
    findMarked,
    listMarkedDescendants,
    verifyThenSignal,
    signal: verifyThenSignal,
    readStartTime(pid) {
      try {
        return { status: 'ok', startedAt: startTime(pid) };
      } catch {
        return failed();
      }
    },
  };
}
module.exports = { createLinuxIdentityProbe };
