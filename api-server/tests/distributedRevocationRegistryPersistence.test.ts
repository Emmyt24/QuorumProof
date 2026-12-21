import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DistributedRevocationRegistry } from '../src/services/distributedRevocationRegistry.js';

/**
 * Issue #2131 — revocation registry peers and records must survive a restart,
 * and a peer must receive the revocations it missed once it reconnects.
 */
describe('DistributedRevocationRegistry persistence (#2131)', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revocation-registry-'));
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('keeps revocation records across a restart', () => {
    const before = new DistributedRevocationRegistry({ dataDir });
    before.addRevocationEntry(1, 'GA123', 'compromised');
    before.addRevocationEntry(2, 'GA456');
    const statsBefore = before.getRegistryStats();

    const after = new DistributedRevocationRegistry({ dataDir });
    expect(after.getRevocationStatus(1).revoked).toBe(true);
    expect(after.getRevocationStatus(2).revoked).toBe(true);
    expect(after.getRegistryStats().total_revocations).toBe(2);
    expect(after.getRegistryStats().consensus_version).toBe(statsBefore.consensus_version);
    expect(after.getRegistryStats().merkle_root).toBe(statsBefore.merkle_root);
  });

  it('keeps the node id and peer state across a restart', () => {
    const before = new DistributedRevocationRegistry({ dataDir });
    const nodeId = before.getNetworkTopology().node_id;
    before.registerPeer('peer1', 'GA_PEER_1');
    before.markPeerUnreachable('peer1');

    const after = new DistributedRevocationRegistry({ dataDir });
    const topology = after.getNetworkTopology();
    expect(topology.node_id).toBe(nodeId);
    expect(topology.total_peers).toBe(1);
    expect(topology.reachable_peers).toBe(0);
  });

  it('replays a revocation to a peer that was unreachable when it was made, after a restart', () => {
    const before = new DistributedRevocationRegistry({ dataDir });
    before.registerPeer('peer1', 'GA_PEER_1');
    before.markPeerUnreachable('peer1');
    before.addRevocationEntry(1, 'GA123');
    before.addRevocationEntry(2, 'GA456');

    // Simulate a restart of this node while peer1 is still unreachable.
    const after = new DistributedRevocationRegistry({ dataDir });
    expect(after.getRevocationStatus(2).revoked).toBe(true);

    const messagesBefore = after.getSyncLog(1000).length;
    after.markPeerReachable('peer1');

    const replayed = after
      .getSyncLog(1000)
      .slice(messagesBefore)
      .map(m => (m.payload as { record: { credential_id: number } }).record.credential_id);
    expect(replayed).toEqual([1, 2]);
  });

  it('does not re-send records a peer already received before a restart', () => {
    const before = new DistributedRevocationRegistry({ dataDir });
    before.registerPeer('peer1', 'GA_PEER_1');
    before.addRevocationEntry(1, 'GA123');
    before.addRevocationEntry(2, 'GA456');

    const after = new DistributedRevocationRegistry({ dataDir });
    const messagesBefore = after.getSyncLog(1000).length;
    after.markPeerUnreachable('peer1');
    after.markPeerReachable('peer1');

    expect(after.getSyncLog(1000).length).toBe(messagesBefore);
  });

  it('persists the peer delivery sequence', () => {
    const before = new DistributedRevocationRegistry({ dataDir });
    before.registerPeer('peer1', 'GA_PEER_1');
    before.markPeerUnreachable('peer1');
    before.addRevocationEntry(1, 'GA123');
    before.addRevocationEntry(2, 'GA456');
    before.markPeerReachable('peer1');

    const after = new DistributedRevocationRegistry({ dataDir });
    const peer = after.getNetworkTopology().peers.find(p => p.peer_id === 'peer1');
    expect(peer?.sequence).toBe(2);
  });

  it('stays memory-only when no dataDir is given', () => {
    const registry = new DistributedRevocationRegistry();
    registry.addRevocationEntry(1, 'GA123');

    expect(fs.readdirSync(dataDir)).toEqual([]);
    expect(new DistributedRevocationRegistry().getRevocationStatus(1).revoked).toBe(false);
  });
});
