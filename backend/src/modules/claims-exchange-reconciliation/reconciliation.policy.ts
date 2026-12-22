// A9.8 §02 and C1 — the pure classification of an attempt's BOUND evidence and the pure case admission. Both are
// independent of arrival order. Nothing here concludes NOT_SENT, DELIVERED, RECEIVED, ACCEPTED, DENIED or PAID.

import type { InboundSignal } from '../claims-exchange-inbound/inbound.types.ts'
import type { AttemptState } from '../claims-exchange-transport/transport.types.ts'
import type { EvidenceCategory, EvidenceCounts, OpenReason } from './reconciliation.types.ts'

// The closed A9.7 signal set, exhaustive by type: a new A9.7 signal does not compile until it is judged here.
const SIGNAL_KIND: Readonly<Record<InboundSignal, 'KNOWN' | 'UNMAPPED'>> = {
  RECEIPT_OBSERVED: 'KNOWN',
  FORMAT_REJECTION_OBSERVED: 'KNOWN',
  BUSINESS_REJECTION_OBSERVED: 'KNOWN',
  PROCESSING_PENDING_OBSERVED: 'KNOWN',
  UNMAPPED_SIGNAL: 'UNMAPPED',
}

export const isSignal = (value: unknown): value is InboundSignal => typeof value === 'string' && Object.hasOwn(SIGNAL_KIND, value)

export type Classified = EvidenceCounts & { evidenceCategory: EvidenceCategory }

export function classifyEvidence(signals: readonly InboundSignal[]): Classified {
  const known = signals.filter((signal) => SIGNAL_KIND[signal] === 'KNOWN')
  const counts = { boundSignalCount: signals.length, knownSignalCount: known.length, unmappedBoundCount: signals.length - known.length }
  if (counts.boundSignalCount === 0) return { ...counts, evidenceCategory: 'NO_BOUND_SIGNAL' }
  if (counts.knownSignalCount === 0) return { ...counts, evidenceCategory: 'UNMAPPED_BOUND_ONLY' }
  if (counts.knownSignalCount === 1) return { ...counts, evidenceCategory: 'ONE_BOUND_SIGNAL' }
  return { ...counts, evidenceCategory: new Set(known).size === 1 ? 'MULTIPLE_BOUND_SIGNALS' : 'MIXED_BOUND_SIGNALS' }
}

// D02 — the reason a case may open, derived by the server only, or null when the attempt is not uncertain. An unmapped
// signal alone never opens a case.
export function openReasonOf(state: AttemptState, category: EvidenceCategory): OpenReason | null {
  switch (state) {
    case 'INVOCATION_UNKNOWN':
      return 'INVOCATION_UNKNOWN'
    case 'REFERRED_UNRESOLVED':
      return 'REFERRED_UNRESOLVED'
    case 'SYNTHETIC_OBSERVED':
      return category === 'MIXED_BOUND_SIGNALS' ? 'MIXED_SYNTHETIC_SIGNALS' : null
    case 'PREPARED':
    case 'ABANDONED_PRE_START':
      return null
  }
}
