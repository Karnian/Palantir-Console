'use strict';

const { isIP } = require('node:net');
const { isSafeId } = require('./observeSnapshotPolicy');
const KEYS = ['name', 'kind', 'host', 'port', 'machineId', 'label', 'remoteNode', 'orcaBin', 'orca'];
const LABEL = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,31}$/;
const ABSOLUTE = /^\/[A-Za-z0-9._/-]+$/;
const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });

function validSnapshotHost(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('@');
  if (parts.length > 2 || (parts.length === 2 && !/^[\w.][\w.-]*$/.test(parts[0]))) return false;
  const host = parts.at(-1);
  return /^[\w.][\w.-]*$/.test(host) || isIP(host) === 6;
}

function validSnapshotPathPrefix(value) {
  return typeof value === 'string' && /^\/[A-Za-z0-9._/-]*(?::\/[A-Za-z0-9._/-]*)*$/.test(value);
}

function parseSnapshotTargets(raw) {
  const values = JSON.parse(raw || '[]');
  if (!Array.isArray(values)) throw fail('snapshot_targets_invalid');
  const names = new Set(); const ids = new Set();
  return values.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !KEYS.includes(key))
      || Object.hasOwn(value, 'orca') && value.orca !== true
      || typeof value.name !== 'string' || !LABEL.test(value.name)
      || typeof value.machineId !== 'string' || !isSafeId(value.machineId)
      || !['local', 'ssh'].includes(value.kind) || names.has(value.name) || ids.has(value.machineId)) {
      throw fail('snapshot_targets_invalid');
    }
    if (value.kind === 'ssh') {
      if (!validSnapshotHost(value.host) || (value.port !== undefined &&
        (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535))) {
        throw fail('snapshot_targets_invalid');
      }
    } else if (value.host !== undefined || value.port !== undefined || value.remoteNode !== undefined) throw fail('snapshot_targets_invalid');
    if (value.label !== undefined && (typeof value.label !== 'string' || !LABEL.test(value.label))) {
      throw fail('snapshot_targets_invalid');
    }
    for (const key of ['remoteNode', 'orcaBin']) {
      if (value[key] !== undefined && (typeof value[key] !== 'string' || !ABSOLUTE.test(value[key]))) {
        throw fail('snapshot_targets_invalid');
      }
    }
    names.add(value.name); ids.add(value.machineId);
    return Object.freeze({ ...value });
  });
}

module.exports = { parseSnapshotTargets, validSnapshotHost, validSnapshotPathPrefix };
