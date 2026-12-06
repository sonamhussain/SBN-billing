import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { admitRegistration, admitVersionEvent, deriveScope } from './claims-exchange-profile.reducer.ts'
import { canonicalConfigurationText, configurationFingerprint, type FingerprintInput } from './claims-exchange-profile.fingerprint.ts'
import { evaluateUsability, fitsRoute, selectForRoute } from './claims-exchange-profile.usability.ts'
import type { EventFacts, ScopeKey, UsabilityFacts, VersionFacts } from './claims-exchange-profile.types.ts'

// A9.1 — the pure scope reducer (§6–§7), the frozen fingerprint (§10.1) and the usability evaluator (§8). Synthetic
// identifiers and references only.

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const scope: ScopeKey = { organizationId: id(1), facilityId: id(2), routeType: 'DUBAI_DHPO_ECLAIMLINK', environment: 'SANDBOX' }
const registrant = { userId: id(10), membershipId: id(11) }
const reviewer = { userId: id(20), membershipId: id(21) }

const version = (n: number, supersedes: number | null): VersionFacts => ({
  id: id(100 + n),
  ...scope,
  supersedesVersionId: supersedes === null ? null : id(100 + supersedes),
  recordedByUserId: registrant.userId,
  recordedByMembershipId: registrant.membershipId,
  contractVersion: 'A9-PROFILE-1',
})

let nextEvent = 0
const event = (versionN: number, sequence: number, eventCode: string, prior: EventFacts | null, extra: Partial<EventFacts> = {}): EventFacts => ({
  id: id(1000 + ++nextEvent),
  profileVersionId: id(100 + versionN),
  ...scope,
  sequence,
  eventCode,
  priorEventId: prior?.id ?? null,
  decisionCode: null,
  reasonCode: null,
  actorUserId: eventCode === 'REGISTER_PROFILE' ? registrant.userId : reviewer.userId,
  actorMembershipId: eventCode === 'REGISTER_PROFILE' ? registrant.membershipId : reviewer.membershipId,
  contractVersion: 'A9-PROFILE-1',
  ...extra,
})

// A full chain: v1 returned, v2 approved then suspended, v3 pending.
function fullChain() {
  const r1 = event(1, 1, 'REGISTER_PROFILE', null)
  const ret = event(1, 2, 'REVIEW_CONFIGURATION', r1, { decisionCode: 'RETURN_CONFIGURATION', reasonCode: 'EVIDENCE_INCOMPLETE' })
  const r2 = event(2, 3, 'REGISTER_PROFILE', null)
  const app = event(2, 4, 'REVIEW_CONFIGURATION', r2, { decisionCode: 'APPROVE_INTERNAL_CONFIGURATION' })
  const sus = event(2, 5, 'SUSPEND_CONFIGURATION', app, { reasonCode: 'SECURITY_CONCERN' })
  const r3 = event(3, 6, 'REGISTER_PROFILE', null)
  return { versions: [version(1, null), version(2, 1), version(3, 2)], events: [r1, ret, r2, app, sus, r3] }
}

test('an empty scope is NO_CONFIGURATION (T021)', () => {
  const derived = deriveScope(scope, [], [])
  assert.deepEqual(derived, { ok: true, value: { scopeState: 'NO_CONFIGURATION', chain: [], latest: null, lastSequence: 0 } })
})

test('every §7 path derives its state (T022, T024–T029, T072)', () => {
  const { versions, events } = fullChain()
  const derived = deriveScope(scope, versions, events)
  assert.ok(derived.ok)
  assert.deepEqual(derived.value.chain.map((v) => [v.versionId, v.state, v.sequenceOfRegister]), [
    [id(101), 'CONFIGURATION_RETURNED', 1],
    [id(102), 'CONFIGURATION_SUSPENDED', 3],
    [id(103), 'CONFIGURATION_PENDING', 6],
  ])
  assert.equal(derived.value.scopeState, 'CONFIGURATION_PENDING')
  assert.equal(derived.value.lastSequence, 6)
  // Input order never matters: the sequence does.
  assert.deepEqual(deriveScope(scope, [...versions].reverse(), [...events].reverse()), derived)
  const reviewedOnly = deriveScope(scope, [version(1, null)], [events[0], { ...events[3], profileVersionId: id(101), sequence: 2, priorEventId: events[0].id }])
  assert.ok(reviewedOnly.ok)
  assert.equal(reviewedOnly.value.scopeState, 'CONFIGURATION_REVIEWED')
})

