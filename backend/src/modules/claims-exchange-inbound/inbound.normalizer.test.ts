import { test } from 'node:test'
import assert from 'node:assert/strict'
import { correlate, judgeAttemptRead } from './inbound.correlation.ts'
import { classify, classifyMalformed, normalizeSignal } from './inbound.normalizer.ts'
import type { AttemptView, TransportEventView, TransportResult } from '../claims-exchange-transport/transport.types.ts'
import type { ParsedFixture } from './inbound.types.ts'

// A9.7 — the pure normalizer and correlation matrix (T031–T039, T041–T050; Q1; R1–R2). Synthetic values only.

const ORG = '11111111-1111-4111-8111-111111111111'
const OTHER_ORG = '22222222-2222-4222-8222-222222222222'
const FAC = '33333333-3333-4333-8333-333333333333'
const OTHER_FAC = '44444444-4444-4444-8444-444444444444'
const ATTEMPT = '0f8fad5b-d9cb-469f-a165-70867728950e'
const scope = { organizationId: ORG, facilityId: FAC, actorUserId: ORG, actorMembershipId: FAC }

const event = (eventCode: TransportEventView['eventCode']): TransportEventView =>
  ({ eventId: crypto.randomUUID(), sequence: 1, eventCode, reasonCode: null, priorEventId: null, syntheticFixtureId: null, observedSha256: null, actorUserId: ORG, recordedAt: '2026-12-18T00:00:00.000Z' })
const view = (state: AttemptView['state'], codes: TransportEventView['eventCode'][], over: Partial<AttemptView> = {}): TransportResult<AttemptView> =>
  ({ ok: true, value: { contractVersion: 'A9-TRANSPORT-ATTEMPT-1', attemptId: ATTEMPT, organizationId: ORG, facilityId: FAC, state, events: codes.map(event), ...over } as AttemptView })
const fixture = (signalCode: string): ParsedFixture => ({ contract: 'SBN-SYN-ACK-1', attemptId: ATTEMPT, signalCode, marker: 'CASE-001' })

test('T041–T044 each local code maps to exactly one signal', () => {
  assert.deepEqual(normalizeSignal('SYN_ACK_RECEIPT'), { signal: 'RECEIPT_OBSERVED', signalReason: null })
  assert.deepEqual(normalizeSignal('SYN_REJECT_FORMAT'), { signal: 'FORMAT_REJECTION_OBSERVED', signalReason: null })
  assert.deepEqual(normalizeSignal('SYN_REJECT_BUSINESS'), { signal: 'BUSINESS_REJECTION_OBSERVED', signalReason: null })
  assert.deepEqual(normalizeSignal('SYN_STATUS_PENDING'), { signal: 'PROCESSING_PENDING_OBSERVED', signalReason: null })
})

test('T045 an unknown code is UNMAPPED_SIGNAL with UNMAPPED_CODE, never success', () => {
  for (const c of ['SYN_FUTURE_STATUS', 'ACCEPTED', 'PAID', 'constructor', 'toString', '__proto__']) {
    assert.deepEqual(normalizeSignal(c), { signal: 'UNMAPPED_SIGNAL', signalReason: 'UNMAPPED_CODE' })
  }
})

test('T031/T036–T038 BOUND for every begun state, without touching the attempt', () => {
  for (const [state, codes] of [
    ['INVOCATION_UNKNOWN', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']],
    ['SYNTHETIC_OBSERVED', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'RECORD_SYNTHETIC_OBSERVATION']],
    ['REFERRED_UNRESOLVED', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'REFER_TO_A9_8']],
  ] as const) {
    const read = view(state, [...codes])
    const before = JSON.stringify(read)
    assert.deepEqual(correlate(scope, read), { kind: 'BOUND', attemptId: ATTEMPT })
    assert.equal(JSON.stringify(read), before)
  }
})

