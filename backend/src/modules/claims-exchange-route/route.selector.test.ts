import test from 'node:test'
import assert from 'node:assert/strict'
import { selectCandidate, type SelectorInput } from './route.selector.ts'
import { ADAPTER_DESCRIPTORS, adapterFor } from './route.registry.ts'
import { CANDIDATE_KEYS, type RouteCandidate } from './route.types.ts'

// A9.2 — the pure selector and the adapter registry, judged on planted A9.1 facts (synthetic identifiers only). Each
// consistency check K1–K11 refuses with 409 INTEGRITY_CONFLICT; the candidate mapping, the fixed reason order, the
// authoritative chain order and supports() S1–S9 are proven here without a database.

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const FAC = id(1)
const ORG = 'abcdef02-0000-4000-8000-00000000000b'
const V1 = id(11)
const V2 = id(12)
const REGP = id(21)
const FP = 'a'.repeat(64)
const AT = '2026-12-08T09:30:00.123Z'
const ON = '2026-12-08'
const CONSTANTS = { credentialValidity: 'NOT_ESTABLISHED', externalOnboarding: 'NOT_ESTABLISHED', transmissionAuthority: 'NOT_GRANTED' }

type Facts = { state: string; usability: string; blocking: string[] }
const USABLE: Facts = { state: 'CONFIGURATION_REVIEWED', usability: 'USABLE_FOR_LATER_CONFORMANCE', blocking: [] }

