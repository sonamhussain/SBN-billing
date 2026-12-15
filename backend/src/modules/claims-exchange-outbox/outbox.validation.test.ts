import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canonicalId, carriesQueryOrBody, validateEventBody, validateIntentBody } from './outbox.validation.ts'

// A9.5 D3 A2, D6 — strict request validation: exact values, no trimming, no case folding, no alias, no extra keys.

const prior = '00000000-0000-4000-8000-000000000001'

test('an intent body is exactly a registered route pair', () => {
  assert.deepEqual(validateIntentBody({ routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC' }), { ok: true, value: { routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC' } })
  assert.equal(validateIntentBody({ routeType: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SANDBOX' }).ok, true)
  assert.equal(validateIntentBody({ routeType: 'DUBAI_DHPO_ECLAIMLINK', environment: 'PRODUCTION' }).ok, true)
})

test('an unregistered, aliased or loosely written pair is refused', () => {
  for (const body of [
    { routeType: 'CONTROLLED_SYNTHETIC', environment: 'SANDBOX' },
    { routeType: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SYNTHETIC' },
    { routeType: 'controlled_synthetic', environment: 'SYNTHETIC' },
    { routeType: ' CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC' },
    { routeType: 'DUBAI', environment: 'SANDBOX' },
    { routeType: null, environment: 'SANDBOX' },
  ])
    assert.equal(validateIntentBody(body).ok, false)
})

test('an intent body carries nothing else', () => {
  for (const body of [
    null,
    [],
    'CONTROLLED_SYNTHETIC',
    {},
    { routeType: 'CONTROLLED_SYNTHETIC' },
    { routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC', facilityId: prior },
    { routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC', disposition: 'STAGED_SYNTHETIC' },
    { routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC', profileVersionId: prior },
    { routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC', transportAuthorized: true },
    { routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC', endpoint: 'https://example.test' },
    { routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC', extra: 1 },
  ])
    assert.equal(validateIntentBody(body).ok, false)
})

test('the three internal events, each with its exact reason shape', () => {
  assert.deepEqual(validateEventBody({ priorEventId: prior, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'SECURITY_REVIEW' }), {
    ok: true,
    value: { priorEventId: prior, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'SECURITY_REVIEW' },
  })
  assert.equal(validateEventBody({ priorEventId: prior, eventCode: 'CLEAR_INTERNAL_HOLD', reasonCode: null }).ok, true)
  assert.equal(validateEventBody({ priorEventId: prior, eventCode: 'CANCEL_INTENT', reasonCode: 'SUPERSEDED_BY_CORRECTION' }).ok, true)
  const upper = validateEventBody({ priorEventId: prior.toUpperCase(), eventCode: 'CANCEL_INTENT', reasonCode: 'REQUEST_WITHDRAWN' })
  assert.ok(upper.ok && upper.value.priorEventId === prior)
})

test('an event body is refused for a wrong code, reason, predecessor or any extra key', () => {
  for (const body of [
    null,
    {},
    { priorEventId: prior, eventCode: 'REGISTER_INTENT', reasonCode: null },
    { priorEventId: prior, eventCode: 'DISPATCH', reasonCode: null },
    { priorEventId: prior, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: null },
    { priorEventId: prior, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'PROFILE_UNUSABLE' },
    { priorEventId: prior, eventCode: 'PLACE_INTERNAL_HOLD', reasonCode: 'security_review' },
    { priorEventId: prior, eventCode: 'CLEAR_INTERNAL_HOLD', reasonCode: 'SECURITY_REVIEW' },
    { priorEventId: prior, eventCode: 'CLEAR_INTERNAL_HOLD' },
    { priorEventId: prior, eventCode: 'CANCEL_INTENT', reasonCode: 'SECURITY_REVIEW' },
    { priorEventId: 'not-a-uuid', eventCode: 'CANCEL_INTENT', reasonCode: 'REQUEST_WITHDRAWN' },
    { priorEventId: null, eventCode: 'CANCEL_INTENT', reasonCode: 'REQUEST_WITHDRAWN' },
    { eventCode: 'CANCEL_INTENT', reasonCode: 'REQUEST_WITHDRAWN' },
    { priorEventId: prior, eventCode: 'CANCEL_INTENT', reasonCode: 'REQUEST_WITHDRAWN', sequence: 2 },
    { priorEventId: prior, eventCode: 'CANCEL_INTENT', reasonCode: 'REQUEST_WITHDRAWN', actorUserId: prior },
    { priorEventId: prior, eventCode: 'CANCEL_INTENT', reasonCode: 'REQUEST_WITHDRAWN', recordedAt: '2026-01-01T00:00:00.000Z' },
  ])
    assert.equal(validateEventBody(body).ok, false, JSON.stringify(body))
})

test('ids and read inputs', () => {
  assert.equal(canonicalId(prior.toUpperCase()), prior)
  assert.equal(canonicalId(`${prior} `), null)
  assert.equal(canonicalId(42), null)
  assert.equal(carriesQueryOrBody({}, undefined), false)
  assert.equal(carriesQueryOrBody({}, {}), false)
  assert.equal(carriesQueryOrBody({ a: '1' }, undefined), true)
  assert.equal(carriesQueryOrBody({}, { a: 1 }), true)
})
