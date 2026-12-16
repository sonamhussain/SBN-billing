import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canonicalId, carriesQueryOrBody, serverOwned, validateInvocationBody, validatePrepareBody } from './transport.validation.ts'

// A9.6 — strict request validation (T011, T015): synthetic identifiers only.

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

test('T011 an id is accepted only as a UUID, in canonical lower case', () => {
  assert.equal(canonicalId(ID.toUpperCase()), ID)
  for (const bad of ['', 'not-a-uuid', `${ID} `, ` ${ID}`, `{${ID}}`, 42, null, undefined, [ID]]) assert.equal(canonicalId(bad), null)
})

test('prepare takes no body or an empty object only', () => {
  assert.deepEqual(validatePrepareBody(undefined), { ok: true, value: null })
  assert.deepEqual(validatePrepareBody({}), { ok: true, value: null })
  for (const bad of [null, [], 'x', 1, { a: 1 }]) assert.equal(validatePrepareBody(bad).ok, false)
})

test('T015 every server-owned field is refused by name, on both bodies', () => {
  for (const field of serverOwned) {
    const prepare = validatePrepareBody({ [field]: 'x' })
    assert.equal(prepare.ok, false)
    assert.match(prepare.ok ? '' : prepare.message, new RegExp(`${field} cannot be supplied`))
    const invoke = validateInvocationBody({ priorEventId: ID, fixtureId: 'SYN-OBSERVED-1', [field]: 'x' })
    assert.equal(invoke.ok, false)
  }
})

test('the invocation body is exactly { priorEventId, fixtureId }', () => {
  assert.deepEqual(validateInvocationBody({ priorEventId: ID.toUpperCase(), fixtureId: 'SYN-TIMEOUT-1' }), { ok: true, value: { priorEventId: ID, fixtureId: 'SYN-TIMEOUT-1' } })
  assert.equal(validateInvocationBody({ priorEventId: ID }).ok, false)
  assert.equal(validateInvocationBody({ fixtureId: 'SYN-OBSERVED-1' }).ok, false)
  assert.equal(validateInvocationBody({ priorEventId: ID, fixtureId: 'SYN-OBSERVED-1', extra: true }).ok, false)
  assert.equal(validateInvocationBody({ priorEventId: 'nope', fixtureId: 'SYN-OBSERVED-1' }).ok, false)
  for (const fixture of ['syn-observed-1', 'SYN-OBSERVED-1 ', 'SYN-LIVE-1', '', null, 1]) assert.equal(validateInvocationBody({ priorEventId: ID, fixtureId: fixture }).ok, false)
  for (const bad of [undefined, null, [], 'x']) assert.equal(validateInvocationBody(bad).ok, false)
})

test('a read takes nothing but its path', () => {
  assert.equal(carriesQueryOrBody({}, undefined), false)
  assert.equal(carriesQueryOrBody({}, {}), false)
  assert.equal(carriesQueryOrBody({ organizationId: ID }, undefined), true)
  assert.equal(carriesQueryOrBody({}, { a: 1 }), true)
})