test('100 replays are identical (T073)', () => {
  const { versions, events } = fullChain()
  const first = JSON.stringify(deriveScope(scope, versions, events))
  for (let i = 0; i < 100; i += 1) assert.equal(JSON.stringify(deriveScope(scope, versions, events)), first)
})

test('corrupted histories are refused as a whole (T074–T076)', () => {
  const { versions, events } = fullChain()
  const broken: [string, VersionFacts[], EventFacts[]][] = [
    ['sequence gap', versions, events.filter((e) => e.sequence !== 2).map((e) => e)],
    ['duplicate sequence', versions, [...events, { ...events[5], id: id(5000) }]],
    ['wrong first event', [versions[0]], [{ ...events[1], sequence: 1 }]],
    ['unknown contract (version)', [{ ...versions[0], contractVersion: 'A9-PROFILE-0' }, ...versions.slice(1)], events],
    ['unknown contract (event)', versions, events.map((e, i) => (i === 2 ? { ...e, contractVersion: 'X' } : e))],
    ['missing predecessor', [versions[0], { ...versions[1], supersedesVersionId: null }, versions[2]], events],
    ['predecessor not latest', [versions[0], versions[1], { ...versions[2], supersedesVersionId: id(101) }], events],
    ['predecessor not terminal', [versions[0], version(2, 1)], [events[0], events[1], events[2], { ...event(2, 4, 'REGISTER_PROFILE', null), profileVersionId: id(102) }]],
    ['cross-tenant event', versions, events.map((e, i) => (i === 3 ? { ...e, organizationId: id(999) } : e))],
    ['cross-tenant version', [{ ...versions[0], organizationId: id(999) }, ...versions.slice(1)], events],
    ['version without registration', [...versions, version(4, 3)], events],
    ['event of a foreign version', versions, events.map((e, i) => (i === 1 ? { ...e, profileVersionId: id(777) } : e))],
    ['stale prior', versions, events.map((e, i) => (i === 4 ? { ...e, priorEventId: events[2].id } : e))],
    ['review by the registrant', versions, events.map((e, i) => (i === 3 ? { ...e, actorUserId: registrant.userId } : e))],
    ['second review', versions, events.map((e, i) => (i === 4 ? { ...e, eventCode: 'REVIEW_CONFIGURATION', decisionCode: 'RETURN_CONFIGURATION', reasonCode: 'EVIDENCE_EXPIRED' } : e))],
    ['suspension of a pending version', [versions[0]], [events[0], { ...events[4], profileVersionId: id(101), sequence: 2, priorEventId: events[0].id }]],
    ['approval with a reason', versions, events.map((e, i) => (i === 3 ? { ...e, reasonCode: 'EVIDENCE_EXPIRED' } : e))],
    ['return without a reason', versions, events.map((e, i) => (i === 1 ? { ...e, reasonCode: null } : e))],
    ['unknown event code', versions, events.map((e, i) => (i === 4 ? { ...e, eventCode: 'REACTIVATE_CONFIGURATION' } : e))],
    ['registration by another recorder', versions, events.map((e, i) => (i === 0 ? { ...e, actorUserId: reviewer.userId } : e))],
    ['unregistered pair', versions.map((v) => ({ ...v, environment: 'SYNTHETIC' })), events.map((e) => ({ ...e, environment: 'SYNTHETIC' }))],
  ]
  for (const [label, v, e] of broken) {
    const s = label === 'unregistered pair' ? { ...scope, environment: 'SYNTHETIC' } : scope
    assert.equal(deriveScope(s, v, e).ok, false, label)
  }
})