test('T032/T033 unknown and foreign-organization attempts give the same ATTEMPT_NOT_FOUND', () => {
  const unknown = correlate(scope, { ok: false, code: 'NOT_FOUND', message: 'resource not found' })
  const foreign = correlate(scope, view('INVOCATION_UNKNOWN', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION'], { organizationId: OTHER_ORG, facilityId: OTHER_FAC }))
  const foreignNotBegun = correlate(scope, view('PREPARED', ['CREATE_ATTEMPT'], { organizationId: OTHER_ORG }))
  assert.deepEqual(unknown, { kind: 'QUARANTINED', reason: 'ATTEMPT_NOT_FOUND' })
  assert.deepEqual(foreign, unknown)
  assert.deepEqual(foreignNotBegun, unknown)
})

test('T034 same organization, other facility → SCOPE_MISMATCH', () => {
  assert.deepEqual(correlate(scope, view('INVOCATION_UNKNOWN', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION'], { facilityId: OTHER_FAC })), { kind: 'QUARANTINED', reason: 'SCOPE_MISMATCH' })
})

test('T035 PREPARED or ABANDONED without BEGIN → ATTEMPT_NOT_BEGUN', () => {
  assert.deepEqual(correlate(scope, view('PREPARED', ['CREATE_ATTEMPT'])), { kind: 'QUARANTINED', reason: 'ATTEMPT_NOT_BEGUN' })
  assert.deepEqual(correlate(scope, view('ABANDONED_PRE_START', ['CREATE_ATTEMPT', 'ABANDON_BEFORE_START'])), { kind: 'QUARANTINED', reason: 'ATTEMPT_NOT_BEGUN' })
})

test('T039/R1 inconsistent A9.6 history is an integrity refusal, never a guessed binding', () => {
  assert.deepEqual(correlate(scope, { ok: false, code: 'CLAIMS_TRANSPORT_INTEGRITY', message: 'x' }), { kind: 'INTEGRITY' })
  assert.deepEqual(correlate(scope, view('INVOCATION_UNKNOWN', ['CREATE_ATTEMPT'])), { kind: 'INTEGRITY' }) // begun state, no BEGIN
  assert.deepEqual(correlate(scope, view('PREPARED', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION'])), { kind: 'INTEGRITY' }) // BEGIN, not-begun state
  assert.deepEqual(correlate(scope, view('INVOCATION_UNKNOWN', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'BEGIN_INVOCATION'])), { kind: 'INTEGRITY' })
  assert.deepEqual(correlate(scope, view('INVOCATION_UNKNOWN', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION'], { contractVersion: 'X' as never })), { kind: 'INTEGRITY' })
  assert.deepEqual(correlate(scope, view('SOMETHING' as never, ['CREATE_ATTEMPT'])), { kind: 'INTEGRITY' })
})

test('T039/R1 the read side judges the attempt exactly as ingestion does', () => {
  // Consistent histories read as OK, begun or not.
  assert.equal(judgeAttemptRead(view('PREPARED', ['CREATE_ATTEMPT'])), 'OK')
  assert.equal(judgeAttemptRead(view('SYNTHETIC_OBSERVED', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'RECORD_SYNTHETIC_OBSERVATION'])), 'OK')
  assert.equal(judgeAttemptRead({ ok: false, code: 'NOT_FOUND', message: 'resource not found' }), 'NOT_FOUND')
  // Every inconsistency that ingestion refuses is refused on read too, never an empty list.
  const inconsistent: TransportResult<AttemptView>[] = [
    { ok: false, code: 'CLAIMS_TRANSPORT_INTEGRITY', message: 'integrity' },
    view('INVOCATION_UNKNOWN', ['CREATE_ATTEMPT']),
    view('PREPARED', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION']),
    view('SYNTHETIC_OBSERVED', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'BEGIN_INVOCATION']),
    view('INVOCATION_UNKNOWN', ['CREATE_ATTEMPT', 'BEGIN_INVOCATION'], { contractVersion: 'A9-TRANSPORT-ATTEMPT-0' as AttemptView['contractVersion'] }),
    view('SETTLED' as AttemptView['state'], ['CREATE_ATTEMPT']),
  ]
  for (const read of inconsistent) {
    assert.equal(judgeAttemptRead(read), 'INTEGRITY')
    if (!read.ok || read.value.organizationId === scope.organizationId) assert.deepEqual(correlate(scope, read), { kind: 'INTEGRITY' })
  }
})

test('Q1 classification matrix', () => {
  assert.deepEqual(classify(fixture('SYN_ACK_RECEIPT'), { kind: 'BOUND', attemptId: ATTEMPT }), {
    correlation: 'BOUND', matchedAttemptId: ATTEMPT, normalizedSignal: 'RECEIPT_OBSERVED', signalReason: null, quarantineReason: null, sourceSignalCode: 'SYN_ACK_RECEIPT',
  })
  assert.deepEqual(classify(fixture('SYN_FUTURE_STATUS'), { kind: 'BOUND', attemptId: ATTEMPT }), {
    correlation: 'BOUND', matchedAttemptId: ATTEMPT, normalizedSignal: 'UNMAPPED_SIGNAL', signalReason: 'UNMAPPED_CODE', quarantineReason: null, sourceSignalCode: 'SYN_FUTURE_STATUS',
  })
  for (const reason of ['ATTEMPT_NOT_FOUND', 'SCOPE_MISMATCH', 'ATTEMPT_NOT_BEGUN'] as const) {
    assert.deepEqual(classify(fixture('SYN_ACK_RECEIPT'), { kind: 'QUARANTINED', reason }), {
      correlation: 'QUARANTINED', matchedAttemptId: null, normalizedSignal: 'UNMAPPED_SIGNAL', signalReason: null, quarantineReason: reason, sourceSignalCode: 'SYN_ACK_RECEIPT',
    })
  }
  assert.deepEqual(classifyMalformed(), {
    correlation: 'QUARANTINED', matchedAttemptId: null, normalizedSignal: 'UNMAPPED_SIGNAL', signalReason: null, quarantineReason: 'MALFORMED_FIXTURE', sourceSignalCode: null,
  })
})

test('T047–T049 no classification carries a payer decision field', () => {
  const c = classify(fixture('SYN_ACK_RECEIPT'), { kind: 'BOUND', attemptId: ATTEMPT })
  assert.deepEqual(Object.keys(c).sort(), ['correlation', 'matchedAttemptId', 'normalizedSignal', 'quarantineReason', 'signalReason', 'sourceSignalCode'])
})

test('T050 the normalizer repeated 1000 times gives identical facts', () => {
  const first = JSON.stringify([classify(fixture('SYN_REJECT_BUSINESS'), { kind: 'BOUND', attemptId: ATTEMPT }), classify(fixture('SYN_X'), { kind: 'BOUND', attemptId: ATTEMPT })])
  for (let i = 0; i < 1000; i++) {
    assert.equal(JSON.stringify([classify(fixture('SYN_REJECT_BUSINESS'), { kind: 'BOUND', attemptId: ATTEMPT }), classify(fixture('SYN_X'), { kind: 'BOUND', attemptId: ATTEMPT })]), first)
  }
})