function views(environment: string, facts: Facts, chain = [{ versionId: V1, sequenceOfRegister: 1, state: facts.state }], routeType = environment === 'SYNTHETIC' ? 'CONTROLLED_SYNTHETIC' : 'DUBAI_DHPO_ECLAIMLINK') {
  const latestId = chain[chain.length - 1].versionId
  const scope = {
    contractVersion: 'A9-PROFILE-1',
    facilityId: FAC,
    routeType,
    environment,
    scopeState: facts.state,
    latestVersion: { versionId: latestId, configurationFingerprintSha256: FP, state: facts.state, currentUsability: facts.usability, blockingReasons: [...facts.blocking] },
    chain,
    evaluatedOn: ON,
    ...CONSTANTS,
  }
  const version = {
    contractVersion: 'A9-PROFILE-1',
    versionId: latestId,
    facilityId: FAC,
    routeType,
    environment,
    facilityRegulatoryProfile: { id: REGP, jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA' },
    endpointProfileReference: 'ENDPOINT:sentinel.never-returned',
    credentialSecretReference: { present: true },
    certificateSecretReference: { present: true },
    credentialOwnerMembershipId: id(31),
    onboardingEvidence: { reference: 'EVIDENCE:sentinel.never-returned', issuer: 'Synthetic', retrievedOn: '2026-12-01', checksumSha256: null, validUntil: null },
    supersedesVersionId: chain.length > 1 ? chain[chain.length - 2].versionId : null,
    recordedAt: '2026-12-01T00:00:00.000Z',
    recordedByMembershipId: id(32),
    configurationFingerprintSha256: FP,
    state: facts.state,
    events: [],
    currentUsability: facts.usability,
    blockingReasons: [...facts.blocking],
    evaluatedOn: ON,
    ...CONSTANTS,
  }
  return { scope, version, routeType }
}

function input(environment: string, facts: Facts = USABLE, chain?: { versionId: string; sequenceOfRegister: number; state: string }[]): SelectorInput & { scope: any; version: any } {
  const v = views(environment, facts, chain)
  return { request: { facilityId: FAC, routeType: v.routeType as any, environment: environment as any }, facility: { id: FAC, organizationId: ORG }, scope: v.scope, version: v.version, evaluatedAt: AT }
}
const absent = (environment = 'SANDBOX'): SelectorInput & { scope: any } => ({
  request: { facilityId: FAC, routeType: (environment === 'SYNTHETIC' ? 'CONTROLLED_SYNTHETIC' : 'DUBAI_DHPO_ECLAIMLINK') as any, environment: environment as any },
  facility: { id: FAC, organizationId: ORG },
  scope: { contractVersion: 'A9-PROFILE-1', facilityId: FAC, routeType: environment === 'SYNTHETIC' ? 'CONTROLLED_SYNTHETIC' : 'DUBAI_DHPO_ECLAIMLINK', environment, scopeState: 'NO_CONFIGURATION', latestVersion: null, chain: [], evaluatedOn: ON, ...CONSTANTS },
  version: null,
  evaluatedAt: AT,
})
const value = (r: ReturnType<typeof selectCandidate>) => (r.ok ? r.value : assert.fail(`refused ${r.check}`))
const check = (r: ReturnType<typeof selectCandidate>) => (r.ok ? 'OK' : r.check)

test('candidate statuses and reasons (T013-T015, T033-T035, T041-T045, T048)', () => {
  const sandbox = value(selectCandidate(input('SANDBOX')))
  assert.equal(sandbox.status, 'ROUTE_CANDIDATE')
  assert.deepEqual(sandbox.reasons, [])
  assert.equal(sandbox.transportAuthorized, false)
  assert.deepEqual([sandbox.profileVersionId, sandbox.profileFingerprintSha256, sandbox.regulatoryProfileId, sandbox.organizationId], [V1, FP, REGP, ORG])

  const production = value(selectCandidate(input('PRODUCTION', { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: ['PRODUCTION_NOT_ENABLED'] })))
  assert.equal(production.status, 'CONFIGURATION_ONLY')
  assert.deepEqual(production.reasons, ['TRANSPORT_GATE_NOT_ESTABLISHED'])

  const synthetic = value(selectCandidate(input('SYNTHETIC')))
  assert.deepEqual([synthetic.status, synthetic.routeType, synthetic.environment], ['ROUTE_CANDIDATE', 'CONTROLLED_SYNTHETIC', 'SYNTHETIC'])

  const reasonsOf = (environment: string, facts: Facts) => value(selectCandidate(input(environment, facts))).reasons
  assert.deepEqual(reasonsOf('SANDBOX', { state: 'CONFIGURATION_PENDING', usability: 'NOT_USABLE', blocking: ['NOT_REVIEWED'] }), ['PROFILE_NOT_REVIEWED'])
  assert.deepEqual(reasonsOf('SANDBOX', { state: 'CONFIGURATION_RETURNED', usability: 'NOT_USABLE', blocking: ['RETURNED'] }), ['PROFILE_RETURNED'])
  assert.deepEqual(reasonsOf('SANDBOX', { state: 'CONFIGURATION_SUSPENDED', usability: 'NOT_USABLE', blocking: ['SUSPENDED'] }), ['PROFILE_SUSPENDED'])
  assert.deepEqual(reasonsOf('SANDBOX', { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: ['EVIDENCE_EXPIRED'] }), ['EVIDENCE_EXPIRED'])
  assert.deepEqual(reasonsOf('SANDBOX', { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: ['CUSTODY_INVALID'] }), ['CUSTODY_NOT_ELIGIBLE'])
  assert.deepEqual(reasonsOf('SANDBOX', { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: ['REGULATORY_PROFILE_NOT_CURRENT'] }), ['REGULATORY_SCOPE_CHANGED'])
  // Several reasons come out in the A9.2 fixed order (TRANSPORT_GATE last although A9.1 lists PRODUCTION_NOT_ENABLED early).
  assert.deepEqual(
    reasonsOf('PRODUCTION', { state: 'CONFIGURATION_SUSPENDED', usability: 'NOT_USABLE', blocking: ['SUSPENDED', 'PRODUCTION_NOT_ENABLED', 'EVIDENCE_EXPIRED', 'CUSTODY_INVALID', 'REGULATORY_PROFILE_NOT_CURRENT'] }),
    ['PROFILE_SUSPENDED', 'EVIDENCE_EXPIRED', 'CUSTODY_NOT_ELIGIBLE', 'REGULATORY_SCOPE_CHANGED', 'TRANSPORT_GATE_NOT_ESTABLISHED'],
  )

  const none = value(selectCandidate(absent()))
  assert.deepEqual([none.status, none.reasons, none.profileVersionId, none.profileFingerprintSha256, none.regulatoryProfileId], ['NOT_SELECTABLE', ['PROFILE_ABSENT'], null, null, null])
})

test('the output key set is exact and carries no reference (T057, T071-T075)', () => {
  const candidate = value(selectCandidate(input('SANDBOX')))
  assert.deepEqual(Object.keys(candidate), [...CANDIDATE_KEYS])
  assert.ok(!JSON.stringify(candidate).includes('sentinel'))
  assert.ok(!/present|ENDPOINT|EVIDENCE:|VAULT/.test(JSON.stringify(candidate)))
})

test('K1-K3: contract, vocabulary and fixed constants (T020, T049, T050, T055, T056, T058, T098)', () => {
  const cases: [string, (i: ReturnType<typeof input>) => void][] = [
    ['K1', (i) => (i.scope.contractVersion = 'A9-PROFILE-2')],
    ['K1', (i) => (i.version.contractVersion = 'A9-PROFILE-2')],
    ['K2', (i) => (i.scope.scopeState = 'CONFIGURATION_LIVE')],
    ['K2', (i) => (i.scope.latestVersion.state = 'CONFIGURATION_APPROVED')],
    ['K2', (i) => (i.scope.latestVersion.currentUsability = 'READY')],
    ['K2', (i) => (i.scope.latestVersion.blockingReasons = ['UNKNOWN_REASON'])],
    ['K2', (i) => (i.version.blockingReasons = ['UNKNOWN_REASON'])],
    ['K2', (i) => (i.scope.latestVersion.configurationFingerprintSha256 = 'A'.repeat(64))],
    ['K2', (i) => (i.version.facilityRegulatoryProfile = null)],
    ['K2', (i) => (i.scope.chain[0].sequenceOfRegister = 0)],
    ['K2', (i) => (i.evaluatedAt = 'yesterday')],
    ['K3', (i) => (i.scope.transmissionAuthority = 'GRANTED')],
    ['K3', (i) => (i.version.transmissionAuthority = 'GRANTED')],
    ['K3', (i) => (i.scope.credentialValidity = 'VALID')],
    ['K3', (i) => (i.version.credentialValidity = 'VALID')],
    ['K3', (i) => (i.scope.externalOnboarding = 'ONBOARDED')],
    ['K3', (i) => (i.version.externalOnboarding = 'ONBOARDED')],
  ]
  for (const [expected, plant] of cases) {
    const i = input('SANDBOX')
    plant(i)
    assert.equal(check(selectCandidate(i)), expected, plant.toString())
  }
  assert.equal(check(selectCandidate({ ...input('SANDBOX'), scope: 'not an object' })), 'K1')
})

test('K4/K5: no configuration, and the authoritative chain order (T052, T097)', () => {
  const noneWithLatest = absent()
  noneWithLatest.scope.latestVersion = input('SANDBOX').scope.latestVersion
  assert.equal(check(selectCandidate(noneWithLatest)), 'K4')
  const noneWithChain = absent()
  noneWithChain.scope.chain = [{ versionId: V1, sequenceOfRegister: 1, state: 'CONFIGURATION_RETURNED' }]
  assert.equal(check(selectCandidate(noneWithChain)), 'K4')
  const latestWithoutChain = input('SANDBOX')
  latestWithoutChain.scope.chain = []
  assert.equal(check(selectCandidate(latestWithoutChain)), 'K4')

  const two = [
    { versionId: V1, sequenceOfRegister: 1, state: 'CONFIGURATION_RETURNED' },
    { versionId: V2, sequenceOfRegister: 3, state: 'CONFIGURATION_REVIEWED' },
  ]
  const valid = value(selectCandidate(input('SANDBOX', USABLE, two)))
  assert.equal(valid.profileVersionId, V2)
  const planted: [string, (i: ReturnType<typeof input>) => void][] = [
    ['scope state differs from latest', (i) => (i.scope.scopeState = 'CONFIGURATION_PENDING')],
    ['chain tail is not the latest', (i) => (i.scope.chain = [two[1], { ...two[0], sequenceOfRegister: 4 }])],
    ['non-increasing registration sequence', (i) => (i.scope.chain[1].sequenceOfRegister = 1)],
    ['repeated version id', (i) => (i.scope.chain[0].versionId = V2)],
    ['non-terminal earlier entry', (i) => (i.scope.chain[0].state = 'CONFIGURATION_REVIEWED')],
    ['predecessor is not the previous entry', (i) => (i.version.supersedesVersionId = id(99))],
    ['a first version that names a predecessor', (i) => ((i.scope.chain = [two[1]]), (i.version.supersedesVersionId = V1))],
  ]
  for (const [label, plant] of planted) {
    const i = input('SANDBOX', USABLE, structuredClone(two))
    plant(i)
    assert.equal(check(selectCandidate(i)), 'K5', label)
  }
  // The chain is never re-sorted: the same valid ordered history always gives the same result.
  for (let n = 0; n < 50; n += 1) assert.deepEqual(selectCandidate(input('SANDBOX', USABLE, structuredClone(two))), selectCandidate(input('SANDBOX', USABLE, structuredClone(two))))
})

test('K6-K8: request echo and cross-view contradictions (T026, T046, T054)', () => {
  const planted: [string, (i: ReturnType<typeof input>) => void][] = [
    ['K6', (i) => (i.scope.facilityId = id(77))],
    ['K6', (i) => (i.request.environment = 'PRODUCTION')],
    ['K7', (i) => (i.version.versionId = id(78))],
    ['K7', (i) => (i.version.configurationFingerprintSha256 = 'b'.repeat(64))],
    ['K7', (i) => (i.version.facilityId = id(79))],
    ['K7', (i) => (i.version.routeType = 'CONTROLLED_SYNTHETIC')],
    ['K7', (i) => (i.version.environment = 'PRODUCTION')],
    ['K7', (i) => (i.version.state = 'CONFIGURATION_PENDING')],
    ['K8', (i) => (i.version.currentUsability = 'NOT_USABLE')],
    ['K8', (i) => (i.version.blockingReasons = ['EVIDENCE_EXPIRED'])],
    ['K8', (i) => (i.version.evaluatedOn = '2026-12-07')],
    ['K8', (i) => (i.evaluatedAt = '2026-12-09T00:00:00.000Z')],
  ]
  for (const [expected, plant] of planted) {
    const i = input('SANDBOX')
    plant(i)
    assert.equal(check(selectCandidate(i)), expected, plant.toString())
  }
  const missingVersion = input('SANDBOX')
  missingVersion.version = null
  assert.equal(check(selectCandidate(missingVersion)), 'K5')
  const strayVersion = absent() as any
  strayVersion.version = input('SANDBOX').version
  assert.equal(check(selectCandidate(strayVersion)), 'K7')
})

test('K9-K11: structural disposition, A2 identity and ambiguity (T028, T055, T056)', () => {
  const inconsistent: Facts[] = [
    { state: 'CONFIGURATION_REVIEWED', usability: 'USABLE_FOR_LATER_CONFORMANCE', blocking: ['EVIDENCE_EXPIRED'] },
    { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: [] },
    { state: 'CONFIGURATION_PENDING', usability: 'USABLE_FOR_LATER_CONFORMANCE', blocking: [] },
    { state: 'CONFIGURATION_PENDING', usability: 'NOT_USABLE', blocking: ['EVIDENCE_EXPIRED'] },
    { state: 'CONFIGURATION_RETURNED', usability: 'NOT_USABLE', blocking: ['SUSPENDED'] },
    { state: 'CONFIGURATION_SUSPENDED', usability: 'NOT_USABLE', blocking: ['RETURNED'] },
    { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: ['PRODUCTION_NOT_ENABLED'] },
    { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: ['EVIDENCE_EXPIRED', 'EVIDENCE_EXPIRED'] },
    { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: ['CUSTODY_INVALID', 'EVIDENCE_EXPIRED'] },
  ]
  for (const facts of inconsistent) assert.equal(check(selectCandidate(input('SANDBOX', facts))), 'K9', JSON.stringify(facts))
  assert.equal(check(selectCandidate(input('PRODUCTION', USABLE))), 'K9')

  const otherFacility = input('SANDBOX')
  otherFacility.facility = { id: id(80), organizationId: ORG }
  assert.equal(check(selectCandidate(otherFacility)), 'K10')
  const badOrg = input('SANDBOX')
  badOrg.facility = { id: FAC, organizationId: 'not-a-uuid' }
  assert.equal(check(selectCandidate(badOrg)), 'K10')

  const ambiguous = input('SANDBOX', { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: ['REGULATORY_PROFILE_NOT_CURRENT', 'REGULATORY_PROFILE_AMBIGUOUS'] })
  assert.equal(check(selectCandidate(ambiguous)), 'K11')
})

test('timestamp-aware determinism and unordered key order (T051, T052)', () => {
  const first = JSON.stringify(selectCandidate(input('SANDBOX')))
  for (let n = 0; n < 1000; n += 1) assert.equal(JSON.stringify(selectCandidate(input('SANDBOX'))), first)
  // A different snapshot instant changes evaluatedAt only.
  const later = { ...input('SANDBOX'), evaluatedAt: '2026-12-08T23:59:59.999Z' }
  const a = value(selectCandidate(input('SANDBOX')))
  const b = value(selectCandidate(later))
  assert.deepEqual({ ...a, evaluatedAt: null }, { ...b, evaluatedAt: null })
  assert.notEqual(a.evaluatedAt, b.evaluatedAt)
  // Reordered keys of A9.1's JSON objects (explicitly unordered) give the same result.
  const reversed = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).reverse())
  const i = input('SANDBOX')
  const permuted = { ...i, scope: reversed({ ...i.scope, latestVersion: reversed(i.scope.latestVersion) }), version: reversed(i.version) }
  assert.equal(JSON.stringify(selectCandidate(permuted)), first)
})

