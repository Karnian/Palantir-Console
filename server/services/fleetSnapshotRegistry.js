'use strict';

const { validSnapshotHost, validSnapshotPathPrefix } = require('./snapshotTargets');
const { redactSecrets } = require('./memorySanitize');

const displayName = node => redactSecrets(node.name.slice(0, 128)).text;
function sameEndpoint(target, node) {
  if (target.kind !== node.kind) return false;
  if (target.kind === 'local') return node.id === 'local';
  return target.host === node.ssh_user + '@' + node.ssh_host && (target.port || 22) === (node.ssh_port || 22);
}

function createFleetSnapshotRegistry(db) {
  const rows = db.prepare(`SELECT n.id,n.name,n.kind,n.ssh_user,n.ssh_host,n.ssh_port,n.node_prefix,n.snapshot_machine_id,
    s.generation,m.machine_id FROM nodes n JOIN fleet_session_sources s ON n.id=s.node_id
    LEFT JOIN fleet_session_machines m ON m.generation=s.generation
    WHERE (n.kind='ssh' OR n.id='local') AND n.can_execute=1 AND n.files_only=0 ORDER BY n.id`);
  const inactive = db.prepare(`SELECT n.id,n.name,n.kind,n.ssh_user,n.ssh_host,n.ssh_port,m.machine_id
    FROM nodes n JOIN fleet_session_sources s ON s.node_id=n.id
    LEFT JOIN fleet_session_machines m ON m.generation=s.generation
    WHERE (n.kind='local' AND n.id<>'local') OR n.can_execute=0 OR n.files_only=1 ORDER BY n.id`);
  const names = db.prepare(`SELECT m.machine_id,n.name FROM fleet_session_machines m
    JOIN fleet_session_sources s ON m.generation=s.generation JOIN nodes n ON n.id=s.node_id`);
  const machine = db.prepare(`SELECT m.generation, s.node_id FROM fleet_session_machines m
    LEFT JOIN fleet_session_sources s ON s.generation=m.generation WHERE m.machine_id=?`);
  const retired = db.prepare(`SELECT m.machine_id FROM fleet_session_machines m
    LEFT JOIN fleet_session_sources s ON s.generation=m.generation WHERE s.node_id IS NULL`);
  const pin = db.prepare(`INSERT INTO fleet_session_machines(machine_id,generation) VALUES(?,?)
    ON CONFLICT(machine_id) DO UPDATE SET generation=excluded.generation`);
  let configuredMachineIds = new Set();
  function setConfiguredTargets(targets) {
    configuredMachineIds = new Set(targets.map(target => target.machineId));
  }
  function isInactiveEndpoint(target, blocked = inactive.all()) {
    return blocked.some(node => sameEndpoint(target, node));
  }

  function list(configured) {
    const targets = [];
    const used = new Set();
    const invalidPrefixOwners = new Set();
    const blocked = inactive.all();
    const blockedTargets = configured.filter(t => isInactiveEndpoint(t, blocked));
    const available = configured.filter(t => !blockedTargets.includes(t));
    const owners = new Map(available.map(t => [t.machineId, machine.get(t.machineId)?.node_id]));
    for (const n of rows.all()) {
      if (!n.machine_id && !n.snapshot_machine_id && blockedTargets.some(t => sameEndpoint(t, n))) continue;
      const remote = n.kind === 'ssh';
      const host = remote ? n.ssh_user + '@' + n.ssh_host : undefined;
      const port = remote ? n.ssh_port || undefined : undefined;
      const prefix = remote ? n.node_prefix ?? undefined : undefined;
      const invalidPrefix = () => prefix !== undefined && !validSnapshotPathPrefix(prefix);
      // Legacy targets supply a trusted native ID and optional reader settings for the same account.
      const legacy = available.find(t => !used.has(t) && sameEndpoint(t, n) &&
        (!owners.get(t.machineId) || owners.get(t.machineId) === n.id) &&
        (!n.machine_id || n.machine_id === t.machineId) && (!n.snapshot_machine_id || n.snapshot_machine_id === t.machineId) &&
        (t.remoteNode || !invalidPrefix()));
      if (legacy) used.add(legacy);
      const settings = legacy || available.find(t => t.machineId === n.machine_id);
      const remoteNode = remote ? settings?.remoteNode : undefined;
      const remotePathPrefix = remoteNode ? undefined : prefix;
      const invalid = !remoteNode && invalidPrefix() ? 'invalid_node_prefix'
        : remote && !validSnapshotHost(host) ? 'invalid_connection' : undefined;
      if (invalid === 'invalid_node_prefix') invalidPrefixOwners.add(n.id);
      targets.push({ name: legacy?.name || 'fleet-' + n.generation, pinned: !!legacy, generation: n.generation, node: n.id,
        displayName: displayName(n), kind: n.kind, host, port, remoteNode, remotePathPrefix,
        label: settings?.label, orcaBin: settings?.orcaBin, orca: settings?.orca,
        expectedId: n.snapshot_machine_id, machineId: n.machine_id || legacy?.machineId || null, invalid });
    }
    return [...targets, ...available.filter(t => !used.has(t) &&
      (!owners.get(t.machineId) || invalidPrefixOwners.has(owners.get(t.machineId))))];
  }
  function current(target, configured) {
    return list(configured).find(t => !t.invalid && t.generation === target.generation &&
      t.kind === target.kind && t.host === target.host && (t.port || 22) === (target.port || 22) &&
      (target.generation ? t.remoteNode === target.remoteNode && t.remotePathPrefix === target.remotePathPrefix
        : t.name === target.name));
  }
  const publish = db.transaction((target, id, configured, fileExists, install) => {
    const latest = current(target, configured);
    if (!latest) return 'target_changed';
    if (latest.machineId && latest.machineId !== id) return 'machine_mismatch';
    if (latest.expectedId && latest.expectedId !== id) return 'machine_mismatch';
    const prior = machine.get(id);
    const ownsPin = prior?.generation === latest.generation;
    const belongsToAnotherNode = prior?.node_id && !ownsPin;
    const unclaimedFile = !prior && fileExists && latest.expectedId !== id;
    const claimedByConfig = !latest.pinned && !ownsPin &&
      configured.some(t => t.machineId === id && !isInactiveEndpoint(t));
    if (belongsToAnotherNode || claimedByConfig) return 'machine_conflict';
    if (unclaimedFile && !latest.pinned) return 'machine_unlinked';
    pin.run(id, latest.generation);
    // An explicitly linked, existing export is adopted in place on the first collection.
    if (prior || !fileExists) install(Boolean(prior));
    return 'ok';
  });
  function labels() {
    return new Map(names.all().map(n =>
      [n.machine_id, displayName(n)]));
  }
  function inactiveDevices() {
    return inactive.all().map(n => ({ node_id: n.id, machine_id: n.machine_id, display_name: displayName(n),
      reason: n.kind === 'local' && n.id !== 'local' ? 'local_alias' : 'execution_disabled' }));
  }
  function hidden() {
    return new Set(retired.all().map(r => r.machine_id).filter(id => !configuredMachineIds.has(id)));
  }
  return { list, current, publish, labels, inactiveDevices, hidden, setConfiguredTargets };
}
module.exports = { createFleetSnapshotRegistry };
