import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admitsEvent, reduceOutboxIntent, type ReducibleOutboxEvent } from './outbox.reducer.ts'
import { correctionLineageDigest, lineageText } from './outbox.lineage.ts'
import { OUTBOX_CONTRACT } from './outbox.types.ts'

// A9.5 §2.2, D5.3, D6 — the pure reducer and the lineage digest: synthetic identifiers only, no database.

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function history(...steps: Array<[string, string | null]>): ReducibleOutboxEvent[] {
  return steps.map(([eventCode, reasonCode], index) => ({
    id: id(index + 1),
    sequence: index + 1,
    eventCode,
    reasonCode,
    priorEventId: index === 0 ? null : id(index),
    contractVersion: OUTBOX_CONTRACT,
  }))
}

test('a registration with no reason is STAGED_SYNTHETIC', () => {
  const reduced = reduceOutboxIntent(history(['REGISTER_INTENT', null]))
  assert.deepEqual(reduced, { ok: true, registeredDisposition: 'STAGED_SYNTHETIC', disposition: 'STAGED_SYNTHETIC', holdKind: null, holdReason: null, latestEventId: id(1), lastSequence: 1 })
})

test('a registration with a system reason is HELD / SYSTEM', () => {
  for (const reason of ['EXTERNAL_CONFORMANCE_PENDING', 'RIGHTS_NOT_ESTABLISHED', 'PROFILE_UNUSABLE']) {
    const reduced = reduceOutboxIntent(history(['REGISTER_INTENT', reason]))
    assert.ok(reduced.ok)
    assert.equal(reduced.registeredDisposition, 'HELD')
    assert.equal(reduced.disposition, 'HELD')
    assert.equal(reduced.holdKind, 'SYSTEM')
    assert.equal(reduced.holdReason, reason)
  }
})

test('place → clear → place → cancel folds through the table', () => {
  const steps: Array<[string, string | null]> = [['REGISTER_INTENT', null], ['PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW']]
  let reduced = reduceOutboxIntent(history(...steps))
  assert.ok(reduced.ok && reduced.disposition === 'HELD' && reduced.holdKind === 'HUMAN' && reduced.holdReason === 'SECURITY_REVIEW')
  steps.push(['CLEAR_INTERNAL_HOLD', null])
  reduced = reduceOutboxIntent(history(...steps))
  assert.ok(reduced.ok && reduced.disposition === 'STAGED_SYNTHETIC' && reduced.holdKind === null)
  steps.push(['PLACE_INTERNAL_HOLD', 'RELEASE_CHANGED'], ['CANCEL_INTENT', 'REQUEST_WITHDRAWN'])
  reduced = reduceOutboxIntent(history(...steps))
  assert.ok(reduced.ok && reduced.disposition === 'CANCELLED' && reduced.lastSequence === 5 && reduced.registeredDisposition === 'STAGED_SYNTHETIC')
})

test('a system hold cannot be cleared or placed upon; it can be cancelled', () => {
  assert.deepEqual(reduceOutboxIntent(history(['REGISTER_INTENT', 'PROFILE_UNUSABLE'], ['CLEAR_INTERNAL_HOLD', null])), { ok: false, reason: 'ILLEGAL_TRANSITION' })
  assert.deepEqual(reduceOutboxIntent(history(['REGISTER_INTENT', 'PROFILE_UNUSABLE'], ['PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW'])), { ok: false, reason: 'ILLEGAL_TRANSITION' })
  const cancelled = reduceOutboxIntent(history(['REGISTER_INTENT', 'PROFILE_UNUSABLE'], ['CANCEL_INTENT', 'GOVERNANCE_DIRECTION']))
  assert.ok(cancelled.ok && cancelled.disposition === 'CANCELLED')
})

test('nothing follows CANCEL_INTENT; CLEAR from STAGED and a second PLACE are illegal', () => {
  assert.deepEqual(reduceOutboxIntent(history(['REGISTER_INTENT', null], ['CANCEL_INTENT', 'REQUEST_WITHDRAWN'], ['CANCEL_INTENT', 'REQUEST_WITHDRAWN'])), { ok: false, reason: 'ILLEGAL_TRANSITION' })
  assert.deepEqual(reduceOutboxIntent(history(['REGISTER_INTENT', null], ['CLEAR_INTERNAL_HOLD', null])), { ok: false, reason: 'ILLEGAL_TRANSITION' })
  assert.deepEqual(reduceOutboxIntent(history(['REGISTER_INTENT', null], ['PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW'], ['PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW'])), { ok: false, reason: 'ILLEGAL_TRANSITION' })
})