test('registration admission follows §7.1', () => {
  const empty = deriveScope(scope, [], [])
  assert.ok(empty.ok)
  assert.deepEqual(admitRegistration(empty.value, null), { ok: true })
  assert.equal((admitRegistration(empty.value, id(101)) as { refusal: string }).refusal, 'PREDECESSOR_MISMATCH')
  const { versions, events } = fullChain()
  const pending = deriveScope(scope, versions, events)
  assert.ok(pending.ok)
  for (const supersedes of [null, id(103), id(102)]) assert.equal((admitRegistration(pending.value, supersedes) as { refusal: string }).refusal, 'LIVE_VERSION_EXISTS')
  const returned = deriveScope(scope, versions.slice(0, 1), events.slice(0, 2))
  assert.ok(returned.ok)
  assert.deepEqual(admitRegistration(returned.value, id(101)), { ok: true })
  for (const supersedes of [null, id(555)]) assert.equal((admitRegistration(returned.value, supersedes) as { refusal: string }).refusal, 'PREDECESSOR_MISMATCH')
})

test('version event admission follows §7.2 (T027, T028, T030, T037)', () => {
  const { versions, events } = fullChain()
  const derived = deriveScope(scope, versions, events)
  assert.ok(derived.ok)
  const [returned, suspended, pending] = derived.value.chain
  assert.deepEqual(admitVersionEvent(pending, 'REVIEW', pending.latestEventId, reviewer), { ok: true })
  assert.equal((admitVersionEvent(pending, 'REVIEW', id(1), reviewer) as { refusal: string }).refusal, 'STALE')
  assert.equal((admitVersionEvent(pending, 'REVIEW', pending.latestEventId, registrant) as { refusal: string }).refusal, 'NOT_INDEPENDENT')
  assert.equal((admitVersionEvent(pending, 'REVIEW', pending.latestEventId, { userId: registrant.userId, membershipId: id(99) }) as { refusal: string }).refusal, 'NOT_INDEPENDENT')
  assert.equal((admitVersionEvent(pending, 'REVIEW', pending.latestEventId, { userId: id(99), membershipId: registrant.membershipId }) as { refusal: string }).refusal, 'NOT_INDEPENDENT')
  assert.equal((admitVersionEvent(pending, 'SUSPEND', pending.latestEventId, reviewer) as { refusal: string }).refusal, 'TRANSITION_REFUSED')
  for (const terminal of [returned, suspended])
    for (const kind of ['REVIEW', 'SUSPEND'] as const) assert.equal((admitVersionEvent(terminal, kind, terminal.latestEventId, reviewer) as { refusal: string }).refusal, 'TRANSITION_REFUSED')
  const reviewed = { ...suspended, state: 'CONFIGURATION_REVIEWED' as const }
  assert.deepEqual(admitVersionEvent(reviewed, 'SUSPEND', reviewed.latestEventId, registrant), { ok: true }, 'suspension needs no independence')
  assert.equal((admitVersionEvent(reviewed, 'REVIEW', reviewed.latestEventId, reviewer) as { refusal: string }).refusal, 'TRANSITION_REFUSED')
})

const fingerprintInput: FingerprintInput = {
  contractVersion: 'A9-PROFILE-1',
  organizationId: id(1),
  facilityId: id(2),
  facilityRegulatoryProfileId: id(3),
  routeType: 'DUBAI_DHPO_ECLAIMLINK',
  environment: 'SANDBOX',
  endpointProfileReference: 'ENDPOINT:dubai.sandbox.unit-1',
  credentialOwnerMembershipId: id(4),
  credentialSecretReference: 'VAULT_CREDENTIAL:unit.cred-1',
  certificateSecretReference: null,
  onboardingEvidenceReference: 'EVIDENCE:unit.ev-1',
  evidenceIssuer: 'Synthetic Issuer',
  evidenceRetrievedOn: '2026-12-01',
  evidenceChecksumSha256: 'a'.repeat(64),
  evidenceValidUntil: null,
  supersedesVersionId: null,
}

