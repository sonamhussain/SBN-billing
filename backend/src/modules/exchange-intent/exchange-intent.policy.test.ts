import test from 'node:test'
import assert from 'node:assert/strict'
import { checkPriorAuthorizationRelationship, classifyStagedResponse, planFromFacts, sourceContextMatches, stateOf, type CurrentContext, type PolicyFacts } from './exchange-intent.policy.ts'
import { intentReasons, stagedClassifications, stagedLabels, type IntentReason } from './exchange-intent.types.ts'

// A9.3 — the pure core: the §5 combination matrix, the fixed reason order and the state derived from the complete set,
// the §4.3 owner-context comparison, the §4.5 parent relationship and the §6 separate classifier vocabulary.

const base: PolicyFacts = {
  kind: 'ELIGIBILITY_CHECK',
  hasSelectedMembership: true,
  sourceNamed: false,
  sourceContextMatches: false,
  recordsOfKindExist: false,
  candidateStatus: 'ROUTE_CANDIDATE',
  routeType: 'CONTROLLED_SYNTHETIC',
}
const EXT: IntentReason[] = ['EXTERNAL_SCHEMA_UNVERIFIED', 'RIGHTS_NOT_ESTABLISHED']

test('§5 combination matrix: every row gives its one listed answer (T084, T085)', () => {
  const rows: [Partial<PolicyFacts>, IntentReason[], string][] = [
    [{}, [], 'PREPARED_SYNTHETIC'],
    [{ routeType: 'DUBAI_DHPO_ECLAIMLINK' }, EXT, 'DEFERRED_EXTERNAL'],
    [{ routeType: 'DUBAI_DHPO_ECLAIMLINK', candidateStatus: 'CONFIGURATION_ONLY' }, EXT, 'DEFERRED_EXTERNAL'],
    [{ candidateStatus: 'NOT_SELECTABLE' }, ['ROUTE_NOT_SELECTABLE'], 'NOT_PREPARABLE'],
    [{ candidateStatus: 'NOT_SELECTABLE', routeType: 'DUBAI_DHPO_ECLAIMLINK' }, ['ROUTE_NOT_SELECTABLE', ...EXT], 'NOT_PREPARABLE'],
    [{ hasSelectedMembership: false }, ['CONTEXT_MISMATCH'], 'NOT_PREPARABLE'],
    [{ hasSelectedMembership: false, sourceNamed: true, sourceContextMatches: false }, ['CONTEXT_MISMATCH'], 'NOT_PREPARABLE'],
    [{ hasSelectedMembership: false, recordsOfKindExist: true, candidateStatus: 'NOT_SELECTABLE' }, ['ROUTE_NOT_SELECTABLE', 'CONTEXT_MISMATCH', 'MISSING_AUTHORITATIVE_BASIS'], 'NOT_PREPARABLE'],
    [{ sourceNamed: true, sourceContextMatches: false, routeType: 'DUBAI_DHPO_ECLAIMLINK' }, [...EXT, 'CONTEXT_MISMATCH'], 'NOT_PREPARABLE'],
    [{ recordsOfKindExist: true }, ['MISSING_AUTHORITATIVE_BASIS'], 'NOT_PREPARABLE'],
    [{ kind: 'PRIOR_AUTH_CHECK', sourceNamed: true, sourceContextMatches: true }, [], 'PREPARED_SYNTHETIC'],
  ]
  for (const [facts, reasons, state] of rows) assert.deepEqual(planFromFacts({ ...base, ...facts }), { state, reasons })
})

test('a named source ignores record existence; no source and no records is an initial intent (B3)', () => {
  assert.deepEqual(planFromFacts({ ...base, sourceNamed: true, sourceContextMatches: true, recordsOfKindExist: true }), { state: 'PREPARED_SYNTHETIC', reasons: [] })
  assert.deepEqual(planFromFacts({ ...base, recordsOfKindExist: false }).reasons, [])
})

test('the state is a pure function of the reason set, in any order (T085)', () => {
  for (let mask = 0; mask < 1 << intentReasons.length; mask += 1) {
    const set = intentReasons.filter((_, i) => mask & (1 << i))
    const expected = set.some((r) => r === 'ROUTE_NOT_SELECTABLE' || r === 'CONTEXT_MISMATCH' || r === 'MISSING_AUTHORITATIVE_BASIS')
      ? 'NOT_PREPARABLE'
      : set.length > 0
        ? 'DEFERRED_EXTERNAL'
        : 'PREPARED_SYNTHETIC'
    assert.equal(stateOf(set), expected)
    assert.equal(stateOf([...set].reverse()), expected)
  }
})

