import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SOURCE_REFERENCE_PATTERN } from '../revenue-evidence/revenue-evidence.types.ts'
import { checkpointSha256Of, handoffOf, interpretLines, interpretationOfRow, isDatabaseUnavailable, isFrozenVersionPair, isVersionPair, sourceReferenceOf, type CheckpointFacts } from './remittance.policy.ts'
import { HANDOFF_KEYS } from './remittance.types.ts'

const DIGEST = 'abcdef0123456789'.repeat(4)
const lines = (...refs: string[]) => refs.map((lineRef) => ({ lineRef }))

test('only the two registered version pairs of a freeze are legal', () => {
  assert.equal(isVersionPair('A6-SUBMISSION-1', 'A6-PAYLOAD-1'), true)
  assert.equal(isVersionPair('A6-SUBMISSION-2', 'A6-PAYLOAD-2'), true)
  for (const [contract, schema] of [['A6-SUBMISSION-1', 'A6-PAYLOAD-2'], ['A6-SUBMISSION-2', 'A6-PAYLOAD-1'], ['A6-SUBMISSION-3', 'A6-PAYLOAD-3'], ['a6-submission-1', 'A6-PAYLOAD-1'], ['', ''], ['toString', 'toString']])
    assert.equal(isVersionPair(contract, schema), false)
})

test("the pair stored on the A9.5 intent must be legal and exactly the freeze's", () => {
  const pairs = [['A6-SUBMISSION-1', 'A6-PAYLOAD-1'], ['A6-SUBMISSION-2', 'A6-PAYLOAD-2'], ['A6-SUBMISSION-1', 'A6-PAYLOAD-2'], ['A6-SUBMISSION-2', 'A6-PAYLOAD-1'], ['A6-SUBMISSION-9', 'A6-PAYLOAD-9']]
  const accepted: string[] = []
  for (const [submissionContractVersion, payloadSchemaVersion] of pairs)
    for (const [submissionContract, payloadSchema] of pairs)
      if (isFrozenVersionPair({ submissionContractVersion, payloadSchemaVersion }, { submissionContract, payloadSchema })) accepted.push(`${submissionContractVersion}/${payloadSchemaVersion} = ${submissionContract}/${payloadSchema}`)
  assert.deepEqual(accepted, ['A6-SUBMISSION-1/A6-PAYLOAD-1 = A6-SUBMISSION-1/A6-PAYLOAD-1', 'A6-SUBMISSION-2/A6-PAYLOAD-2 = A6-SUBMISSION-2/A6-PAYLOAD-2'])
})

test('line references: exact, gap, and never a choice between duplicates', () => {
  assert.deepEqual(interpretLines(lines('LINE-1', 'LINE-2'), [1, 2]), { bindingStatus: 'SYNTHETIC_LINKED_ONLY', reasonCode: null })
  assert.deepEqual(interpretLines(lines('LINE-1', 'LINE-3'), [1, 2]), { bindingStatus: 'SYNTHETIC_LINKED_ONLY', reasonCode: 'LINE_REFERENCE_GAP' })
  assert.deepEqual(interpretLines(lines('LINE-1', 'LINE-1'), [1, 2]), { bindingStatus: 'QUARANTINED', reasonCode: 'AMBIGUOUS_REFERENCE' })
  assert.deepEqual(interpretLines(lines('LINE-9', 'LINE-9'), [1]), { bindingStatus: 'QUARANTINED', reasonCode: 'AMBIGUOUS_REFERENCE' })
})

test("the reference is deterministic and fits A7.1's own pattern", () => {
  assert.equal(sourceReferenceOf(DIGEST), 'SYNREM.ABCDEF0123456789ABCDEF0123456789')
  assert.match(sourceReferenceOf(DIGEST), SOURCE_REFERENCE_PATTERN)
  const handoff = handoffOf('s', sourceReferenceOf(DIGEST))
  assert.deepEqual(Object.keys(handoff), [...HANDOFF_KEYS])
  assert.deepEqual([handoff.sourceKind, handoff.status, handoff.recordableByA99, handoff.externalVerified], ['INTERNAL_SYNTHETIC', 'REFERENCE_ONLY', false, false])
})

