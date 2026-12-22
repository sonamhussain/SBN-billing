import {
  MAX_CHECKPOINT_RECORDS,
  RECON_CONTRACT,
  caseEventCodes,
  closeReasons,
  holdReasons,
  openReasons,
  type CaseEventCode,
  type CaseState,
  type OpenReason,
} from './reconciliation.types.ts'

// A9.8 §03 — the one pure case reducer. Input: the immutable events of ONE case in ascending sequence. It folds them
// through the A9-RECONCILIATION-1 graph and returns the derived state, or refuses a history it cannot trust: no events,
// a gap or repeat in 1..N, a predecessor that is not exactly the previous event, an unknown code or contract, a wrong
// reason, a malformed checkpoint, an illegal edge, or a RECORD_SNAPSHOT or REOPEN_NEW_EVIDENCE without a new checkpoint.
// Nothing here reads a clock, the environment or the database.

export type ReducibleCaseEvent = {
  id: string
  sequence: number
  eventCode: string
  reasonCode: string | null
  priorEventId: string | null
  sourceSnapshotSha256: string
  sourceAttemptEventId: string
  sourceAttemptSequence: number
  boundSignalCount: number
  unmappedBoundCount: number
  contractVersion: string
}

export type CaseReductionFailure = 'EMPTY' | 'GAP' | 'PREDECESSOR' | 'UNKNOWN_EVENT' | 'REASON' | 'CHECKPOINT' | 'ILLEGAL_TRANSITION' | 'SAME_CHECKPOINT'
export type ReducedCase =
  | { ok: true; state: CaseState; openReason: OpenReason; lastEventId: string; lastSequence: number; latestSnapshotSha256: string; boundSignalCount: number; unmappedBoundCount: number }
  | { ok: false; reason: CaseReductionFailure }

const SHA256_HEX = /^[0-9a-f]{64}$/
const isEventCode = (value: string): value is CaseEventCode => (caseEventCodes as readonly string[]).includes(value)
const inList = (list: readonly string[], value: string | null) => value !== null && list.includes(value)

export function reasonFits(eventCode: CaseEventCode, reasonCode: string | null): boolean {
  switch (eventCode) {
    case 'OPEN_CASE':
      return inList(openReasons, reasonCode)
    case 'PLACE_HUMAN_HOLD':
      return inList(holdReasons, reasonCode)
    case 'CLOSE_UNRESOLVED':
      return inList(closeReasons, reasonCode)
    default:
      return reasonCode === null
  }
}

// §03 — the next state of one event from `state` (null = no event yet), or null when the edge is not in the graph.
export function nextCaseState(state: CaseState | null, eventCode: CaseEventCode): CaseState | null {
  switch (eventCode) {
    case 'OPEN_CASE':
      return state === null ? 'OPEN' : null
    case 'RECORD_SNAPSHOT':
      return state === 'OPEN' || state === 'HUMAN_HOLD' ? state : null
    case 'PLACE_HUMAN_HOLD':
      return state === 'OPEN' ? 'HUMAN_HOLD' : null
    case 'RELEASE_HUMAN_HOLD':
      return state === 'HUMAN_HOLD' ? 'OPEN' : null
    case 'CLOSE_UNRESOLVED':
      return state === 'OPEN' || state === 'HUMAN_HOLD' ? 'CLOSED_UNRESOLVED' : null
    case 'REOPEN_NEW_EVIDENCE':
      return state === 'CLOSED_UNRESOLVED' ? 'OPEN' : null
  }
}

// The two events that exist only because the checkpoint changed. The latest recorded digest of a closed case is its
// closure's, so the same comparison serves both (D04).
export const needsNewCheckpoint = (eventCode: CaseEventCode): boolean => eventCode === 'RECORD_SNAPSHOT' || eventCode === 'REOPEN_NEW_EVIDENCE'

const checkpointFits = (event: ReducibleCaseEvent): boolean =>
  SHA256_HEX.test(event.sourceSnapshotSha256) &&
  Number.isInteger(event.sourceAttemptSequence) &&
  event.sourceAttemptSequence > 0 &&
  Number.isInteger(event.boundSignalCount) &&
  Number.isInteger(event.unmappedBoundCount) &&
  event.unmappedBoundCount >= 0 &&
  event.unmappedBoundCount <= event.boundSignalCount &&
  event.boundSignalCount <= MAX_CHECKPOINT_RECORDS

export function reduceCase(events: readonly ReducibleCaseEvent[]): ReducedCase {
  if (events.length === 0) return { ok: false, reason: 'EMPTY' }
  let state: CaseState | null = null
  for (const [index, event] of events.entries()) {
    const previous = index === 0 ? null : events[index - 1]
    if (event.sequence !== index + 1) return { ok: false, reason: 'GAP' }
    if (event.contractVersion !== RECON_CONTRACT || !isEventCode(event.eventCode)) return { ok: false, reason: 'UNKNOWN_EVENT' }
    if (event.priorEventId !== (previous?.id ?? null)) return { ok: false, reason: 'PREDECESSOR' }
    if (!reasonFits(event.eventCode, event.reasonCode)) return { ok: false, reason: 'REASON' }
    if (!checkpointFits(event)) return { ok: false, reason: 'CHECKPOINT' }
    const next = nextCaseState(state, event.eventCode)
    if (next === null) return { ok: false, reason: 'ILLEGAL_TRANSITION' }
    if (needsNewCheckpoint(event.eventCode) && event.sourceSnapshotSha256 === previous?.sourceSnapshotSha256) return { ok: false, reason: 'SAME_CHECKPOINT' }
    state = next
  }
  const latest = events[events.length - 1]
  return {
    ok: true,
    state: state as CaseState,
    openReason: events[0].reasonCode as OpenReason,
    lastEventId: latest.id,
    lastSequence: latest.sequence,
    latestSnapshotSha256: latest.sourceSnapshotSha256,
    boundSignalCount: latest.boundSignalCount,
    unmappedBoundCount: latest.unmappedBoundCount,
  }
}
