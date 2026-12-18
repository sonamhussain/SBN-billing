// A9.7 §04 + Q1 — the pure normalizer. Correlation and signal are independent facts:
//
//   BOUND + known code   → the mapped signal, signalReason null
//   BOUND + unknown code → UNMAPPED_SIGNAL, signalReason UNMAPPED_CODE (never success, never denial)
//   QUARANTINED          → UNMAPPED_SIGNAL, signalReason null; the source code is kept exactly as sent
//   malformed fixture    → QUARANTINED / MALFORMED_FIXTURE, no source code, no assumed attempt association
//
// The same input always yields the same classification (T050). The SQL CHECKs enforce the same matrix (T057).

import type { CorrelationDecision } from './inbound.correlation.ts'
import { SIGNAL_MAP, type Classification, type InboundSignal, type ParsedFixture, type SignalReason } from './inbound.types.ts'

export function normalizeSignal(code: string): { signal: InboundSignal; signalReason: SignalReason | null } {
  const known = Object.hasOwn(SIGNAL_MAP, code) ? SIGNAL_MAP[code] : undefined
  return known ? { signal: known, signalReason: null } : { signal: 'UNMAPPED_SIGNAL', signalReason: 'UNMAPPED_CODE' }
}

export function classifyMalformed(): Classification {
  return {
    correlation: 'QUARANTINED',
    matchedAttemptId: null,
    normalizedSignal: 'UNMAPPED_SIGNAL',
    signalReason: null,
    quarantineReason: 'MALFORMED_FIXTURE',
    sourceSignalCode: null,
  }
}

// An intact fixture and a (non-integrity) correlation decision → the one normalization.
export function classify(fixture: ParsedFixture, decision: Exclude<CorrelationDecision, { kind: 'INTEGRITY' }>): Classification {
  if (decision.kind === 'QUARANTINED') {
    return {
      correlation: 'QUARANTINED',
      matchedAttemptId: null,
      normalizedSignal: 'UNMAPPED_SIGNAL',
      signalReason: null,
      quarantineReason: decision.reason,
      sourceSignalCode: fixture.signalCode,
    }
  }
  const { signal, signalReason } = normalizeSignal(fixture.signalCode)
  return {
    correlation: 'BOUND',
    matchedAttemptId: decision.attemptId,
    normalizedSignal: signal,
    signalReason,
    quarantineReason: null,
    sourceSignalCode: fixture.signalCode,
  }
}
