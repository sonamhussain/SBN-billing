import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { admitsAttemptEvent, nextAttemptState, reduceTransportAttempt, type ReducibleTransportEvent } from './transport.reducer.ts'
import { FOREIGN_CORRELATION_ID, SyntheticInvocationAborted, observedDigestOf, syntheticPort, transportPortFor } from './transport.synthetic.ts'
import { TRANSPORT_CONTRACT, attemptStates, transportEventCodes, type AttemptState, type TransportEventCode } from './transport.types.ts'

// A9.6 §02, §03 — the pure reducer (T061–T069) and the in-process synthetic port: synthetic identifiers only, no
// database, no network.

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const DIGEST = 'a'.repeat(64)

type Step = [string, string | null] | [string, string | null, string | null, string | null]

function history(...steps: Step[]): ReducibleTransportEvent[] {
  return steps.map(([eventCode, reasonCode, fixtureId = null, observed = null], index) => ({
    id: id(index + 1),
    sequence: index + 1,
    eventCode,
    reasonCode,
    priorEventId: index === 0 ? null : id(index),
    syntheticFixtureId: fixtureId,
    observedSha256: observed,
    contractVersion: TRANSPORT_CONTRACT,
  }))
}

const CREATE: Step = ['CREATE_ATTEMPT', null]
const BEGIN: Step = ['BEGIN_INVOCATION', null]
const OBSERVE: Step = ['RECORD_SYNTHETIC_OBSERVATION', null, 'SYN-OBSERVED-1', DIGEST]

test('T061 a history with no event is not PREPARED: it is refused', () => {
  assert.deepEqual(reduceTransportAttempt([]), { ok: false, reason: 'EMPTY' })
})

test('T062 CREATE_ATTEMPT yields PREPARED', () => {
  assert.deepEqual(reduceTransportAttempt(history(CREATE)), { ok: true, state: 'PREPARED', reasonCode: null, syntheticFixtureId: null, observedSha256: null, lastEventId: id(1), lastSequence: 1 })
})

test('T063 BEGIN_INVOCATION yields INVOCATION_UNKNOWN', () => {
  const reduced = reduceTransportAttempt(history(CREATE, BEGIN))
  assert.ok(reduced.ok)
  assert.equal(reduced.state, 'INVOCATION_UNKNOWN')
  assert.equal(reduced.lastSequence, 2)
})

test('T064 a synthetic observation yields the terminal SYNTHETIC_OBSERVED, with its fixture and digest', () => {
  const reduced = reduceTransportAttempt(history(CREATE, BEGIN, OBSERVE))
  assert.ok(reduced.ok)
  assert.equal(reduced.state, 'SYNTHETIC_OBSERVED')
  assert.equal(reduced.syntheticFixtureId, 'SYN-OBSERVED-1')
  assert.equal(reduced.observedSha256, DIGEST)
})

test('T065 ABANDON_BEFORE_START is legal only before BEGIN', () => {
  for (const reason of ['REQUEST_WITHDRAWN', 'OWNER_STATE_CHANGED', 'GOVERNANCE_DIRECTION']) {
    const reduced = reduceTransportAttempt(history(CREATE, ['ABANDON_BEFORE_START', reason]))
    assert.ok(reduced.ok)
    assert.equal(reduced.state, 'ABANDONED_PRE_START')
    assert.equal(reduced.reasonCode, reason)
  }
  assert.deepEqual(reduceTransportAttempt(history(CREATE, BEGIN, ['ABANDON_BEFORE_START', 'REQUEST_WITHDRAWN'])), { ok: false, reason: 'ILLEGAL_TRANSITION' })
})

test('T066 REFER_TO_A9_8 is legal only after BEGIN', () => {
  for (const reason of ['SYNTHETIC_TIMEOUT', 'CORRELATION_MISMATCH', 'OUTCOME_NOT_RECORDED']) {
    const reduced = reduceTransportAttempt(history(CREATE, BEGIN, ['REFER_TO_A9_8', reason]))
    assert.ok(reduced.ok)
    assert.equal(reduced.state, 'REFERRED_UNRESOLVED')
  }
  assert.deepEqual(reduceTransportAttempt(history(CREATE, ['REFER_TO_A9_8', 'SYNTHETIC_TIMEOUT'])), { ok: false, reason: 'ILLEGAL_TRANSITION' })
})

test('T067 a terminal history cannot reopen: every event after a terminal state is refused', () => {
  const terminals: Step[][] = [[CREATE, BEGIN, OBSERVE], [CREATE, ['ABANDON_BEFORE_START', 'REQUEST_WITHDRAWN']], [CREATE, BEGIN, ['REFER_TO_A9_8', 'SYNTHETIC_TIMEOUT']]]
  const followers: Step[] = [CREATE, BEGIN, OBSERVE, ['ABANDON_BEFORE_START', 'REQUEST_WITHDRAWN'], ['REFER_TO_A9_8', 'SYNTHETIC_TIMEOUT']]
  for (const terminal of terminals) {
    for (const follower of followers) assert.deepEqual(reduceTransportAttempt(history(...terminal, follower)), { ok: false, reason: 'ILLEGAL_TRANSITION' })
  }
})

