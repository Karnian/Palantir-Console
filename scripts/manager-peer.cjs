// Invoked over authenticated SSH. Read exactly one JSON request. No HTTP listener or shell commands.
'use strict';
const path = require('node:path');
const { managerHostCall } = require('../server/services/managerWorkHost');
const { createOwnedSessionService, resolveSessionHostRuntimeDir } = require('../server/services/ownedSessionService');
async function main(input = process.stdin) {
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > 65536) throw new Error('invalid_request');
    chunks.push(chunk);
  }
  const service = createOwnedSessionService({
    runtimeDir: resolveSessionHostRuntimeDir(path.join(__dirname, '../runtime/session-host')),
  });
  try {
    return await managerHostCall(service, JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } finally {
    await service.shutdown();
  }
}
if (require.main === module) main().then(
  (value) => process.stdout.write(JSON.stringify({ value })),
  (err) => {
    process.stdout.write(JSON.stringify({ error: err.code || 'peer_unavailable' }));
  }
);
module.exports = { main };
