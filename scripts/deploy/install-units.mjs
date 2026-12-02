#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { atomicWrite, fail, readSettings, runCommand, safeError, SERVICE, SOCKET } from './common.mjs';

const templateDir = fileURLToPath(new URL('../../deploy/systemd/', import.meta.url));

export async function installUnits(argv, { run = runCommand, home, print = console.log } = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'env-file': { type: 'string' },
      'dry-run': { type: 'boolean' },
      node: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      'control-socket': { type: 'string' },
      'session-host-unit': { type: 'string' },
      'session-host-runtime-dir': { type: 'string' },
    },
  });
  if (positionals.length > 1 || (positionals.length && values['env-file'])) fail('invalid_installer_arguments');
  const settings = readSettings({ home, envFile: values['env-file'] ?? positionals[0], overrides: {
    host: values.host, port: values.port, node: values.node, controlSocket: values['control-socket'],
    shUnit: values['session-host-unit'], shRuntime: values['session-host-runtime-dir'],
  } });
  const replacements = {
    NODE: settings.node, LISTEN: settings.listen, ENV_FILE: settings.envFile, CONTROL_SOCKET: settings.controlSocket,
    ADMIT_TIMEOUT_MS: String(settings.admitTimeoutMs),
    SESSION_HOST_UNIT: settings.shUnit, SESSION_HOST_RUNTIME_DIR: settings.shRuntime,
  };
  const units = [SOCKET, SERVICE].map(name => {
    const source = fs.readFileSync(path.join(templateDir, `${name}.in`), 'utf8');
    return [name, source.replace(/@([A-Z_]+)@/g, (_match, key) => replacements[key] ?? fail('unknown_unit_placeholder'))];
  });
  if (values['dry-run']) {
    for (const [name, unit] of units) print(`# ${name}\n${unit}`);
    return units;
  }
  const directory = path.join(settings.home, '.config/systemd/user');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const [name, unit] of units) atomicWrite(path.join(directory, name), unit, 0o644);
  await run('systemctl', ['--user', 'daemon-reload']);
  return units;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  installUnits(process.argv.slice(2)).catch(error => {
    console.error(safeError(error));
    process.exitCode = 1;
  });
}
