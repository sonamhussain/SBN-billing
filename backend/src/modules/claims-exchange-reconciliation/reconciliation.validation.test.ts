import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { closeReasons, holdReasons } from './reconciliation.types.ts'
import { canonicalId, carriesQueryOrBody, decodeCursor, encodeCursor, resendRequestCodes, validateEventBody, validateOpenBody, validateQueuePage } from './reconciliation.validation.ts'

const ID = '0a1b2c3d-1111-4222-8333-444455556666'
const code = (result: { ok: true } | { ok: false; code: string }) => (result.ok ? 'OK' : result.code)
const event = (eventCode: unknown, reasonCode: unknown, extra: object = {}) => validateEventBody({ priorEventId: ID, eventCode, reasonCode, ...extra })

describe('A9.8 request validation', () => {
  test('opening takes no field', () => {
    assert.equal(code(validateOpenBody(undefined)), 'OK')
    assert.equal(code(validateOpenBody({})), 'OK')
    for (const body of [null, [], '', 'x', 1, { reasonCode: 'INVOCATION_UNKNOWN' }, { externalOutcome: 'NOT_SENT' }]) assert.equal(code(validateOpenBody(body)), 'VALIDATION_ERROR')
  })
  test('each event takes exactly its own reason', () => {
    for (const reason of holdReasons) assert.equal(code(event('PLACE_HUMAN_HOLD', reason)), 'OK')
    for (const reason of closeReasons) assert.equal(code(event('CLOSE_UNRESOLVED', reason)), 'OK')
    for (const simple of ['RECORD_SNAPSHOT', 'RELEASE_HUMAN_HOLD', 'REOPEN_NEW_EVIDENCE']) {
      assert.equal(code(event(simple, null)), 'OK')
      assert.equal(code(event(simple, 'OPERATOR_DIRECTION')), 'VALIDATION_ERROR')
    }
    assert.equal(code(event('PLACE_HUMAN_HOLD', 'NO_EXTERNAL_PROOF')), 'VALIDATION_ERROR')
    assert.equal(code(event('CLOSE_UNRESOLVED', null)), 'VALIDATION_ERROR')
  })
  test('OPEN_CASE, aliases, extra and missing fields are refused', () => {
    for (const other of ['OPEN_CASE', 'open_case', ' RECORD_SNAPSHOT', 'CLOSE', null, 1]) assert.equal(code(event(other, null)), 'VALIDATION_ERROR')
    for (const extra of [{ sequence: 2 }, { actorUserId: ID }, { retryAuthorized: true }, { sourceSnapshotSha256: 'x' }]) assert.equal(code(event('RECORD_SNAPSHOT', null, extra)), 'VALIDATION_ERROR')
    assert.equal(code(validateEventBody({ priorEventId: ID, eventCode: 'RECORD_SNAPSHOT' })), 'VALIDATION_ERROR')
    assert.equal(code(validateEventBody({ priorEventId: 'x', eventCode: 'RECORD_SNAPSHOT', reasonCode: null })), 'VALIDATION_ERROR')
  })
  test('a request to send again is never authorized', () => {
    for (const resend of resendRequestCodes) assert.equal(code(event(resend, null)), 'CLAIMS_RECONCILIATION_RETRY_NOT_AUTHORIZED')
  })
  test('ids are canonicalized and bodies and queries are detected', () => {
    assert.equal(canonicalId(ID.toUpperCase()), ID)
    for (const bad of ['', `${ID} `, null, [ID]]) assert.equal(canonicalId(bad), null)
    assert.equal(carriesQueryOrBody(Object.create(null), undefined), false)
    assert.equal(carriesQueryOrBody({ a: '1' }, undefined), true)
    assert.equal(carriesQueryOrBody({}, []), true)
  })
  test('the queue page is strict and its cursor has one encoding', () => {
    const at = '2026-12-22T10:11:12.123456Z'
    const cursor = encodeCursor(at, ID)
    assert.deepEqual(decodeCursor(cursor), { openedAt: at, id: ID })
    const query = Object.assign(Object.create(null) as object, { limit: '100', after: cursor })
    const page = validateQueuePage(query)
    assert.ok(page.ok)
    assert.deepEqual(page.value, { limit: 100, after: { openedAt: at, id: ID } })
    for (const bad of [{ limit: '0' }, { limit: '101' }, { limit: '1e1' }, { limit: ['1'] }, { after: `${cursor}=` }, { after: 'x' }, { state: 'OPEN' }]) assert.equal(code(validateQueuePage(bad)), 'VALIDATION_ERROR')
    assert.equal(decodeCursor(encodeCursor('2026-02-30T10:11:12.123456Z', ID)), null)
  })
})
