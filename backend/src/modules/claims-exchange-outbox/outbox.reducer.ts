import {
  OUTBOX_CONTRACT,
  cancelReasons,
  humanHoldReasons,
  outboxEventCodes,
  systemHoldReasons,
  type HoldKind,
  type OutboxDisposition,
  type OutboxEventCode,
  type ReducedIntent,
} from './outbox.types.ts'

// A9.5 §2.2, D6 — the one pure outbox reducer. Input: the immutable events of ONE intent in ascending sequence. It
// folds them through the A9-OUTBOX-INTENT-1 transition table and returns the derived disposition and hold kind, or
// refuses a history it cannot trust: no events, a gap or repeat in 1..N, a predecessor that is not exactly the previous
// event, an unknown code or contract, a reason that breaks the event shape, or an illegal edge. The registered
// disposition is fixed by the REGISTER_INTENT event alone (NULL reason = registered STAGED; a system reason = registered
// HELD with hold kind SYSTEM); the hold kind follows from the latest hold event. Nothing here reads a clock, the
// environment or the database, and nothing selects by identifier or time.

export type ReducibleOutboxEvent = {
  id: string
  sequence: number
  eventCode: string
  reasonCode: string | null
  priorEventId: string | null
  contractVersion: string
}

const isEventCode = (value: string): value is OutboxEventCode => (outboxEventCodes as readonly string[]).includes(value)
const inList = (list: readonly string[], value: string | null) => value !== null && list.includes(value)

// The exact reason shape of each event (D2).
function reasonFits(eventCode: OutboxEventCode, reasonCode: string | null): boolean {
  switch (eventCode) {
    case 'REGISTER_INTENT':
      return reasonCode === null || inList(systemHoldReasons, reasonCode)
    case 'PLACE_INTERNAL_HOLD':
      return inList(humanHoldReasons, reasonCode)
    case 'CLEAR_INTERNAL_HOLD':
      return reasonCode === null
    case 'CANCEL_INTENT':
      return inList(cancelReasons, reasonCode)
  }
}

type State = { disposition: OutboxDisposition; holdKind: HoldKind | null; holdReason: string | null }

// D6 — the next state of one event from `state`, or null when the edge is not in the table. `registeredStaged` is
// whether the REGISTER_INTENT carried no reason.
export function nextOutboxState(state: State, eventCode: Exclude<OutboxEventCode, 'REGISTER_INTENT'>, reasonCode: string | null, registeredStaged: boolean): State | null {
  if (state.disposition === 'CANCELLED') return null
  switch (eventCode) {
    case 'PLACE_INTERNAL_HOLD':
      return state.disposition === 'STAGED_SYNTHETIC' ? { disposition: 'HELD', holdKind: 'HUMAN', holdReason: reasonCode } : null
    case 'CLEAR_INTERNAL_HOLD':
      return state.disposition === 'HELD' && state.holdKind === 'HUMAN' && registeredStaged ? { disposition: 'STAGED_SYNTHETIC', holdKind: null, holdReason: null } : null
    case 'CANCEL_INTENT':
      return { disposition: 'CANCELLED', holdKind: null, holdReason: null }
  }
}

export function reduceOutboxIntent(events: readonly ReducibleOutboxEvent[]): ReducedIntent {
  if (events.length === 0) return { ok: false, reason: 'EMPTY' }
  let state: State | null = null
  let registeredStaged = false
  for (const [index, event] of events.entries()) {
    if (event.sequence !== index + 1) return { ok: false, reason: 'GAP' }
    if (event.contractVersion !== OUTBOX_CONTRACT || !isEventCode(event.eventCode)) return { ok: false, reason: 'UNKNOWN_EVENT' }
    const expectedPrior = index === 0 ? null : events[index - 1].id
    if (event.priorEventId !== expectedPrior) return { ok: false, reason: 'PREDECESSOR' }
    if (!reasonFits(event.eventCode, event.reasonCode)) return { ok: false, reason: 'REASON' }
    if (event.eventCode === 'REGISTER_INTENT') {
      if (index !== 0) return { ok: false, reason: 'ILLEGAL_TRANSITION' }
      registeredStaged = event.reasonCode === null
      state = registeredStaged ? { disposition: 'STAGED_SYNTHETIC', holdKind: null, holdReason: null } : { disposition: 'HELD', holdKind: 'SYSTEM', holdReason: event.reasonCode }
      continue
    }
    if (state === null) return { ok: false, reason: 'ILLEGAL_TRANSITION' }
    const next = nextOutboxState(state, event.eventCode, event.reasonCode, registeredStaged)
    if (next === null) return { ok: false, reason: 'ILLEGAL_TRANSITION' }
    state = next
  }
  if (state === null) return { ok: false, reason: 'ILLEGAL_TRANSITION' }
  const latest = events[events.length - 1]
  return {
    ok: true,
    registeredDisposition: registeredStaged ? 'STAGED_SYNTHETIC' : 'HELD',
    disposition: state.disposition,
    holdKind: state.holdKind,
    holdReason: state.holdReason,
    latestEventId: latest.id,
    lastSequence: latest.sequence,
  }
}

// D6 — whether a requested event is a legal next step of a reduced intent (the service's own check before the SQL
// transition guard re-checks it).
export function admitsEvent(reduced: Extract<ReducedIntent, { ok: true }>, eventCode: Exclude<OutboxEventCode, 'REGISTER_INTENT'>, reasonCode: string | null): boolean {
  const state: State = { disposition: reduced.disposition, holdKind: reduced.holdKind, holdReason: reduced.holdReason }
  return nextOutboxState(state, eventCode, reasonCode, reduced.registeredDisposition === 'STAGED_SYNTHETIC') !== null
}
