import test from 'node:test'
import assert from 'node:assert/strict'
import { canonicalId, isIntentKind, validateIntentRequest } from './exchange-intent.validation.ts'

// A9.3 — strict request validation (§5 A1): exact kind, A9.2's route/environment registry, optional exact source id.

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const code = (r: { ok: boolean; code?: string }) => (r.ok ? 'OK' : r.code)

test('both kinds parse exactly (T011, T012)', () => {
  assert.deepEqual(validateIntentRequest('ELIGIBILITY_CHECK', 'CONTROLLED_SYNTHETIC', 'SYNTHETIC', undefined), {
    ok: true,
    value: { kind: 'ELIGIBILITY_CHECK', routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC', sourceId: null },
  })
  assert.deepEqual(validateIntentRequest('PRIOR_AUTH_CHECK', 'DUBAI_DHPO_ECLAIMLINK', 'SANDBOX', ID.toUpperCase()), {
    ok: true,
    value: { kind: 'PRIOR_AUTH_CHECK', routeType: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SANDBOX', sourceId: ID },
  })
})

test('unknown or case-variant kind is VALIDATION_ERROR (T013)', () => {
  for (const kind of ['eligibility_check', 'ELIGIBILITY', 'UNSUPPORTED_INTENT', ' PRIOR_AUTH_CHECK', '', null, undefined, 1])
    assert.equal(code(validateIntentRequest(kind, 'CONTROLLED_SYNTHETIC', 'SYNTHETIC', undefined)), 'VALIDATION_ERROR')
  assert.equal(isIntentKind('PRIOR_AUTH_CHECK'), true)
})

test('unknown environment or unregistered pair is VALIDATION_ERROR (T020, T044, T045)', () => {
  for (const [route, env] of [
    ['CONTROLLED_SYNTHETIC', 'SANDBOX'],
    ['DUBAI_DHPO_ECLAIMLINK', 'SYNTHETIC'],
    ['DUBAI_DHPO_ECLAIMLINK', 'LIVE'],
    ['ABU_DHABI', 'SANDBOX'],
  ])
    assert.equal(code(validateIntentRequest('ELIGIBILITY_CHECK', route, env, undefined)), 'VALIDATION_ERROR')
})

test('malformed source id is VALIDATION_ERROR; absent is no source (T029)', () => {
  for (const bad of ['', 'not-a-uuid', `${ID}x`, null, 5]) assert.equal(code(validateIntentRequest('ELIGIBILITY_CHECK', 'CONTROLLED_SYNTHETIC', 'SYNTHETIC', bad)), 'VALIDATION_ERROR')
  assert.equal(canonicalId(ID.toUpperCase()), ID)
  assert.equal(canonicalId('nope'), null)
})
