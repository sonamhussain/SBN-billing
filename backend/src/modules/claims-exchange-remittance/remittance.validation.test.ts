import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canonicalId, carriesQueryOrBody, decodeCursor, encodeCursor, validateInventoryPage, validateStageBody } from './remittance.validation.ts'

const ATTEMPT = '33333333-3333-4333-8333-333333333333'
const body = { fixtureId: 'S01-LINKED', messageId: 'REMIT-0001', attemptId: ATTEMPT }

test('the stage body is exactly three identifiers', () => {
  assert.deepEqual(validateStageBody(body), { ok: true, value: body })
  for (const extra of ['bytes', 'syntheticAmount', 'currency', 'lines', 'organizationId', 'facilityId', 'submissionId', 'actorUserId', 'sourceSha256', 'paymentStatus']) assert.equal(validateStageBody({ ...body, [extra]: 'x' }).ok, false, extra)
  for (const key of Object.keys(body)) assert.equal(validateStageBody({ ...body, [key]: undefined }).ok, false, key)
  for (const value of [undefined, null, [], 'text', { ...body, attemptId: undefined }, { fixtureId: body.fixtureId, messageId: body.messageId }]) assert.equal(validateStageBody(value).ok, false)
})

test('each identifier is matched exactly', () => {
  for (const changed of [{ fixtureId: 's01-linked' }, { fixtureId: ' S01-LINKED' }, { fixtureId: '' }, { fixtureId: 1 }, { messageId: 'ACK-1' }, { messageId: 'REMIT-1 ' }, { messageId: `REMIT-${'x'.repeat(59)}` }, { attemptId: 'ABCDEF00-0000-4000-8000-000000000000' }, { attemptId: `${ATTEMPT} ` }]) assert.equal(validateStageBody({ ...body, ...changed }).ok, false, JSON.stringify(changed))
})

test('a path id is a UUID in either letter case', () => {
  assert.equal(canonicalId('ABCDEF00-0000-4000-8000-000000000000'), 'abcdef00-0000-4000-8000-000000000000')
  for (const value of [undefined, 1, '', 'x', `${ATTEMPT}0`]) assert.equal(canonicalId(value), null)
})

test('a query or body is noticed', () => {
  assert.equal(carriesQueryOrBody({}, undefined), false)
  assert.equal(carriesQueryOrBody({}, {}), false)
  assert.equal(carriesQueryOrBody({ a: '1' }, undefined), true)
  assert.equal(carriesQueryOrBody({}, []), true)
  assert.equal(carriesQueryOrBody({}, 'x'), true)
})

test('the inventory page: exact bounds, one canonical cursor', () => {
  assert.deepEqual(validateInventoryPage({}), { ok: true, value: { after: null, limit: 50 } })
  assert.deepEqual(validateInventoryPage({ limit: '100' }), { ok: true, value: { after: null, limit: 100 } })
  const at = '2026-12-23T10:00:00.123456Z'
  const cursor = encodeCursor(at, ATTEMPT)
  assert.deepEqual(validateInventoryPage({ after: cursor }), { ok: true, value: { after: { recordedAt: at, id: ATTEMPT }, limit: 50 } })
  for (const query of [{ limit: '0' }, { limit: '101' }, { limit: '01' }, { limit: 5 }, { limit: ['1', '2'] }, { offset: '1' }, { after: '' }, { after: 'x' }, { after: `${cursor}=` }, []]) assert.equal(validateInventoryPage(query).ok, false, JSON.stringify(query))
  assert.equal(decodeCursor(encodeCursor('2026-02-30T10:00:00.123456Z', ATTEMPT)), null)
  assert.equal(decodeCursor(encodeCursor('2026-12-23T10:00:00.123Z', ATTEMPT)), null)
})
