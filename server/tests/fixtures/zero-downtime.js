const { once } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const indexPath = require.resolve('../../index');
const listenPid = 'process.env.LISTEN_PID = String(process.pid);';

function testDirectory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function inheritedListener(t) {
  // The worker owns a real listening socket in the parent process. Pause
  // its event loop so only an app child accepts queued TCP connections.
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads');
    const server = require('node:net').createServer();
    server.listen(0, '127.0.0.1', () => {
      parentPort.postMessage({ fd: server._handle.fd, ...server.address() });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  `, { eval: true });
  t.after(() => worker.terminate());
  const [listener] = await once(worker, 'message');
  return listener;
}

function startApp(t, { root, listener, env, setup = '', setListenPid = listenPid }) {
  const child = spawn(process.execPath, ['-e',
    `${setListenPid}\n${setup}\nrequire(${JSON.stringify(indexPath)});`], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      TMUX_TMPDIR: root,
      HOST: '127.0.0.1',
      PORT: '0',
      NODE_TEST_CONTEXT: 'zero-downtime',
      PALANTIR_BLOCK_REAL_SPAWN: '1',
      PALANTIR_SKIP_DOTENV: '1',
      PALANTIR_DB: path.join(root, 'app.db'),
      PALANTIR_OBSERVE_SNAPSHOT_DIR: path.join(root, 'snapshots'),
      PALANTIR_SESSION_HUB_DIR: path.join(root, 'c1'),
      PALANTIR_SESSION_HOST_RUNTIME_DIR: path.join(root, 'sh1'),
      PALANTIR_MEMORY_DISTILL: '0',
      PALANTIR_MASTER_XPROJECT_SCAN: '0',
      PALANTIR_FLEET_HEARTBEAT: '0',
      ...(listener && {
        PALANTIR_LISTEN_MODE: 'socket',
        PALANTIR_EXPECT_LISTEN: `${listener.address}:${listener.port}`,
        LISTEN_FDS: '1',
        LISTEN_FDNAMES: 'palantir-http',
      }),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe', ...(listener ? [listener.fd] : [])],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { output += chunk; });
  }
  const exited = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  async function waitFor(pattern) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      if (pattern.test(output)) return output;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (pattern.test(output)) return output;
    throw new Error(`App did not log ${pattern}\n${output}`);
  }
  return { child, exited, waitFor, get output() { return output; } };
}

function controlRequest(socketPath, cmd, fields = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let data = '';
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(JSON.stringify({ cmd, ...fields }) + '\n'));
    socket.once('error', reject);
    socket.setTimeout(7500, () => socket.destroy(new Error('control timeout')));
    socket.on('data', chunk => { data += chunk; });
    socket.once('end', () => {
      try { resolve(JSON.parse(data)); } catch (error) { reject(error); }
    });
  });
}

function health(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', agent: false }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ statusCode: res.statusCode, ...JSON.parse(body) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error('health timeout')));
  });
}

module.exports = { inheritedListener, startApp, testDirectory, controlRequest, health };
