// A9.7 §05 — the pure correlation decision, from A9.6's own transaction-aware reader answer only. Never from patient,
// payer, amount, encounter date or "latest attempt" (T040). The answer never changes the attempt.
//
//   reader NOT_FOUND                                   → QUARANTINED / ATTEMPT_NOT_FOUND
//   attempt of another organization (R2)               → QUARANTINED / ATTEMPT_NOT_FOUND (indistinguishable, T033)
//   same organization, other facility (R2)             → QUARANTINED / SCOPE_MISMATCH (T034)
//   attempt without a committed BEGIN_INVOCATION       → QUARANTINED / ATTEMPT_NOT_BEGUN (T035)
//   BEGIN recorded (INVOCATION_UNKNOWN, SYNTHETIC_OBSERVED, REFERRED_UNRESOLVED) → BOUND (T036–T038)
//   reader INTEGRITY, or a state that contradicts its own events (R1)      → INTEGRITY: 409, nothing written (T039)

import { TRANSPORT_CONTRACT, type AttemptView, type TransportResult } from '../claims-exchange-transport/transport.types.ts'
import type { IngestScope, QuarantineReason } from './inbound.types.ts'

export type CorrelationDecision = { kind: 'BOUND'; attemptId: string } | { kind: 'QUARANTINED'; reason: QuarantineReason } | { kind: 'INTEGRITY' }

const BEGUN_STATES: readonly string[] = ['INVOCATION_UNKNOWN', 'SYNTHETIC_OBSERVED', 'REFERRED_UNRESOLVED']
const NOT_BEGUN_STATES: readonly string[] = ['PREPARED', 'ABANDONED_PRE_START']

// R1 — one integrity judgment of an attempt as A9.6's reader returned it, shared by ingestion and every read, so an
// inconsistent history is refused identically everywhere: the A9.6 contract, a known state, and a state that agrees with
// its own events (a begun state has exactly one BEGIN_INVOCATION, a not-begun state none).
export function attemptHistoryHolds(attempt: AttemptView): boolean {
  if (attempt.contractVersion !== TRANSPORT_CONTRACT) return false
  const begins = attempt.events.filter((e) => e.eventCode === 'BEGIN_INVOCATION').length
  const begun = BEGUN_STATES.includes(attempt.state)
  if (!begun && !NOT_BEGUN_STATES.includes(attempt.state)) return false
  return begun ? begins === 1 : begins === 0
}

// The read-side answer for one attempt: present and consistent, missing, or inconsistent. Every A9.6 refusal other than
// NOT_FOUND is INTEGRITY (fail closed), so no refusal is ever reported as an empty list.
export function judgeAttemptRead(read: TransportResult<AttemptView>): 'OK' | 'NOT_FOUND' | 'INTEGRITY' {
  if (!read.ok) return read.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'INTEGRITY'
  return attemptHistoryHolds(read.value) ? 'OK' : 'INTEGRITY'
}

export function correlate(scope: IngestScope, read: TransportResult<AttemptView>): CorrelationDecision {
  if (!read.ok) return read.code === 'NOT_FOUND' ? { kind: 'QUARANTINED', reason: 'ATTEMPT_NOT_FOUND' } : { kind: 'INTEGRITY' }
  const attempt = read.value
  // R2 — the organization is judged first, so a foreign attempt reveals nothing about its facility, state or history.
  if (attempt.organizationId !== scope.organizationId) return { kind: 'QUARANTINED', reason: 'ATTEMPT_NOT_FOUND' }
  if (!attemptHistoryHolds(attempt)) return { kind: 'INTEGRITY' } // R1: nothing written
  if (attempt.facilityId !== scope.facilityId) return { kind: 'QUARANTINED', reason: 'SCOPE_MISMATCH' }
  if (!BEGUN_STATES.includes(attempt.state)) return { kind: 'QUARANTINED', reason: 'ATTEMPT_NOT_BEGUN' }
  return { kind: 'BOUND', attemptId: attempt.attemptId }
}