test('the selector never mutates owner facts (T047)', () => {
  const i = input('PRODUCTION', { state: 'CONFIGURATION_SUSPENDED', usability: 'NOT_USABLE', blocking: ['SUSPENDED', 'PRODUCTION_NOT_ENABLED'] })
  const before = JSON.stringify(i)
  selectCandidate(i)
  assert.equal(JSON.stringify(i), before)
})

test('adapter registry: two descriptors, nothing but routeType, contract and supports (T011)', () => {
  assert.deepEqual(ADAPTER_DESCRIPTORS.map((a) => a.routeType), ['DUBAI_DHPO_ECLAIMLINK', 'CONTROLLED_SYNTHETIC'])
  for (const adapter of ADAPTER_DESCRIPTORS) {
    assert.deepEqual(Object.keys(adapter).sort(), ['adapterContractVersion', 'routeType', 'supports'])
    assert.equal(adapter.adapterContractVersion, 'A9-ADAPTER-INTERFACE-1')
    assert.ok(Object.isFrozen(adapter))
  }
})

test('supports(): true only for a valid ROUTE_CANDIDATE of its own route; false otherwise; pure and total (T036)', () => {
  const dubai = adapterFor('DUBAI_DHPO_ECLAIMLINK')
  const synthetic = adapterFor('CONTROLLED_SYNTHETIC')
  const sandbox = value(selectCandidate(input('SANDBOX')))
  const synth = value(selectCandidate(input('SYNTHETIC')))
  assert.equal(dubai.supports(sandbox), true)
  assert.equal(synthetic.supports(synth), true)
  assert.equal(dubai.supports(synth), false)
  assert.equal(synthetic.supports(sandbox), false)
  assert.equal(dubai.supports(value(selectCandidate(input('PRODUCTION', { state: 'CONFIGURATION_REVIEWED', usability: 'NOT_USABLE', blocking: ['PRODUCTION_NOT_ENABLED'] })))), false)
  assert.equal(dubai.supports(value(selectCandidate(input('SANDBOX', { state: 'CONFIGURATION_PENDING', usability: 'NOT_USABLE', blocking: ['NOT_REVIEWED'] })))), false)
  assert.equal(dubai.supports(value(selectCandidate(absent()))), false)

  const variants: [string, (c: Record<string, unknown>) => void][] = [
    ['missing key', (c) => delete c.evaluatedAt],
    ['extra key', (c) => (c.endpoint = 'x')],
    ['null version', (c) => (c.profileVersionId = null)],
    ['bad uuid', (c) => (c.facilityId = 'FACILITY')],
    ['uppercase uuid', (c) => (c.organizationId = ORG.toUpperCase())],
    ['bad fingerprint', (c) => (c.profileFingerprintSha256 = 'z'.repeat(64))],
    ['bad timestamp', (c) => (c.evaluatedAt = '2026-12-08')],
    ['unknown contract', (c) => (c.contractVersion = 'A9-ROUTE-SELECT-2')],
    ['non-empty reasons', (c) => (c.reasons = ['EVIDENCE_EXPIRED'])],
    ['transport authorized', (c) => (c.transportAuthorized = true)],
    ['production environment', (c) => (c.environment = 'PRODUCTION')],
    ['status changed', (c) => (c.status = 'CONFIGURATION_ONLY')],
  ]
  for (const [label, change] of variants) {
    const c = structuredClone(sandbox) as unknown as Record<string, unknown>
    change(c)
    assert.equal(dubai.supports(c as unknown as RouteCandidate), false, label)
  }
  for (const hostile of [null, undefined, 1, 'candidate', [], new Map(), Object.create(null), new Proxy({}, { ownKeys: () => { throw new Error('hostile') } })])
    assert.equal(dubai.supports(hostile as unknown as RouteCandidate), false)

  const frozen = Object.freeze(structuredClone(sandbox))
  const before = JSON.stringify(frozen)
  for (let n = 0; n < 100; n += 1) assert.equal(dubai.supports(frozen), true)
  assert.equal(JSON.stringify(frozen), before)
})
