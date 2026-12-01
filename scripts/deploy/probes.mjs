import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fail } from './common.mjs';

export const WORK_KINDS = ['c1', 'work', 'codex_turn', 'owned', 'snapshot', 'answer'];

async function jsonLine(socketPath, request, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    const timer = setTimeout(() => socket.destroy(new Error('timeout')), timeoutMs);
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) return socket.destroy(new Error('response_too_large'));
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, end));
        if (!response || typeof response !== 'object' || Array.isArray(response)) throw new Error('invalid_response');
        resolve(response);
        socket.destroy();
      } catch (error) { socket.destroy(error); }
    });
    socket.once('error', reject);
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('socket_closed'));
    });
  });
}

export function createControlClient(socketPath) {
  return async (cmd, fields, timeoutMs = cmd === 'commit' ? 7000 : 1500) => {
    let response;
    try { response = await jsonLine(socketPath, { cmd, ...fields }, timeoutMs); }
    catch { fail('control_unavailable'); }
    if (response.error || response.ok === false || (cmd === 'commit' && response.committed !== true)) {
      const reason = response.code ?? response.error;
      if (reason === 'not_idle') fail('not_idle');
      fail('control_rejected');
    }
    return response;
  };
}

export async function shGeneration(settings, status) {
  const owned = status.services?.owned ?? status.services?.ownedSessions ?? status.owned;
  const reported = owned?.host_protocol_generation ?? owned?.protocol_generation ?? status.services?.protocol_generation;
  if (Number.isSafeInteger(reported)) return reported;
  try {
    const capability = fs.readFileSync(path.join(settings.shRuntime, 'capability'), 'utf8').trim();
    const response = await jsonLine(path.join(settings.shRuntime, 'host.sock'), { type: 'hello', capability }, 1500);
    if (response.type === 'hello' && Number.isSafeInteger(response.protocol_generation)) return response.protocol_generation;
    fail('sh1_generation_unavailable');
  } catch {
    // An inactive host has no running generation. Socket/handshake failures
    // from an active host must fail closed.
    return null;
  }
}

export function healthProbe({ host, port }, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: host, port, path: '/api/health', agent: false }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('error', reject);
      response.on('data', chunk => {
        data += chunk;
        if (data.length > 64 * 1024) request.destroy(new Error('health_response_too_large'));
      });
      response.on('end', () => {
        try {
          if (response.statusCode !== 200) throw new Error('health_failed');
          resolve(JSON.parse(data));
        } catch (error) { reject(error); }
      });
    });
    const timer = setTimeout(() => request.destroy(new Error('health_timeout')), timeoutMs);
    request.once('error', reject);
    request.once('close', () => clearTimeout(timer));
  });
}

export function listenOverflows() {
  try {
    const lines = fs.readFileSync('/proc/net/netstat', 'utf8').split('\n');
    for (let index = 0; index < lines.length - 1; index++) {
      const keys = lines[index].trim().split(/\s+/);
      const column = keys.indexOf('ListenOverflows');
      if (keys[0] === 'TcpExt:' && column > 0) {
        const value = Number(lines[index + 1].trim().split(/\s+/)[column]);
        return Number.isSafeInteger(value) ? value : null;
      }
    }
  } catch { /* The Linux counter is optional on development machines. */ }
  return null;
}
