import {
  TRANSPORT_CONTRACT,
  abandonReasons,
  referReasons,
  syntheticFixtureIds,
  transportEventCodes,
  type AttemptState,
  type ReducedAttempt,
  type TransportEventCode,
} from './transport.types.ts'

// A9.6 §03 — the one pure attempt reducer. Input: the immutable events of ONE attempt in ascending sequence. It folds
// them through the A9-TRANSPORT-ATTEMPT-1 transition graph and returns the derived state, or refuses a history it cannot
// trust: no events, a gap or repeat in 1..N, a predecessor that is not exactly the previous event, an unknown code or
// contract, a reason or fixture field that breaks the event shape, or an illegal edge (including any event after a
// terminal state). Nothing here reads a clock, the environment or the database, and nothing selects by id or time.

export type ReducibleTransportEvent = {
  id: string
  sequence: number
  eventCode: string
  reasonCode: string | null
  priorEventId: string | null
  syntheticFixtureId: string | null
  observedSha256: string | null
  contractVersion: string
}

const SHA256_HEX = /^[0-9a-f]{64}$/
const isEventCode = (value: string): value is TransportEventCode => (transportEventCodes as readonly string[]).includes(value)
const inList = (list: readonly string[], value: string | null) => value !== null && list.includes(value)

// The exact reason shape of each event (implementation choice 7).
function reasonFits(eventCode: TransportEventCode, reasonCode: string | null): boolean {
  switch (eventCode) {
    case 'ABANDON_BEFORE_START':
      return inList(abandonReasons, reasonCode)
    case 'REFER_TO_A9_8':
      return inList(referReasons, reasonCode)
    default:
      return reasonCode === null
  }
}

// The fixture fields are set on RECORD_SYNTHETIC_OBSERVATION only, and NULL on every other event.
function fixtureFieldsFit(eventCode: TransportEventCode, fixtureId: string | null, observedSha256: string | null): boolean {
  if (eventCode !== 'RECORD_SYNTHETIC_OBSERVATION') return fixtureId === null && observedSha256 === null
  return inList(syntheticFixtureIds, fixtureId) && observedSha256 !== null && SHA256_HEX.test(observedSha256)
}

// §03 legal transition graph — the next state of one event from `state` (null = no event yet), or null when the edge is
// not in the graph. Every terminal state admits nothing.
export function nextAttemptState(state: AttemptState | null, eventCode: TransportEventCode): AttemptState | null {
  switch (eventCode) {
    case 'CREATE_ATTEMPT':
      return state === null ? 'PREPARED' : null
    case 'BEGIN_INVOCATION':
      return state === 'PREPARED' ? 'INVOCATION_UNKNOWN' : null
    case 'ABANDON_BEFORE_START':
      return state === 'PREPARED' ? 'ABANDONED_PRE_START' : null
    case 'RECORD_SYNTHETIC_OBSERVATION':
      return state === 'INVOCATION_UNKNOWN' ? 'SYNTHETIC_OBSERVED' : null
    case 'REFER_TO_A9_8':
      return state === 'INVOCATION_UNKNOWN' ? 'REFERRED_UNRESOLVED' : null
  }
}

export function reduceTransportAttempt(events: readonly ReducibleTransportEvent[]): ReducedAttempt {
  if (events.length === 0) return { ok: false, reason: 'EMPTY' }
  let state: AttemptState | null = null
  for (const [index, event] of events.entries()) {
    if (event.sequence !== index + 1) return { ok: false, reason: 'GAP' }
    if (event.contractVersion !== TRANSPORT_CONTRACT || !isEventCode(event.eventCode)) return { ok: false, reason: 'UNKNOWN_EVENT' }
    const expectedPrior = index === 0 ? null : events[index - 1].id
    if (event.priorEventId !== expectedPrior) return { ok: false, reason: 'PREDECESSOR' }
    if (!reasonFits(event.eventCode, event.reasonCode)) return { ok: false, reason: 'REASON' }
    if (!fixtureFieldsFit(event.eventCode, event.syntheticFixtureId, event.observedSha256)) return { ok: false, reason: 'FIXTURE_FIELDS' }
    const next = nextAttemptState(state, event.eventCode)
    if (next === null) return { ok: false, reason: 'ILLEGAL_TRANSITION' }
    state = next
  }
  const latest = events[events.length - 1]
  return {
    ok: true,
    state: state as AttemptState,
    reasonCode: latest.reasonCode,
    syntheticFixtureId: latest.syntheticFixtureId,
    observedSha256: latest.observedSha256,
    lastEventId: latest.id,
    lastSequence: latest.sequence,
  }
}

// Whether a requested event is a legal next step of a reduced attempt (the service's own check before the SQL
// transition guard re-checks it).
export function admitsAttemptEvent(reduced: Extract<ReducedAttempt, { ok: true }>, eventCode: TransportEventCode): boolean {
  return nextAttemptState(reduced.state, eventCode) !== null
}