test('the fingerprint is the frozen §10.1 text (T020, T058)', () => {
  const text = canonicalConfigurationText(fingerprintInput)
  assert.equal(
    text,
    [
      'contract_version=A9-PROFILE-1',
      `organization_id=${id(1)}`,
      `facility_id=${id(2)}`,
      `facility_regulatory_profile_id=${id(3)}`,
      'route_type=DUBAI_DHPO_ECLAIMLINK',
      'environment=SANDBOX',
      'endpoint_profile_reference=ENDPOINT:dubai.sandbox.unit-1',
      `credential_owner_membership_id=${id(4)}`,
      'credential_secret_reference=present',
      'certificate_secret_reference=~',
      'onboarding_evidence_reference=EVIDENCE:unit.ev-1',
      'evidence_issuer=Synthetic Issuer',
      'evidence_retrieved_on=2026-12-01',
      `evidence_checksum_sha256=${'a'.repeat(64)}`,
      'evidence_valid_until=~',
      'supersedes_version_id=~',
    ].join('\n'),
  )
  assert.equal(text.split('\n').length, 16)
  assert.ok(!text.endsWith('\n'))
  assert.equal(configurationFingerprint(fingerprintInput), createHash('sha256').update(text, 'utf8').digest('hex'))
  assert.match(configurationFingerprint(fingerprintInput), /^[0-9a-f]{64}$/)
  assert.equal(canonicalConfigurationText({ ...fingerprintInput, organizationId: id(1).toUpperCase() }), text, 'UUIDs are lowercase')
})

test('credential and certificate values never enter the fingerprint (T020, T040)', () => {
  const base = configurationFingerprint(fingerprintInput)
  assert.equal(configurationFingerprint({ ...fingerprintInput, credentialSecretReference: 'VAULT_CREDENTIAL:unit.other' }), base)
  assert.equal(configurationFingerprint({ ...fingerprintInput, certificateSecretReference: 'VAULT_CERTIFICATE:unit.a' }), configurationFingerprint({ ...fingerprintInput, certificateSecretReference: 'VAULT_CERTIFICATE:unit.b' }))
  const text = canonicalConfigurationText({ ...fingerprintInput, certificateSecretReference: 'VAULT_CERTIFICATE:unit.a' })
  assert.ok(!text.includes('unit.cred-1') && !text.includes('unit.a'))
  assert.ok(!text.includes(createHash('sha256').update('VAULT_CREDENTIAL:unit.cred-1').digest('hex')))
  // Presence still changes it, and so does every non-secret field.
  assert.notEqual(configurationFingerprint({ ...fingerprintInput, credentialSecretReference: null }), base)
  const changes: Partial<FingerprintInput>[] = [
    { facilityRegulatoryProfileId: id(9) }, { environment: 'PRODUCTION' }, { endpointProfileReference: 'ENDPOINT:x' }, { credentialOwnerMembershipId: id(9) },
    { onboardingEvidenceReference: 'EVIDENCE:x' }, { evidenceIssuer: 'Other Issuer' }, { evidenceRetrievedOn: '2026-12-02' }, { evidenceChecksumSha256: null },
    { evidenceValidUntil: '2027-01-01' }, { supersedesVersionId: id(9) }, { facilityId: id(9) }, { organizationId: id(9) },
  ]
  for (const change of changes) assert.notEqual(configurationFingerprint({ ...fingerprintInput, ...change }), base, JSON.stringify(change))
})