test('only the closed result matrix is read back', () => {
  const reference = sourceReferenceOf(DIGEST)
  const reasons = [null, 'LINE_REFERENCE_GAP', 'ATTEMPT_NOT_FOUND', 'SUBMISSION_MISMATCH', 'ATTEMPT_NOT_BEGUN', 'AMBIGUOUS_REFERENCE', 'UNKNOWN_FIXTURE_VERSION', 'PAID']
  const legal: string[] = []
  for (const bindingStatus of ['SYNTHETIC_LINKED_ONLY', 'QUARANTINED', 'UNSUPPORTED_FORMAT', 'POSTED'])
    for (const reasonCode of reasons)
      for (const attemptId of ['a', null])
        for (const handoffReference of [reference, 'SYNREM.0', null])
          if (interpretationOfRow({ bindingStatus, reasonCode, attemptId, handoffReference, sourceSha256: DIGEST })) legal.push([bindingStatus, reasonCode, attemptId, handoffReference].join('|'))
  assert.deepEqual(legal, [
    `SYNTHETIC_LINKED_ONLY||a|${reference}`,
    `SYNTHETIC_LINKED_ONLY|LINE_REFERENCE_GAP|a|${reference}`,
    'QUARANTINED|ATTEMPT_NOT_FOUND||',
    'QUARANTINED|SUBMISSION_MISMATCH||',
    'QUARANTINED|ATTEMPT_NOT_BEGUN||',
    'QUARANTINED|AMBIGUOUS_REFERENCE||',
    'UNSUPPORTED_FORMAT|UNKNOWN_FIXTURE_VERSION||',
  ])
})

test('the checkpoint changes with every owner fact and with nothing else', () => {
  const frozen = {
    submissionId: 's', claimId: 'c', organizationId: 'o', facilityId: 'f', payloadSha256: 'p', manifestSha256: 'm', packageSealSha256: 'k',
    submissionContractVersion: 'v', payloadSchemaVersion: 'w', lineSequences: [1],
  }
  const head = { id: 'a', lastEventId: 'e', lastSequence: 2 }
  const facts: CheckpointFacts = { messageId: 'REMIT-1', sourceSha256: DIGEST, manifestSha256: DIGEST, frozen, owners: { attempt: head, intent: { ...head, id: 'i' } } }
  const digest = checkpointSha256Of(facts)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(checkpointSha256Of({ ...facts, frozen: { ...frozen, lineSequences: [1, 2] } }), digest)
  const { lineSequences: _lines, ...identity } = frozen
  const changed = [
    ...Object.keys(identity).map((key) => ({ ...facts, frozen: { ...frozen, [key]: 'other' } })),
    { ...facts, messageId: 'REMIT-2' },
    { ...facts, sourceSha256: 'x' },
    { ...facts, manifestSha256: 'x' },
    { ...facts, owners: null },
    { ...facts, owners: { ...facts.owners!, attempt: { ...head, lastSequence: 3 } } },
    { ...facts, owners: { ...facts.owners!, intent: { ...head, id: 'i', lastEventId: 'x' } } },
  ].map(checkpointSha256Of)
  assert.equal(new Set([digest, ...changed]).size, changed.length + 1)
})

test('a lost database is recognised in every shape, and an ordinary error is not', () => {
  for (const error of [{ code: 'P1001' }, { code: 'ECONNREFUSED', message: '' }, { cause: { originalCode: '57P01' } }, { cause: { kind: 'DatabaseNotReachable' } }, new Error('Client has encountered a connection error and is not queryable')]) assert.equal(isDatabaseUnavailable(error), true)
  for (const error of [null, 'P1001', { code: 'P2002' }, new Error('claims_exchange_remittance_freeze: x')]) assert.equal(isDatabaseUnavailable(error), false)
})
