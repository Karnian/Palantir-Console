'use strict';
const { createInflight } = require('./inflight');
const { randomUUID } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { assertSpawnAllowed } = require('../utils/spawnGuard');
const { createPlatformIdentityProbe } = require('../sessionHost/psIdentity');
const { redactSecrets } = require('./memorySanitize');
const { error } = require('./managerWorkHost');
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const LIMIT = 4 * 1024 * 1024;
const BOOT_ID = randomUUID();
const inFlight = "state = 'running' OR (state = 'uncertain' AND resolved_at IS NULL)";
const resolvedText = '결과 불명 — 사람이 종료 처리';

// Only start/resume thread IDs obtained from the CLI for this binding. User input travels over stdin.
function createManagerCodexHost({
  db, nodeService, clock = Date.now, launch = launchCodex, identityProbe = createPlatformIdentityProbe(), inflight = createInflight(),
}) {
  const children = new Set();
  const pendingKeys = new Map();
  const localChildren = new Set();
  const localExits = new Set();
  let closed = false;
  let shutdownPromise;
  const sessionById = db.prepare('SELECT * FROM manager_codex_sessions WHERE id=? AND binding=?');
  const byKey = db.prepare(
    'SELECT t.*, s.incarnation FROM manager_codex_turns t JOIN manager_codex_sessions s ON s.id=t.session_id WHERE t.request_key=? AND s.binding=?'
  );
  const finish = db.prepare(
    "UPDATE manager_codex_turns SET state=?,result=?,ended_at=? WHERE request_key=? AND state='running'"
  );
  const saveChild = db.prepare('UPDATE manager_codex_turns SET child_pid=?,child_started_at=? WHERE request_key=?');
  function receipt(row) {
    if (!row) return null;
    return {
      session: row.session_id,
      incarnation: row.incarnation,
      state: row.state === 'running' ? 'written' : row.state,
      outcome:
        {
          completed: 'completed',
          failed: 'errored',
          uncertain: row.resolved_at == null ? 'outcome_unknown' : 'outcome_resolved',
        }[row.state] || null,
      summary: row.result?.slice(0, 800) || null,
    };
  }
  // Recover interrupted turns even if the Manager thread that submitted them is archived.
  db.prepare(
    "UPDATE manager_codex_turns SET state='uncertain',ended_at=? WHERE state='running' AND owner_boot_id IS NOT ?"
  ).run(clock(), BOOT_ID);
  const activeTurn = db.prepare(`SELECT seq,state FROM manager_codex_turns WHERE session_id=? AND (${inFlight})`);
  const unavailable = db.prepare(
    "SELECT 1 FROM manager_codex_turns WHERE session_id=? AND (state='failed' OR resolved_at IS NOT NULL)"
  );
  const resolveTurn = db.transaction((s, turn, p, request) => {
    if (turn?.state === 'running') throw error('turn_running');
    if (turn?.state !== 'uncertain' || turn.resolved_at != null) throw error('invalid_stage');
    if (p.kind === 'ssh' && request.remoteStoppedConfirmed !== true) throw error('remote_confirmation_required');
    if (p.node === 'local') {
      // PID identity only covers the spawned process. If CODEX_BIN points to a container
      // launcher, the operator must verify that Codex itself has stopped before confirming.
      const status = turn.child_pid && turn.child_started_at
        ? identityProbe.check(turn.child_pid, turn.child_started_at) : 'query_failed';
      if (status === 'match') throw error('turn_maybe_running');
      if (status !== 'mismatch_confirmed' && request.localStoppedConfirmed !== true)
        throw Object.assign(error('turn_maybe_running'), { localConfirmationRequired: true });
    }
    const change = db.prepare(
      "UPDATE manager_codex_turns SET resolved_at=?,resolved_by=? WHERE seq=? AND state='uncertain' AND resolved_at IS NULL"
    ).run(clock(), request.actor, turn.seq);
    if (!change.changes) throw error('invalid_stage');
    // Keep the owning card in sync even when the operator resolves from the project inventory.
    db.prepare(`UPDATE manager_work SET stage='finished',outcome='outcome_resolved',summary=NULL
      WHERE id=(SELECT work_id FROM manager_work_requests WHERE request_key=?)
        AND provider='codex' AND session_id=? AND incarnation_id=? AND binding=?
        AND stage IN ('sending','delivered','finished')`
    ).run(turn.request_key, s.id, s.incarnation, s.binding);
  });
  const started = (s) => ({
    state: 'done',
    session: s.id,
    incarnation: s.incarnation,
  });
  const accepted = (result) => ({ acceptance: 'accepted', result });
  async function call(endpoint, request) {
    const { binding, directory, p } = endpoint;
    const { op, session, incarnation, key } = request;
    if (closed) throw error('host_unreachable');
    if (op === 'sessions') {
      return db
        .prepare(
          `SELECT s.id AS session,s.incarnation,s.vendor_thread,substr(t.instruction,1,180) AS recent,
        t.state AS last_state,t.resolved_at,coalesce(t.created_at,s.created_at) AS activity FROM manager_codex_sessions s
        LEFT JOIN manager_codex_turns t ON t.seq=(SELECT max(seq) FROM manager_codex_turns WHERE session_id=s.id)
        WHERE s.binding=? ORDER BY activity DESC,s.id LIMIT 50`
        )
        .all(binding)
        .map((s) => {
          let state = 'alive';
          if (s.last_state === 'running') state = 'busy';
          else if (s.last_state === 'uncertain' && s.resolved_at == null) state = 'unknown';
          else if (!s.vendor_thread && s.resolved_at != null) state = 'closed';
          else if (!s.vendor_thread && s.last_state === 'failed') state = 'failed';
          return {
            session: s.session,
            incarnation: s.incarnation,
            title: 'Codex',
            provider: 'codex',
            recent: s.recent,
            activity: s.activity,
            state,
          };
        });
    }
    if (op === 'preview') {
      const version = await cliVersion(await spawn(['--version']));
      return {
        ok: true,
        provider: 'codex',
        version,
        cwd: directory,
        sandbox: 'workspace-write',
        approval_policy: 'never',
      };
    }
    if (op === 'lookup') {
      const s = db
        .prepare('SELECT * FROM manager_codex_sessions WHERE binding=? AND start_key=?')
        .get(binding, key);
      return s ? started(s) : receipt(byKey.get(key, binding));
    }
    if (op === 'start') {
      db.prepare(
        'INSERT INTO manager_codex_sessions(id,incarnation,binding,directory,start_key,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(start_key) DO NOTHING'
      ).run('cx_' + randomUUID(), randomUUID(), binding, directory, key, clock());
      const s = db
        .prepare('SELECT * FROM manager_codex_sessions WHERE binding=? AND start_key=?')
        .get(binding, key);
      if (!s) throw error('request_conflict');
      return accepted(started(s));
    }
    const s = sessionById.get(session, binding);
    if (!s || s.incarnation !== incarnation || s.directory !== directory) throw error('target_changed');
    if (op === 'resolve') {
      const turn = key
        ? byKey.get(key, binding)
        : db.prepare('SELECT * FROM manager_codex_turns WHERE session_id=? AND seq=?').get(session, request.seq);
      if (turn && turn.session_id !== session) throw error('target_changed');
      resolveTurn(s, turn, p, request);
      return { resolved: true };
    }
    if (op === 'session' || op === 'conversation') {
      const busy = activeTurn.get(session);
      const cannotResume = !s.vendor_thread && unavailable.get(session);
      const canSend = !busy && !cannotResume;
      if (op === 'session') return { can_send: canSend };
      const rows = db
        .prepare('SELECT * FROM manager_codex_turns WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT 17')
        .all(session, request.before ?? Number.MAX_SAFE_INTEGER);
      const page = rows.slice(0, 16);
      return {
        can_send: canSend,
        send_reason: cannotResume ? 'codex_thread_unavailable' : null,
        resolvable_turn: busy?.state === 'uncertain' ? busy.seq : null,
        prompts: [],
        before: rows.length > 16 ? page.at(-1).seq : null,
        events: page.slice().reverse().flatMap((t) => [
          {
            provider: 'codex',
            role: 'user',
            created_at: t.created_at,
            text: t.instruction,
          },
          ...(t.result || t.resolved_at != null
            ? [
                {
                  provider: 'codex',
                  role: 'assistant',
                  created_at: t.ended_at,
                  text: t.resolved_at != null ? resolvedText : t.result,
                },
              ]
            : []),
        ]),
      };
    }
    const prior = byKey.get(key, binding);
    if (op === 'detail')
      return {
        receipt: prior?.session_id === session ? receipt(prior) : null,
        questions: [],
      };
    if (op !== 'prompt') throw error('invalid_operation');
    if (prior) {
      if (prior.session_id !== session || prior.instruction !== request.instruction)
        throw error('request_conflict');
      return accepted(receipt(prior));
    }
    if (closed) throw error('host_unreachable');
    if (!s.vendor_thread && unavailable.get(session))
      return { acceptance: 'rejected', code: 'codex_thread_unavailable' };
    const reserved = db
      .prepare(
        `INSERT INTO manager_codex_turns(request_key,session_id,instruction,state,owner_pid,owner_boot_id,created_at)
      VALUES(?,?,?,'running',?,?,?) ON CONFLICT DO NOTHING`
      )
      .run(key, session, request.instruction, process.pid, BOOT_ID, clock());
    if (!reserved.changes) return { acceptance: 'rejected', code: 'session_busy' };
    // The durable reservation precedes spawn. A lost SSH reply must never replay a turn.
    pendingKeys.set(key, inflight.track('codex_turn'));
    let child;
    try {
      const launching = spawn([
        '--sandbox',
        'workspace-write',
        '--ask-for-approval',
        'never',
        'exec',
        ...(s.vendor_thread ? ['resume', s.vendor_thread] : []),
        '--json',
        '--skip-git-repo-check',
        '-',
      ]);
      child = await (p.node === 'local' ? trackLocalLaunch(launching, key) : launching);
      if (closed) {
        stopChild(child);
        throw error('host_unreachable');
      }
      track(child, s, key, request.instruction);
    } catch {
      if (closed) throw error('host_unreachable');
      settle(key, 'failed', null);
    }
    return accepted(receipt(byKey.get(key, binding)));
    function spawn(args) {
      return launch({
        node: p,
        executor: nodeService.pickExecutor(p.node),
        directory,
        args,
      });
    }
  }
  function settle(key, state, result) {
    finish.run(state, result, clock(), key);
    pendingKeys.get(key)?.();
    pendingKeys.delete(key);
  }
  function stopChild(child) {
    try { child.kill(); } catch { /* A surviving child remains guarded by its recorded identity. */ }
  }
  function trackLocalLaunch(launching, key) {
    const observed = Promise.resolve(launching).then((child) => {
      localChildren.add(child);
      const exited = new Promise((resolve) => {
        const done = () => {
          localChildren.delete(child);
          child.off('exit', done);
          child.off('close', done);
          child.off('error', onError);
          resolve();
        };
        const onError = () => { if (!child.pid) done(); };
        child.once('exit', done);
        child.once('close', done);
        child.on('error', onError);
      });
      if (db.open && Number.isSafeInteger(child.pid) && child.pid > 0) {
        const identity = identityProbe.readStartTime(child.pid);
        try {
          saveChild.run(child.pid, identity.status === 'ok' ? identity.startedAt : null, key);
        } catch {
          // Without a durable identity, resolution requires the operator's confirmation.
        }
      }
      return { child, exited };
    });
    const exit = observed.then(({ exited }) => exited, () => {});
    localExits.add(exit);
    void exit.then(() => localExits.delete(exit));
    return observed.then(({ child }) => child);
  }
  function track(child, s, key, instruction) {
    children.add(child);
    let terminal,
      thread = s.vendor_thread,
      seenThread = false,
      result = null,
      broken = false,
      buffer = '';
    const decoder = new StringDecoder('utf8');
    function line(raw) {
      if (!raw.trim() || broken) return;
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        broken = true;
        return;
      }
      if (!event || typeof event.type !== 'string') {
        broken = true;
        return;
      }
      if (event.type === 'thread.started') {
        if (
          typeof event.thread_id !== 'string' ||
          !UUID.test(event.thread_id) ||
          (thread && thread !== event.thread_id)
        ) {
          broken = true;
          return;
        }
        if (!thread) {
          try {
            db.prepare('UPDATE manager_codex_sessions SET vendor_thread=? WHERE id=?').run(event.thread_id, s.id);
          } catch {
            broken = true;
            return;
          }
          thread = event.thread_id;
        }
        seenThread = true;
      } else if (
        event.type === 'item.completed' &&
        event.item?.type === 'agent_message' &&
        typeof event.item.text === 'string'
      ) {
        result = redactSecrets(event.item.text.slice(0, 16384)).text;
      } else if (event.type === 'turn.completed' || event.type === 'turn.failed') terminal = event.type;
    }
    function done(state) {
      if (!children.delete(child) || closed) return;
      try { settle(key, state, state === 'completed' ? result : null); }
      catch { /* Keep the reservation in doubt until its terminal state can be stored. */ }
    }
    child.stdout.on('data', (chunk) => {
      if (closed || broken) return;
      buffer += decoder.write(chunk);
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        if (end > LIMIT) {
          broken = true;
          break;
        }
        line(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > LIMIT) broken = true;
      if (broken) {
        buffer = '';
        stopChild(child);
      }
    });
    child.stderr.resume();
    child.once('error', () => done(localChildren.has(child) && child.pid ? 'uncertain' : 'failed'));
    child.stdin.on('error', () => {
      /* Process closure determines delivery. */
    });
    child.once('close', (code) => {
      if (closed || !children.has(child)) return;
      line(buffer + decoder.end());
      done(
        !broken && terminal === 'turn.completed' && seenThread && code === 0
          ? 'completed'
          : !broken && terminal === 'turn.failed'
            ? 'failed'
            : 'uncertain'
      );
    });
    child.stdin.end(instruction);
  }
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    closed = true;
    shutdownPromise = localExits.size ? new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      void Promise.all([...localExits]).then(() => {
        clearTimeout(timer);
        resolve();
      });
    }) : Promise.resolve();
    for (const key of pendingKeys.keys()) settle(key, 'uncertain', null);
    for (const child of new Set([...children, ...localChildren])) stopChild(child);
    children.clear();
    return shutdownPromise;
  }
  return { call, shutdown };
}
function launchCodex({ node, executor, directory, args }) {
  const local = node.node === 'local';
  const command = local ? process.env.CODEX_BIN || 'codex' : 'codex';
  assertSpawnAllowed({ command, source: 'manager-codex' });
  const env = {};
  if (local)
    for (const key of ['HOME', 'PATH', 'TMPDIR', 'LANG', 'USER', 'CODEX_HOME']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  return executor.spawnInteractive(command, args, {
    cwd: directory,
    env,
    pathPrefix: node.node_prefix || undefined,
  });
}
function cliVersion(child) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(error('codex_unavailable'));
    }, 5000);
    child.stdout.on('data', (part) => {
      if (output.length < 256) output += part.toString();
    });
    child.stdin.on('error', () => {});
    child.stdin.end();
    child.stderr.resume();
    child.once('error', () => {
      clearTimeout(timeout);
      reject(error('codex_unavailable'));
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      const version = /^codex(?:-cli)? (\d+\.\d+\.\d+(?:[-+.][\w.-]+)?)$/m.exec(output)?.[1];
      if (code === 0 && version) resolve(version);
      else reject(error('codex_unavailable'));
    });
  });
}
module.exports = { createManagerCodexHost };