const profile = { id: id(3), status: 'ACTIVE', effectiveFrom: '2026-01-01', effectiveTo: null, jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA' }
const usable: UsabilityFacts = {
  state: 'CONFIGURATION_REVIEWED',
  routeType: 'DUBAI_DHPO_ECLAIMLINK',
  environment: 'SANDBOX',
  evaluatedOn: '2026-12-05',
  evidenceValidUntil: '2026-12-05',
  custodyValid: true,
  boundProfile: profile,
  selectedProfileIds: [id(3)],
}
const reasons = (patch: Partial<UsabilityFacts>) => evaluateUsability({ ...usable, ...patch }).blockingReasons

test('usability is internal readiness only and fails closed (T013, T095, T097)', () => {
  assert.deepEqual(evaluateUsability(usable), { currentUsability: 'USABLE_FOR_LATER_CONFORMANCE', blockingReasons: [] })
  assert.deepEqual(reasons({ evidenceValidUntil: '2026-12-04' }), ['EVIDENCE_EXPIRED'])
  assert.deepEqual(reasons({ evidenceValidUntil: null }), [])
  assert.deepEqual(reasons({ state: 'CONFIGURATION_PENDING' }), ['NOT_REVIEWED'])
  assert.deepEqual(reasons({ state: 'CONFIGURATION_RETURNED' }), ['RETURNED'])
  assert.deepEqual(reasons({ state: 'CONFIGURATION_SUSPENDED' }), ['SUSPENDED'])
  assert.deepEqual(reasons({ environment: 'PRODUCTION' }), ['PRODUCTION_NOT_ENABLED'])
  assert.deepEqual(reasons({ custodyValid: false }), ['CUSTODY_INVALID'])
  assert.deepEqual(reasons({ boundProfile: { ...profile, status: 'INACTIVE' }, selectedProfileIds: [] }), ['REGULATORY_PROFILE_NOT_CURRENT'])
  assert.deepEqual(reasons({ boundProfile: { ...profile, effectiveTo: '2026-12-04' }, selectedProfileIds: [] }), ['REGULATORY_PROFILE_NOT_CURRENT'])
  assert.deepEqual(reasons({ boundProfile: { ...profile, effectiveTo: '2026-12-05' } }), [], 'inclusive end day')
  assert.deepEqual(reasons({ boundProfile: { ...profile, effectiveFrom: '2026-12-06' }, selectedProfileIds: [] }), ['REGULATORY_PROFILE_NOT_CURRENT'])
  assert.deepEqual(reasons({ boundProfile: { ...profile, regulatoryAuthorityCode: 'DOH' }, selectedProfileIds: [] }), ['REGULATORY_PROFILE_NOT_CURRENT'])
  assert.deepEqual(reasons({ selectedProfileIds: [id(8)] }), ['REGULATORY_PROFILE_NOT_CURRENT'], 'a different unique profile')
  assert.deepEqual(reasons({ selectedProfileIds: [id(3), id(8)] }), ['REGULATORY_PROFILE_AMBIGUOUS'])
  assert.deepEqual(reasons({ boundProfile: { ...profile, status: 'INACTIVE' }, selectedProfileIds: [id(7), id(8)] }), ['REGULATORY_PROFILE_NOT_CURRENT', 'REGULATORY_PROFILE_AMBIGUOUS'])
  assert.deepEqual(reasons({ boundProfile: null, selectedProfileIds: [] }), ['REGULATORY_PROFILE_NOT_CURRENT'])
  assert.deepEqual(
    reasons({ state: 'CONFIGURATION_PENDING', environment: 'PRODUCTION', evidenceValidUntil: '2026-01-01', custodyValid: false, selectedProfileIds: [id(7), id(8)], boundProfile: { ...profile, status: 'INACTIVE' } }),
    ['NOT_REVIEWED', 'PRODUCTION_NOT_ENABLED', 'EVIDENCE_EXPIRED', 'CUSTODY_INVALID', 'REGULATORY_PROFILE_NOT_CURRENT', 'REGULATORY_PROFILE_AMBIGUOUS'],
    'the fixed order',
  )
})

test('the route filter is applied before the count (T013, T014)', () => {
  const dubai = { id: id(3), jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA' }
  const abuDhabi = { id: id(4), jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DOH' }
  const mixed = { id: id(5), jurisdictionCode: 'AE-AZ', regulatoryAuthorityCode: 'DHA' }
  assert.deepEqual(selectForRoute('DUBAI_DHPO_ECLAIMLINK', [dubai, abuDhabi]), [dubai])
  assert.deepEqual(selectForRoute('DUBAI_DHPO_ECLAIMLINK', [abuDhabi, mixed]), [])
  assert.deepEqual(selectForRoute('CONTROLLED_SYNTHETIC', [dubai, abuDhabi]), [dubai, abuDhabi])
  assert.equal(fitsRoute('UNKNOWN', dubai), false)
})
