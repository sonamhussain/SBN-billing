// A9.9 §04, §05 and C3 — the pure interpretation of one fixture against already verified owner facts, the closed result
// matrix, the deterministic A7-compatible reference and the source checkpoint. No amount enters any of them.

import { createHash } from 'node:crypto'
import {
  CHECKPOINT_DOMAIN,
  FIXTURE_SOURCE_ID,
  HANDOFF_CONTRACT,
  LINE_REFERENCE_GAP,
  SOURCE_KIND,
  UNKNOWN_FIXTURE_VERSION,
  quarantineReasons,
  type FixtureLine,
  type FrozenIdentity,
  type HandoffReference,
  type Interpretation,
  type OwnerHead,
} from './remittance.types.ts'

// Decision Record v3, section 1 — the two legal pairs of an A6.7 freeze. A mixed or unknown pair is never read further.
const VERSION_PAIRS: Readonly<Record<string, string>> = { 'A6-SUBMISSION-1': 'A6-PAYLOAD-1', 'A6-SUBMISSION-2': 'A6-PAYLOAD-2' }
export const isVersionPair = (submissionContract: string, payloadSchema: string): boolean =>
  Object.hasOwn(VERSION_PAIRS, submissionContract) && VERSION_PAIRS[submissionContract] === payloadSchema

// W8b — the pair stored on the A9.5 intent is a legal one and exactly the freeze's.
export const isFrozenVersionPair = (
  frozen: Pick<FrozenIdentity, 'submissionContractVersion' | 'payloadSchemaVersion'>,
  stored: { submissionContract: string; payloadSchema: string },
): boolean =>
  isVersionPair(stored.submissionContract, stored.payloadSchema) &&
  stored.submissionContract === frozen.submissionContractVersion &&
  stored.payloadSchema === frozen.payloadSchemaVersion

// The interpretation of a bound, begun attempt from the line references alone. A repeated reference is never resolved by
// choosing one; a reference the exact freeze does not have is a source gap, not a monetary difference.
export function interpretLines(lines: readonly Pick<FixtureLine, 'lineRef'>[], frozenSequences: readonly number[]): Interpretation {
  const refs = lines.map((line) => line.lineRef)
  if (new Set(refs).size !== refs.length) return { bindingStatus: 'QUARANTINED', reasonCode: 'AMBIGUOUS_REFERENCE' }
  const frozen = new Set(frozenSequences.map((sequence) => `LINE-${sequence}`))
  return { bindingStatus: 'SYNTHETIC_LINKED_ONLY', reasonCode: refs.every((ref) => frozen.has(ref)) ? null : LINE_REFERENCE_GAP }
}

// §09 — fits A7.1's own SOURCE_REFERENCE_PATTERN and depends on nothing but the source digest.
export const sourceReferenceOf = (sourceSha256: string): string => `SYNREM.${sourceSha256.slice(0, 32).toUpperCase()}`

export const handoffOf = (submissionId: string, sourceReference: string): HandoffReference => ({
  contractVersion: HANDOFF_CONTRACT,
  claimSubmissionId: submissionId,
  sourceKind: SOURCE_KIND,
  sourceReference,
  status: 'REFERENCE_ONLY',
  recordableByA99: false,
  externalVerified: false,
})

// Whether a stored row is one of the legal combinations of the closed matrix, with the reference its own digest gives.
export function interpretationOfRow(row: { bindingStatus: string; reasonCode: string | null; handoffReference: string | null; attemptId: string | null; sourceSha256: string }): Interpretation | null {
  const { bindingStatus, reasonCode } = row
  if (bindingStatus === 'SYNTHETIC_LINKED_ONLY') {
    if (row.attemptId === null || row.handoffReference !== sourceReferenceOf(row.sourceSha256)) return null
    return reasonCode === null || reasonCode === LINE_REFERENCE_GAP ? { bindingStatus, reasonCode } : null
  }
  if (row.attemptId !== null || row.handoffReference !== null) return null
  if (bindingStatus === 'UNSUPPORTED_FORMAT') return reasonCode === UNKNOWN_FIXTURE_VERSION ? { bindingStatus, reasonCode } : null
  if (bindingStatus !== 'QUARANTINED') return null
  const reason = quarantineReasons.find((known) => known === reasonCode)
  return reason === undefined ? null : { bindingStatus, reasonCode: reason }
}

// §06 — the hash of the exact owner identities, event heads and source digest. The attempt and the intent enter only when
// both owners were read and agree with the freeze; for every other result only facts of the path's own submission do.
export type CheckpointFacts = { messageId: string; sourceSha256: string; manifestSha256: string; frozen: FrozenIdentity; owners: { attempt: OwnerHead; intent: OwnerHead } | null }

export function checkpointSha256Of({ messageId, sourceSha256, manifestSha256, frozen, owners }: CheckpointFacts): string {
  const head = (owner: OwnerHead | undefined) => (owner ? { id: owner.id, lastEventId: owner.lastEventId, lastSequence: owner.lastSequence } : null)
  const material = {
    domain: CHECKPOINT_DOMAIN,
    sourceId: FIXTURE_SOURCE_ID,
    messageId,
    sourceSha256,
    manifestSha256,
    organizationId: frozen.organizationId,
    facilityId: frozen.facilityId,
    claimId: frozen.claimId,
    submissionId: frozen.submissionId,
    submissionContractVersion: frozen.submissionContractVersion,
    payloadSchemaVersion: frozen.payloadSchemaVersion,
    payloadSha256: frozen.payloadSha256,
    evidenceManifestSha256: frozen.manifestSha256,
    packageSealSha256: frozen.packageSealSha256,
    attempt: head(owners?.attempt),
    intent: head(owners?.intent),
  }
  return createHash('sha256').update(JSON.stringify(material)).digest('hex')
}

// T080 — whether an error means that the database could not be reached or that the connection was lost, so that no outcome
// may be inferred. One outage arrives as a Prisma code, a driver error kind, a socket or shutdown code, or only the text
// of the pg client; the error and its causes are judged alike.
const UNAVAILABLE_CODES: ReadonlySet<unknown> = new Set([
  'P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE',
  '57P01', '57P02', '57P03',
])
const UNAVAILABLE_KINDS: ReadonlySet<unknown> = new Set(['DatabaseNotReachable', 'ConnectionClosed', 'SocketTimeout', 'TlsConnectionError'])
const UNAVAILABLE_TEXT =
  /Connection terminated|is not queryable|ECONNRESET|ECONNREFUSED|server closed the connection|terminating connection|the database system is (starting up|shutting down|in recovery)|Can't reach database server|Transaction already closed|Transaction API error|timeout exceeded when trying to connect/i

export function isDatabaseUnavailable(error: unknown): boolean {
  let current = error
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    const e = current as { name?: unknown; message?: unknown; code?: unknown; originalCode?: unknown; kind?: unknown; cause?: unknown }
    if (e.name === 'PrismaClientInitializationError' || UNAVAILABLE_CODES.has(e.code) || UNAVAILABLE_CODES.has(e.originalCode) || UNAVAILABLE_KINDS.has(e.kind)) return true
    if (typeof e.message === 'string' && UNAVAILABLE_TEXT.test(e.message)) return true
    current = e.cause
  }
  return false
}
