import test from 'node:test'
import assert from 'node:assert/strict'
import {
  canonicalFacilityId,
  candidateEnvironmentsOf,
  carriesQueryOrBody,
  isCanonicalUuid,
  isDateOnly,
  isIsoUtcInstant,
  isSha256Hex,
  validateRouteRequest,
} from './route.validation.ts'

// A9.2 — strict input validation: exact route/environment vocabulary from A9.1, unregistered pairs refused as
// VALIDATION_ERROR (correction 2), the privacy-safe facility id path (C2), and the read that takes nothing but its path.

const code = (r: { ok: boolean; code?: string }) => (r.ok ? 'OK' : r.code)

test('registered pairs are accepted exactly (T013-T015)', () => {
  assert.deepEqual(validateRouteRequest('DUBAI_DHPO_ECLAIMLINK', 'SANDBOX'), { ok: true, value: { routeType: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SANDBOX' } })
  assert.equal(code(validateRouteRequest('DUBAI_DHPO_ECLAIMLINK', 'PRODUCTION')), 'OK')
  assert.equal(code(validateRouteRequest('CONTROLLED_SYNTHETIC', 'SYNTHETIC')), 'OK')
})

test('unregistered pairs are VALIDATION_ERROR, never a candidate (T016)', () => {
  for (const [route, env] of [
    ['CONTROLLED_SYNTHETIC', 'SANDBOX'],
    ['CONTROLLED_SYNTHETIC', 'PRODUCTION'],
    ['DUBAI_DHPO_ECLAIMLINK', 'SYNTHETIC'],
  ])
    assert.deepEqual(validateRouteRequest(route, env), { ok: false, code: 'VALIDATION_ERROR' })
})

test('unknown or malformed route and environment are VALIDATION_ERROR (T017, T018)', () => {
  for (const route of ['ABU_DHABI_SHAFAFIYA', 'dubai_dhpo_eclaimlink', ' DUBAI_DHPO_ECLAIMLINK', 'DUBAI_DHPO_ECLAIMLINK ', '', null, undefined, 7, ['DUBAI_DHPO_ECLAIMLINK']])
    assert.equal(code(validateRouteRequest(route, 'SANDBOX')), 'VALIDATION_ERROR', String(route))
  for (const env of ['LIVE', 'sandbox', 'SANDBOX ', '', null, undefined, {}])
    assert.equal(code(validateRouteRequest('DUBAI_DHPO_ECLAIMLINK', env)), 'VALIDATION_ERROR', String(env))
})

test('candidate environments come from the A9.1 registry, never PRODUCTION (S6)', () => {
  assert.deepEqual(candidateEnvironmentsOf('DUBAI_DHPO_ECLAIMLINK'), ['SANDBOX'])
  assert.deepEqual(candidateEnvironmentsOf('CONTROLLED_SYNTHETIC'), ['SYNTHETIC'])
})

test('facility id: canonical lowercase, or null for the identical NOT_FOUND (T019, C2)', () => {
  assert.equal(canonicalFacilityId('ABCDEF01-2345-4678-89AB-CDEF01234567'), 'abcdef01-2345-4678-89ab-cdef01234567')
  for (const bad of ['not-a-uuid', 'abcdef01-2345-4678-89ab-cdef0123456', 'abcdef01234546788 9abcdef01234567', '', null, undefined, 5])
    assert.equal(canonicalFacilityId(bad), null)
})

test('identifier, fingerprint, date and instant forms', () => {
  assert.ok(isCanonicalUuid('abcdef01-2345-4678-89ab-cdef01234567'))
  assert.ok(!isCanonicalUuid('ABCDEF01-2345-4678-89AB-CDEF01234567'))
  assert.ok(isSha256Hex('a'.repeat(64)))
  assert.ok(!isSha256Hex('A'.repeat(64)) && !isSha256Hex('a'.repeat(63)))
  assert.ok(isDateOnly('2026-12-08') && !isDateOnly('2026-02-30') && !isDateOnly('2026-12-8'))
  assert.ok(isDateOnly('2028-02-29') && isDateOnly('2000-02-29') && !isDateOnly('2026-02-29') && !isDateOnly('2100-02-29'))
  assert.ok(!isDateOnly('2026-00-10') && !isDateOnly('2026-13-01') && !isDateOnly('2026-04-31') && !isDateOnly('0000-01-01'))
  assert.ok(isIsoUtcInstant('2026-12-08T09:30:00.123Z') && isIsoUtcInstant('2026-12-31T23:59:59.999Z'))
  for (const bad of ['2026-12-08T09:30:00Z', '2026-12-08T09:30:00.123+00:00', '2026-02-30T00:00:00.000Z', '2026-12-08', 1765186200000, '2026-12-08T24:00:00.000Z', '2026-12-08T09:60:00.000Z', '2026-12-08T09:30:60.000Z'])
    assert.ok(!isIsoUtcInstant(bad), String(bad))
})

test('the read takes nothing but its path (T030, T068)', () => {
  const nullPrototypeQuery = Object.create(null)
  assert.equal(carriesQueryOrBody(nullPrototypeQuery, undefined), false)
  assert.equal(carriesQueryOrBody({}, {}), false)
  nullPrototypeQuery.environment = 'PRODUCTION'
  assert.equal(carriesQueryOrBody(nullPrototypeQuery, undefined), true)
  assert.equal(carriesQueryOrBody({}, { routeType: 'DUBAI_DHPO_ECLAIMLINK' }), true)
  assert.equal(carriesQueryOrBody({}, []), true)
  assert.equal(carriesQueryOrBody({}, 'text'), true)
})