const current: CurrentContext = {
  encounterId: 'e',
  insuranceMembershipId: 'm',
  serviceDate: new Date('2026-12-01T00:00:00.000Z'),
  facilityId: 'f',
  clinicianId: 'c',
  membership: { payerId: 'p', tpaId: null, networkId: 'n', insuranceProductId: 'x' },
}
const seven = { encounterId: 'e', insuranceMembershipId: 'm', payerId: 'p', tpaId: null, networkId: 'n', insuranceProductId: 'x', serviceDate: new Date('2026-12-01T00:00:00.000Z') }

test('§4.3 seven facts by A5.3 matcher; PA adds facility and clinician (T025-T027)', () => {
  assert.equal(sourceContextMatches({ kind: 'ELIGIBILITY_CHECK', facts: seven }, current), true)
  for (const [field, value] of [['insuranceMembershipId', 'm2'], ['payerId', 'p2'], ['tpaId', 't'], ['networkId', null], ['insuranceProductId', 'x2'], ['encounterId', 'e2']] as const)
    assert.equal(sourceContextMatches({ kind: 'ELIGIBILITY_CHECK', facts: { ...seven, [field]: value } }, current), false, field)
  assert.equal(sourceContextMatches({ kind: 'ELIGIBILITY_CHECK', facts: { ...seven, serviceDate: new Date('2026-12-02T00:00:00.000Z') } }, current), false)
  const pa = { ...seven, facilityId: 'f', clinicianId: 'c' }
  assert.equal(sourceContextMatches({ kind: 'PRIOR_AUTH_CHECK', facts: pa }, current), true)
  assert.equal(sourceContextMatches({ kind: 'PRIOR_AUTH_CHECK', facts: { ...pa, facilityId: 'f2' } }, current), false)
  assert.equal(sourceContextMatches({ kind: 'PRIOR_AUTH_CHECK', facts: { ...pa, clinicianId: 'c2' } }, current), false)
  assert.equal(sourceContextMatches({ kind: 'ELIGIBILITY_CHECK', facts: seven }, { ...current, insuranceMembershipId: null, membership: null }), false)
})

test('§4.5 parent relationship: not found until owned, then integrity (T068, T076)', () => {
  const v = { id: 'v', priorAuthorizationId: 'a', version: 2 }
  const parent = { id: 'a', encounterId: 'e' }
  assert.deepEqual(checkPriorAuthorizationRelationship('e', v, parent, 3), { ok: true })
  assert.deepEqual(checkPriorAuthorizationRelationship('e', null, parent, 3), { ok: false, code: 'NOT_FOUND' })
  assert.deepEqual(checkPriorAuthorizationRelationship('e', v, null, null), { ok: false, code: 'NOT_FOUND' })
  assert.deepEqual(checkPriorAuthorizationRelationship('e', v, { id: 'a', encounterId: 'other' }, 3), { ok: false, code: 'NOT_FOUND' })
  assert.deepEqual(checkPriorAuthorizationRelationship('e', v, { id: 'b', encounterId: 'e' }, 3), { ok: false, code: 'INTEGRITY_CONFLICT' })
  assert.deepEqual(checkPriorAuthorizationRelationship('e', v, parent, null), { ok: false, code: 'INTEGRITY_CONFLICT' })
  assert.deepEqual(checkPriorAuthorizationRelationship('e', v, parent, 1), { ok: false, code: 'INTEGRITY_CONFLICT' })
  assert.deepEqual(checkPriorAuthorizationRelationship('e', { ...v, version: 0 }, parent, 3), { ok: false, code: 'INTEGRITY_CONFLICT' })
})

test('§6 classifier: separate vocabulary, every label, unknown refused (T071-T075, T080)', () => {
  const seen = new Set<string>()
  for (const label of stagedLabels) {
    const r = classifyStagedResponse(label)
    assert.ok(r.ok)
    if (r.ok) {
      assert.equal(r.value.recordable, false)
      seen.add(r.value.classification)
      assert.ok(!(intentReasons as readonly string[]).includes(r.value.classification))
    }
  }
  assert.deepEqual([...seen].sort(), [...stagedClassifications].sort())
  for (const bad of ['TIMEOUT', 'test_timeout', 'TEST_OTHER', '', 7, null, undefined, {}]) assert.deepEqual(classifyStagedResponse(bad), { ok: false, code: 'VALIDATION_ERROR' })
  assert.deepEqual(classifyStagedResponse('TEST_TIMEOUT'), classifyStagedResponse('TEST_TIMEOUT'))
})