test('T068 an unknown event code or contract fails closed', () => {
  assert.deepEqual(reduceTransportAttempt(history(CREATE, ['SEND', null])), { ok: false, reason: 'UNKNOWN_EVENT' })
  assert.deepEqual(reduceTransportAttempt(history(CREATE, ['RETRY', null])), { ok: false, reason: 'UNKNOWN_EVENT' })
  assert.deepEqual(reduceTransportAttempt(history(['create_attempt', null])), { ok: false, reason: 'UNKNOWN_EVENT' })
  const foreign = history(CREATE).map((event) => ({ ...event, contractVersion: 'A9-OUTBOX-INTENT-1' }))
  assert.deepEqual(reduceTransportAttempt(foreign), { ok: false, reason: 'UNKNOWN_EVENT' })
})

test('T069 the reducer gives the identical answer on 1000 replays of every legal history', () => {
  const legal = [[CREATE], [CREATE, BEGIN], [CREATE, BEGIN, OBSERVE], [CREATE, ['ABANDON_BEFORE_START', 'OWNER_STATE_CHANGED']], [CREATE, BEGIN, ['REFER_TO_A9_8', 'CORRELATION_MISMATCH']]] as Step[][]
  for (const steps of legal) {
    const first = JSON.stringify(reduceTransportAttempt(history(...steps)))
    for (let i = 0; i < 1000; i += 1) assert.equal(JSON.stringify(reduceTransportAttempt(history(...steps))), first)
  }
})

test('a gap, a repeat or a wrong predecessor is refused', () => {
  const gap = history(CREATE, BEGIN)
  gap[1] = { ...gap[1], sequence: 3 }
  assert.deepEqual(reduceTransportAttempt(gap), { ok: false, reason: 'GAP' })
  const repeat = history(CREATE, BEGIN)
  repeat[1] = { ...repeat[1], sequence: 1 }
  assert.deepEqual(reduceTransportAttempt(repeat), { ok: false, reason: 'GAP' })
  const wrongPrior = history(CREATE, BEGIN)
  wrongPrior[1] = { ...wrongPrior[1], priorEventId: id(9) }
  assert.deepEqual(reduceTransportAttempt(wrongPrior), { ok: false, reason: 'PREDECESSOR' })
  const firstWithPrior = history(CREATE)
  firstWithPrior[0] = { ...firstWithPrior[0], priorEventId: id(9) }
  assert.deepEqual(reduceTransportAttempt(firstWithPrior), { ok: false, reason: 'PREDECESSOR' })
})

test('a second CREATE_ATTEMPT is refused', () => {
  assert.deepEqual(reduceTransportAttempt(history(CREATE, CREATE)), { ok: false, reason: 'ILLEGAL_TRANSITION' })
})

test('reasons are exact: none where none is allowed, one of the list where one is required', () => {
  assert.deepEqual(reduceTransportAttempt(history(['CREATE_ATTEMPT', 'REQUEST_WITHDRAWN'])), { ok: false, reason: 'REASON' })
  assert.deepEqual(reduceTransportAttempt(history(CREATE, ['BEGIN_INVOCATION', 'SYNTHETIC_TIMEOUT'])), { ok: false, reason: 'REASON' })
  assert.deepEqual(reduceTransportAttempt(history(CREATE, ['ABANDON_BEFORE_START', null])), { ok: false, reason: 'REASON' })
  assert.deepEqual(reduceTransportAttempt(history(CREATE, ['ABANDON_BEFORE_START', 'SYNTHETIC_TIMEOUT'])), { ok: false, reason: 'REASON' })
  assert.deepEqual(reduceTransportAttempt(history(CREATE, BEGIN, ['REFER_TO_A9_8', 'request_withdrawn'])), { ok: false, reason: 'REASON' })
})

test('fixture fields are set on the observation only, with a known fixture and a SHA-256 digest', () => {
  assert.deepEqual(reduceTransportAttempt(history(['CREATE_ATTEMPT', null, 'SYN-OBSERVED-1', null])), { ok: false, reason: 'FIXTURE_FIELDS' })
  assert.deepEqual(reduceTransportAttempt(history(CREATE, ['BEGIN_INVOCATION', null, null, DIGEST])), { ok: false, reason: 'FIXTURE_FIELDS' })
  assert.deepEqual(reduceTransportAttempt(history(CREATE, BEGIN, ['RECORD_SYNTHETIC_OBSERVATION', null, null, DIGEST])), { ok: false, reason: 'FIXTURE_FIELDS' })
  assert.deepEqual(reduceTransportAttempt(history(CREATE, BEGIN, ['RECORD_SYNTHETIC_OBSERVATION', null, 'SYN-LIVE-1', DIGEST])), { ok: false, reason: 'FIXTURE_FIELDS' })
  assert.deepEqual(reduceTransportAttempt(history(CREATE, BEGIN, ['RECORD_SYNTHETIC_OBSERVATION', null, 'SYN-OBSERVED-1', 'A'.repeat(64)])), { ok: false, reason: 'FIXTURE_FIELDS' })
})