test('an untrusted history is refused, never guessed', () => {
  assert.deepEqual(reduceOutboxIntent([]), { ok: false, reason: 'EMPTY' })
  const gap = history(['REGISTER_INTENT', null], ['PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW'])
  gap[1] = { ...gap[1], sequence: 3 }
  assert.deepEqual(reduceOutboxIntent(gap), { ok: false, reason: 'GAP' })
  const fork = history(['REGISTER_INTENT', null], ['PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW'])
  fork[1] = { ...fork[1], priorEventId: id(99) }
  assert.deepEqual(reduceOutboxIntent(fork), { ok: false, reason: 'PREDECESSOR' })
  const contract = history(['REGISTER_INTENT', null])
  contract[0] = { ...contract[0], contractVersion: 'A9-OUTBOX-INTENT-0' }
  assert.deepEqual(reduceOutboxIntent(contract), { ok: false, reason: 'UNKNOWN_EVENT' })
  assert.deepEqual(reduceOutboxIntent(history(['DISPATCH', null])), { ok: false, reason: 'UNKNOWN_EVENT' })
  assert.deepEqual(reduceOutboxIntent(history(['REGISTER_INTENT', 'SECURITY_REVIEW'])), { ok: false, reason: 'REASON' })
  assert.deepEqual(reduceOutboxIntent(history(['REGISTER_INTENT', null], ['CLEAR_INTERNAL_HOLD', 'SECURITY_REVIEW'])), { ok: false, reason: 'REASON' })
  assert.deepEqual(reduceOutboxIntent(history(['REGISTER_INTENT', null], ['REGISTER_INTENT', null])), { ok: false, reason: 'ILLEGAL_TRANSITION' })
  const shuffled = history(['REGISTER_INTENT', null], ['PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW']).reverse()
  assert.equal(reduceOutboxIntent(shuffled).ok, false)
})

test('admitsEvent follows the same table', () => {
  const staged = reduceOutboxIntent(history(['REGISTER_INTENT', null]))
  assert.ok(staged.ok)
  assert.equal(admitsEvent(staged, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW'), true)
  assert.equal(admitsEvent(staged, 'CLEAR_INTERNAL_HOLD', null), false)
  assert.equal(admitsEvent(staged, 'CANCEL_INTENT', 'REQUEST_WITHDRAWN'), true)
  const system = reduceOutboxIntent(history(['REGISTER_INTENT', 'EXTERNAL_CONFORMANCE_PENDING']))
  assert.ok(system.ok)
  assert.equal(admitsEvent(system, 'PLACE_INTERNAL_HOLD', 'SECURITY_REVIEW'), false)
  assert.equal(admitsEvent(system, 'CLEAR_INTERNAL_HOLD', null), false)
})

test('the reducer is deterministic and does not mutate its input', () => {
  const events = history(['REGISTER_INTENT', null], ['PLACE_INTERNAL_HOLD', 'CORRECTION_REVIEW'])
  const copy = structuredClone(events)
  assert.deepEqual(reduceOutboxIntent(events), reduceOutboxIntent(copy))
  assert.deepEqual(events, copy)
})

test('A9-OUTBOX-LINEAGE-1 is the exact LF-joined text with no trailing LF', () => {
  const claim = id(500)
  assert.equal(lineageText(claim, []), `A9-OUTBOX-LINEAGE-1\nclaim=${claim}`)
  const links = [{ correctionLinkId: id(1), priorSubmissionId: id(2), correctedSubmissionId: id(3), reasonCode: 'CODING_CORRECTION' }]
  const text = lineageText(claim, links)
  assert.equal(text, `A9-OUTBOX-LINEAGE-1\nclaim=${claim}\n${id(1)}|${id(2)}|${id(3)}|CODING_CORRECTION`)
  assert.ok(!text.endsWith('\n'))
  const digest = correctionLineageDigest(claim, links)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(digest, correctionLineageDigest(claim, structuredClone(links)))
  assert.notEqual(digest, correctionLineageDigest(claim, []))
  assert.notEqual(digest, correctionLineageDigest(id(501), links))
})
