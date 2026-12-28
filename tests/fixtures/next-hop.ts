import type { PeerEnvelope } from '../../src/peer-envelope.ts'

/** What a peer that passes a job on would send. The bridge never does: this lets a test play such a peer. */
export function nextHop(envelope: PeerEnvelope, next: Pick<PeerEnvelope, 'parentJobId' | 'edgeId' | 'grantId' | 'generation' | 'workspaceRef'> & { self: string }): PeerEnvelope {
  const { self, ...fields } = next
  return { ...envelope, ...fields, trace: [...envelope.trace, self], hop: envelope.hop + 1 }
}