test('the transition graph is exactly the package table', () => {
  const graph: Record<string, Partial<Record<TransportEventCode, AttemptState>>> = {
    none: { CREATE_ATTEMPT: 'PREPARED' },
    PREPARED: { BEGIN_INVOCATION: 'INVOCATION_UNKNOWN', ABANDON_BEFORE_START: 'ABANDONED_PRE_START' },
    INVOCATION_UNKNOWN: { RECORD_SYNTHETIC_OBSERVATION: 'SYNTHETIC_OBSERVED', REFER_TO_A9_8: 'REFERRED_UNRESOLVED' },
    SYNTHETIC_OBSERVED: {},
    ABANDONED_PRE_START: {},
    REFERRED_UNRESOLVED: {},
  }
  for (const from of ['none', ...attemptStates]) {
    for (const code of transportEventCodes) {
      assert.equal(nextAttemptState(from === 'none' ? null : (from as AttemptState), code), graph[from][code] ?? null, `${from} + ${code}`)
    }
  }
  const prepared = reduceTransportAttempt(history(CREATE))
  assert.ok(prepared.ok)
  assert.equal(admitsAttemptEvent(prepared, 'BEGIN_INVOCATION'), true)
  assert.equal(admitsAttemptEvent(prepared, 'RECORD_SYNTHETIC_OBSERVATION'), false)
})

// ---- the in-process synthetic port ---------------------------------------------------------------------------------

const bytes = new TextEncoder().encode('{"synthetic":true}')
const context = (fixtureId: 'SYN-OBSERVED-1' | 'SYN-TIMEOUT-1' | 'SYN-WRONG-CORRELATION-1' | 'SYN-ABORT-AFTER-BEGIN-1') => ({
  attemptId: id(42),
  submissionId: id(43),
  preparedBytesSha256: createHash('sha256').update(bytes).digest('hex'),
  preparedBytesLength: bytes.byteLength,
  fixtureId,
})

test('the observed fixture answers with the attempt as correlation and a reproducible digest', async () => {
  const answer = await syntheticPort.invokeSynthetic(bytes, context('SYN-OBSERVED-1'))
  assert.deepEqual(answer, { kind: 'SYNTHETIC_OBSERVED', fixtureId: 'SYN-OBSERVED-1', correlationId: id(42), digest: observedDigestOf(context('SYN-OBSERVED-1')) })
  assert.match(observedDigestOf(context('SYN-OBSERVED-1')), /^[0-9a-f]{64}$/)
  assert.deepEqual(await syntheticPort.invokeSynthetic(bytes, context('SYN-OBSERVED-1')), answer)
})

test('the wrong-correlation fixture names another correlation; the timeout fixture is an unknown outcome', async () => {
  const wrong = await syntheticPort.invokeSynthetic(bytes, context('SYN-WRONG-CORRELATION-1'))
  assert.equal(wrong.kind, 'SYNTHETIC_OBSERVED')
  assert.equal(wrong.kind === 'SYNTHETIC_OBSERVED' && wrong.correlationId, FOREIGN_CORRELATION_ID)
  assert.deepEqual(await syntheticPort.invokeSynthetic(bytes, context('SYN-TIMEOUT-1')), { kind: 'OUTCOME_UNKNOWN' })
})

test('the abort fixture does not return', async () => {
  await assert.rejects(syntheticPort.invokeSynthetic(bytes, context('SYN-ABORT-AFTER-BEGIN-1')), SyntheticInvocationAborted)
})

test('T048 bytes that are not exactly the pinned ones are refused locally', async () => {
  assert.deepEqual(await syntheticPort.invokeSynthetic(new TextEncoder().encode('{"synthetic":false}'), context('SYN-OBSERVED-1')), { kind: 'LOCAL_REFUSAL', reason: 'VALIDATION' })
  assert.deepEqual(await syntheticPort.invokeSynthetic(bytes.slice(1), context('SYN-OBSERVED-1')), { kind: 'LOCAL_REFUSAL', reason: 'VALIDATION' })
  assert.deepEqual(await syntheticPort.invokeSynthetic('not bytes' as unknown as Uint8Array, context('SYN-OBSERVED-1')), { kind: 'LOCAL_REFUSAL', reason: 'VALIDATION' })
})

test('T101 the only registered port is CONTROLLED_SYNTHETIC / SYNTHETIC', () => {
  assert.equal(transportPortFor('CONTROLLED_SYNTHETIC', 'SYNTHETIC'), syntheticPort)
  for (const [route, environment] of [['DUBAI_DHPO_ECLAIMLINK', 'SANDBOX'], ['DUBAI_DHPO_ECLAIMLINK', 'PRODUCTION'], ['CONTROLLED_SYNTHETIC', 'PRODUCTION'], ['CONTROLLED_SYNTHETIC', 'synthetic']]) {
    assert.equal(transportPortFor(route, environment), null)
  }
  assert.deepEqual(Object.keys(syntheticPort).sort(), ['contractVersion', 'invokeSynthetic'])
})
