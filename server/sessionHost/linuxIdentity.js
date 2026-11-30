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
  function identity(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('invalid_pid');
    const stat = fs.readFileSync(proc + '/' + pid + '/stat', 'utf8');
    const fields = stat
      .slice(stat.lastIndexOf(') ') + 2)
      .trim()
      .split(' ');
    if (!stat.startsWith(pid + ' (') || !/^\d+$/.test(fields[1]) || !/^\d+$/.test(fields[19]))
      throw Error('invalid_stat');
    const boot = fs.readFileSync(proc + '/sys/kernel/random/boot_id', 'utf8').trim();
    if (!/^[a-f0-9-]{36}$/.test(boot)) throw Error('invalid_boot');
    return { pid, ppid: Number(fields[1]), startedAt: boot + '/' + fields[19], zombie: fields[0] === 'Z' };
  }
  function check(pid, startedAt) {
    try {
      return identity(pid).startedAt === startedAt ? 'match' : 'mismatch_confirmed';
    } catch (err) {
      return absent(err) ? 'mismatch_confirmed' : 'query_failed';
    }
  }
  function marked(id) {
    if (!validId(id)) throw Error('invalid_id');
    const entries = fs.readdirSync(proc).filter((name) => /^\d+$/.test(name));
    if (entries.length > 16384) throw Error('scan_limit');
    const matches = [];
    for (const name of entries) {
      const dir = proc + '/' + name;
      try {
        if (fs.statSync(dir).uid !== uid) continue;
        const before = identity(Number(name));
        if (before.zombie) continue;
        const marker = 'PALANTIR_OWNED_INCARNATION=';
        const env = fs
          .readFileSync(dir + '/environ', 'utf8')
          .split('\0')
          .filter((s) => s.startsWith(marker));
        if (!env.includes(marker + id)) continue;
        if (env.length !== 1) throw Error('ambiguous_marker');
        const exe = fs.readlinkSync(dir + '/exe');
        if (check(before.pid, before.startedAt) !== 'match') throw Error('process_changed');
        matches.push({ ...before, exe });
      } catch (err) {
        if (!absent(err)) throw err;
      }
    }
    return matches;
  }
  function findMarked(id) {
    try {
      const matches = marked(id);
      if (!matches.length) return { status: 'ok', pids: [] };
      const top = matches.filter((p) => !matches.some((parent) => parent.pid === p.ppid));
      if (top.length !== 1 || !pinnedPath || top[0].exe !== fs.realpathSync(pinnedPath)) return failed();
      const { pid, startedAt } = top[0];
      roots.set(id, { pid, startedAt });
      return { status: 'ok', pids: [{ pid, startedAt }] };
    } catch {
      return failed();
    }
  }
  function listMarkedDescendants(id) {
    try {
      const root = roots.get(id);
      const pids = marked(id)
        .filter((p) => root?.pid !== p.pid || root.startedAt !== p.startedAt)
        .map(({ pid, startedAt }) => ({ pid, startedAt }));
      return { status: 'ok', pids };
    } catch {
      return failed();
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
        return { status: 'ok', startedAt: identity(pid).startedAt };
      } catch {
        return failed();
      }
    },
  };
}
module.exports = { createLinuxIdentityProbe };
