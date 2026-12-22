import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { caseEventCodes, closeReasons, holdReasons, openReasons, type CaseEventCode, type CaseState } from './reconciliation.types.ts'
import { nextCaseState, reasonFits, reduceCase, type ReducibleCaseEvent } from './reconciliation.reducer.ts'

const sha = (n: number) => n.toString(16).padStart(64, '0')
const REASON: Record<CaseEventCode, string | null> = {
  OPEN_CASE: 'INVOCATION_UNKNOWN',
  RECORD_SNAPSHOT: null,
  PLACE_HUMAN_HOLD: 'SOURCE_CONFLICT',
  RELEASE_HUMAN_HOLD: null,
  CLOSE_UNRESOLVED: 'NO_EXTERNAL_PROOF',
  REOPEN_NEW_EVIDENCE: null,
}
// A history of the given codes; RECORD_SNAPSHOT and REOPEN carry a new checkpoint, every other event keeps the last one.
function history(...codes: CaseEventCode[]): ReducibleCaseEvent[] {
  let digest = 1
  return codes.map((eventCode, i) => {
    if (eventCode === 'RECORD_SNAPSHOT' || eventCode === 'REOPEN_NEW_EVIDENCE') digest += 1
    return {
      id: `e${i + 1}`,
      sequence: i + 1,
      eventCode,
      reasonCode: REASON[eventCode],
      priorEventId: i === 0 ? null : `e${i}`,
      sourceSnapshotSha256: sha(digest),
      sourceAttemptEventId: 'a2',
      sourceAttemptSequence: 2,
      boundSignalCount: 0,
      unmappedBoundCount: 0,
      contractVersion: 'A9-RECONCILIATION-1',
    }
  })
}
const reasonOf = (events: ReducibleCaseEvent[]) => {
  const reduced = reduceCase(events)
  return reduced.ok ? 'OK' : reduced.reason
}
const change = (events: ReducibleCaseEvent[], index: number, patch: Partial<ReducibleCaseEvent>) => events.map((e, i) => (i === index ? { ...e, ...patch } : e))

describe('A9.8 case reducer', () => {
  test('the graph has exactly the eight package edges', () => {
    const states: (CaseState | null)[] = [null, 'OPEN', 'HUMAN_HOLD', 'CLOSED_UNRESOLVED']
    const edges = states.flatMap((state) => caseEventCodes.flatMap((code) => (nextCaseState(state, code) === null ? [] : [`${state}>${code}>${nextCaseState(state, code)}`])))
    assert.deepEqual(edges.sort(), [
      'CLOSED_UNRESOLVED>REOPEN_NEW_EVIDENCE>OPEN',
      'HUMAN_HOLD>CLOSE_UNRESOLVED>CLOSED_UNRESOLVED',
      'HUMAN_HOLD>RECORD_SNAPSHOT>HUMAN_HOLD',
      'HUMAN_HOLD>RELEASE_HUMAN_HOLD>OPEN',
      'OPEN>CLOSE_UNRESOLVED>CLOSED_UNRESOLVED',
      'OPEN>PLACE_HUMAN_HOLD>HUMAN_HOLD',
      'OPEN>RECORD_SNAPSHOT>OPEN',
      'null>OPEN_CASE>OPEN',
    ])
  })
  test('a full legal history folds to its state, head and latest checkpoint', () => {
    const reduced = reduceCase(history('OPEN_CASE', 'PLACE_HUMAN_HOLD', 'RECORD_SNAPSHOT', 'CLOSE_UNRESOLVED', 'REOPEN_NEW_EVIDENCE'))
    assert.ok(reduced.ok)
    assert.deepEqual([reduced.state, reduced.openReason, reduced.lastEventId, reduced.lastSequence, reduced.latestSnapshotSha256], ['OPEN', 'INVOCATION_UNKNOWN', 'e5', 5, sha(3)])
  })
  test('a history that cannot be trusted is refused', () => {
    const base = history('OPEN_CASE', 'PLACE_HUMAN_HOLD')
    assert.equal(reasonOf([]), 'EMPTY')
    assert.equal(reasonOf(change(base, 1, { sequence: 3 })), 'GAP')
    assert.equal(reasonOf([base[1], base[0]]), 'GAP')
    assert.equal(reasonOf(change(base, 1, { priorEventId: 'other' })), 'PREDECESSOR')
    assert.equal(reasonOf(change(base, 0, { priorEventId: 'other' })), 'PREDECESSOR')
    assert.equal(reasonOf(change(base, 1, { eventCode: 'RESEND' })), 'UNKNOWN_EVENT')
    assert.equal(reasonOf(change(base, 1, { contractVersion: 'A9-RECONCILIATION-2' })), 'UNKNOWN_EVENT')
    assert.equal(reasonOf(change(base, 1, { reasonCode: 'NO_EXTERNAL_PROOF' })), 'REASON')
    assert.equal(reasonOf(change(base, 1, { sourceSnapshotSha256: sha(1).toUpperCase().replace('0', 'A') })), 'CHECKPOINT')
    assert.equal(reasonOf(change(base, 1, { boundSignalCount: 1, unmappedBoundCount: 2 })), 'CHECKPOINT')
    assert.equal(reasonOf(history('OPEN_CASE', 'RELEASE_HUMAN_HOLD')), 'ILLEGAL_TRANSITION')
    assert.equal(reasonOf(history('OPEN_CASE', 'CLOSE_UNRESOLVED', 'RECORD_SNAPSHOT')), 'ILLEGAL_TRANSITION')
    assert.equal(reasonOf(change(history('OPEN_CASE', 'RECORD_SNAPSHOT'), 1, { sourceSnapshotSha256: sha(1) })), 'SAME_CHECKPOINT')
    assert.equal(reasonOf(change(history('OPEN_CASE', 'CLOSE_UNRESOLVED', 'REOPEN_NEW_EVIDENCE'), 2, { sourceSnapshotSha256: sha(1) })), 'SAME_CHECKPOINT')
  })
  test('each event takes only its own reason family', () => {
    for (const code of caseEventCodes) {
      const own: readonly (string | null)[] = code === 'OPEN_CASE' ? openReasons : code === 'PLACE_HUMAN_HOLD' ? holdReasons : code === 'CLOSE_UNRESOLVED' ? closeReasons : [null]
      for (const reason of [null, ...openReasons, ...holdReasons, ...closeReasons, 'OTHER']) assert.equal(reasonFits(code, reason), own.includes(reason), `${code} ${reason}`)
    }
  })
})
