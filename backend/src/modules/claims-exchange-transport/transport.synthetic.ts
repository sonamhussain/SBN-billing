// A9.6 §02 — the one registered transport port: deterministic, in-process, synthetic. It imports nothing but a hash
// function. It opens no socket, resolves no name, reads no file, credential or environment value, and has no live
// method, endpoint or URL (T079, T101–T105). It answers from fixed fixtures chosen by id; the answer is a pure function of
// the fixture id and the attempt's pinned identity, so it is reproducible byte for byte.

import { createHash } from 'node:crypto'
import { TRANSPORT_CONTRACT, type FrozenContext, type InvocationResult, type TransportPort } from './transport.types.ts'

// SYN-ABORT-AFTER-BEGIN-1: the invocation does not return. It models a process that stops after BEGIN was committed;
// the caller records nothing more, and the attempt stays INVOCATION_UNKNOWN (T077).
export class SyntheticInvocationAborted extends Error {
  constructor() {
    super('synthetic invocation aborted after BEGIN')
    this.name = 'SyntheticInvocationAborted'
  }
}

// A correlation id that is never an attempt id (version-4 UUIDs never have this all-zero form).
export const FOREIGN_CORRELATION_ID = '00000000-0000-0000-0000-000000000000'

// The fixture's observed digest: SHA-256 over the contract, the fixture, the attempt and the prepared bytes' identity.
export function observedDigestOf(context: Pick<FrozenContext, 'fixtureId' | 'attemptId' | 'preparedBytesSha256' | 'preparedBytesLength'>): string {
  const text = [TRANSPORT_CONTRACT, context.fixtureId, context.attemptId, context.preparedBytesSha256, String(context.preparedBytesLength)].join('\n')
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export const syntheticPort: TransportPort = {
  contractVersion: TRANSPORT_CONTRACT,
  async invokeSynthetic(bytes: Uint8Array, context: FrozenContext): Promise<InvocationResult> {
    // The port judges its own input: bytes that are not exactly the pinned ones are refused locally, never sent (T048).
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== context.preparedBytesLength) return { kind: 'LOCAL_REFUSAL', reason: 'VALIDATION' }
    if (createHash('sha256').update(bytes).digest('hex') !== context.preparedBytesSha256) return { kind: 'LOCAL_REFUSAL', reason: 'VALIDATION' }
    switch (context.fixtureId) {
      case 'SYN-OBSERVED-1':
        return { kind: 'SYNTHETIC_OBSERVED', fixtureId: context.fixtureId, correlationId: context.attemptId, digest: observedDigestOf(context) }
      case 'SYN-WRONG-CORRELATION-1':
        return { kind: 'SYNTHETIC_OBSERVED', fixtureId: context.fixtureId, correlationId: FOREIGN_CORRELATION_ID, digest: observedDigestOf(context) }
      case 'SYN-TIMEOUT-1':
        return { kind: 'OUTCOME_UNKNOWN' }
      case 'SYN-ABORT-AFTER-BEGIN-1':
        throw new SyntheticInvocationAborted()
    }
  },
}

// Runtime registry (§02 guard): the only registered adapter is CONTROLLED_SYNTHETIC / SYNTHETIC. There is no other.
export function transportPortFor(routeType: string, environment: string): TransportPort | null {
  return routeType === 'CONTROLLED_SYNTHETIC' && environment === 'SYNTHETIC' ? syntheticPort : null
}
