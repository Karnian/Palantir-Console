'use strict';
const fs = require('node:fs');
const path = require('node:path');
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
  const denied = (err) => ['EACCES', 'EPERM'].includes(err.code);
  // Linux TASK_COMM_LEN is 16 bytes including the trailing NUL.
  const pinnedComm = typeof pinnedPath === 'string'
    ? Buffer.from(path.basename(pinnedPath)).subarray(0, 15).toString('utf8') : '';
  function readStat(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('invalid_pid');
    const stat = fs.readFileSync(proc + '/' + pid + '/stat', 'utf8');
    const prefix = pid + ' (';
    const endComm = stat.lastIndexOf(') ');
    const fields = stat
      .slice(endComm + 2)
      .trim()
      .split(' ');
    if (!stat.startsWith(prefix) || endComm < prefix.length || !/^\d+$/.test(fields[1]) || !/^\d+$/.test(fields[19]))
      throw Error('invalid_stat');
    const comm = stat.slice(prefix.length, endComm);
    return { pid, comm, ppid: Number(fields[1]), startTicks: fields[19], zombie: fields[0] === 'Z' };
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
  function hasMarker(dir, id) {
    const marker = 'PALANTIR_OWNED_INCARNATION=';
    const env = fs
      .readFileSync(dir + '/environ', 'utf8')
      .split('\0')
      .filter((s) => s.startsWith(marker));
    if (!env.includes(marker + id)) return false;
    if (env.length !== 1) throw Error('ambiguous_marker');
    return true;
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
        let entry;
        try {
          entry = readStat(Number(name));
        } catch (err) {
          // With hidepid=1, directory ownership can still be read when stat is hidden.
          if (denied(err) && fs.statSync(proc + '/' + name).uid !== uid) continue;
          throw err;
        }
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
        try {
          if (!hasMarker(dir, id)) continue;
        } catch (err) {
          // A descendant or an orphan with the pinned executable's comm could be owned.
          if (!denied(err) || !pinnedComm || entry.comm === pinnedComm || isDescendant(entry, processes)) throw err;
          // Verify that the process record used to classify this PID is still current.
          const current = readStat(entry.pid);
          if (current.startTicks !== entry.startTicks || current.ppid !== entry.ppid || current.comm !== entry.comm) {
            throw Error('process_changed');
          }
          diagnostics.skippedUnreadable++;
          continue;
        }
        let exe;
        try {
          exe = fs.readlinkSync(dir + '/exe');
        } catch {
          // The marker matched, so even a missing executable leaves identity unresolved.
          throw Error('executable_unreadable');
        }
        const verified = readStat(entry.pid);
        if (verified.startTicks !== entry.startTicks || readBootId() !== boot) throw Error('process_changed');
        if (verified.zombie) continue;
        // A marked child may have been reparented since the first stat read.
        matches.push({ pid: verified.pid, ppid: verified.ppid, startedAt: boot + '/' + verified.startTicks, exe });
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
