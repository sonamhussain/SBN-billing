import test from 'node:test'
import assert from 'node:assert/strict'
import { isUnsafeReference, refusedReadRequest, validateRegistration, validateReview, validateSuspension } from './claims-exchange-profile.validation.ts'

// A9.1 — the strict request validators: exact keys, field-specific namespaces, unsafe references refused without
// echoing them, controlled codes, and every server-owned field refused. Synthetic identifiers and references only.

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const register = {
  routeType: 'DUBAI_DHPO_ECLAIMLINK',
  environment: 'SANDBOX',
  endpointProfileReference: 'ENDPOINT:dubai.sandbox.unit-1',
  credentialOwnerMembershipId: id(1),
  credentialSecretReference: 'VAULT_CREDENTIAL:unit.cred-1',
  certificateSecretReference: 'VAULT_CERTIFICATE:unit.cert-1',
  onboardingEvidence: { reference: 'EVIDENCE:unit.ev-1', issuer: 'Synthetic Issuer', retrievedOn: '2026-12-01', checksumSha256: 'a'.repeat(64), validUntil: '2027-12-01' },
  supersedesVersionId: null,
}
const code = (result: { ok: boolean; code?: string }) => (result.ok ? 'OK' : result.code)

test('the exact registration is accepted and normalized (T015, T018)', () => {
  assert.deepEqual(validateRegistration(register), { ok: true, value: register })
  const upper = validateRegistration({ ...register, credentialOwnerMembershipId: id(1).toUpperCase(), supersedesVersionId: id(2).toUpperCase() })
  assert.ok(upper.ok)
  assert.equal(upper.value.credentialOwnerMembershipId, id(1))
  assert.equal(upper.value.supersedesVersionId, id(2))
  const spaced = validateRegistration({ ...register, onboardingEvidence: { ...register.onboardingEvidence, issuer: '  Synthetic   Issuer  ' } })
  assert.ok(spaced.ok)
  assert.equal(spaced.value.onboardingEvidence.issuer, 'Synthetic Issuer')
  const synthetic = { ...register, routeType: 'CONTROLLED_SYNTHETIC', environment: 'SYNTHETIC', credentialSecretReference: null, certificateSecretReference: null }
  assert.equal(code(validateRegistration(synthetic)), 'OK')
  assert.equal(code(validateRegistration({ ...register, environment: 'PRODUCTION' })), 'OK')
})

test('the registry refuses every unregistered pair and unknown values (T015, T016)', () => {
  for (const [routeType, environment] of [['DUBAI_DHPO_ECLAIMLINK', 'SYNTHETIC'], ['CONTROLLED_SYNTHETIC', 'SANDBOX'], ['CONTROLLED_SYNTHETIC', 'PRODUCTION']])
    assert.equal(code(validateRegistration({ ...register, routeType, environment })), 'CLAIMS_EXCHANGE_PROFILE_ROUTE_NOT_REGISTERED', `${routeType}/${environment}`)
  for (const [routeType, environment] of [['ABU_DHABI_SHAFAFIYA', 'SANDBOX'], ['DUBAI_DHPO_ECLAIMLINK', 'LIVE'], ['dubai_dhpo_eclaimlink', 'SANDBOX']])
    assert.equal(code(validateRegistration({ ...register, routeType, environment })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', `${routeType}/${environment}`)
})

test('missing, extra and server-owned fields are refused (T012, T016, T017)', () => {
  for (const key of Object.keys(register)) {
    const missing: Record<string, unknown> = { ...register }
    delete missing[key]
    assert.equal(code(validateRegistration(missing)), 'CLAIMS_EXCHANGE_PROFILE_INVALID', key)
  }
  for (const extra of ['organizationId', 'regulatoryAuthorityCode', 'jurisdictionCode', 'status', 'state', 'recordedAt', 'createdAt', 'actorUserId', 'recordedByMembershipId', 'configurationFingerprintSha256', 'sequence', 'facilityRegulatoryProfileId', 'contractVersion', 'provider'])
    assert.equal(code(validateRegistration({ ...register, [extra]: 'x' })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', extra)
  for (const extra of ['recordedAt', 'url', 'contents'])
    assert.equal(code(validateRegistration({ ...register, onboardingEvidence: { ...register.onboardingEvidence, [extra]: 'x' } })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', extra)
  for (const body of [null, [], 'x', 1, undefined]) assert.equal(validateRegistration(body).ok, false)
})

test('each reference field accepts only its own namespace (T018)', () => {
  const swaps: [string, string][] = [
    ['endpointProfileReference', 'EVIDENCE:unit.x'],
    ['endpointProfileReference', 'VAULT_CREDENTIAL:unit.x'],
    ['credentialSecretReference', 'VAULT_CERTIFICATE:unit.x'],
    ['credentialSecretReference', 'ENDPOINT:unit.x'],
    ['certificateSecretReference', 'VAULT_CREDENTIAL:unit.x'],
    ['endpointProfileReference', 'endpoint:unit.x'],
    ['endpointProfileReference', 'ENDPOINT:'],
    ['endpointProfileReference', `ENDPOINT:${'a.'.repeat(65)}`],
  ]
  for (const [field, value] of swaps) assert.equal(code(validateRegistration({ ...register, [field]: value })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', `${field}=${value}`)
  assert.equal(code(validateRegistration({ ...register, onboardingEvidence: { ...register.onboardingEvidence, reference: 'ENDPOINT:unit.x' } })), 'CLAIMS_EXCHANGE_PROFILE_INVALID')
  assert.equal(code(validateRegistration({ ...register, certificateSecretReference: register.credentialSecretReference })), 'CLAIMS_EXCHANGE_PROFILE_INVALID')
  assert.equal(code(validateRegistration({ ...register, endpointProfileReference: null })), 'CLAIMS_EXCHANGE_PROFILE_INVALID')
})

test('every unsafe pattern is refused in every reference field, never echoed (T019)', () => {
  const unsafe = [
    'ENDPOINT:https://x', 'ENDPOINT:user@host', 'ENDPOINT:a=b', 'ENDPOINT:a?b', 'ENDPOINT:a~b', 'ENDPOINT:a b', 'ENDPOINT:a\tb', 'ENDPOINT:a\u0001b',
    'ENDPOINT:Bearer.x', 'ENDPOINT:-----BEGIN', 'ENDPOINT:my-Password.1', 'ENDPOINT:SECRET.1', 'ENDPOINT:token.1', 'ENDPOINT:ApiKey.1',
    `ENDPOINT:${'Ab9'.repeat(14)}`,
  ]
  for (const raw of unsafe) {
    for (const [field, namespace] of [['endpointProfileReference', 'ENDPOINT:'], ['credentialSecretReference', 'VAULT_CREDENTIAL:'], ['certificateSecretReference', 'VAULT_CERTIFICATE:']]) {
      const value = namespace + raw.slice('ENDPOINT:'.length)
      const result = validateRegistration({ ...register, [field]: value })
      assert.equal(code(result), 'CLAIMS_EXCHANGE_PROFILE_REFERENCE_UNSAFE', `${field}=${JSON.stringify(value)}`)
      assert.ok(!result.ok && !result.message.includes(value.slice(namespace.length)), 'the value is not echoed')
    }
    const evidence = validateRegistration({ ...register, onboardingEvidence: { ...register.onboardingEvidence, reference: `EVIDENCE:${raw.slice(9)}` } })
    assert.equal(code(evidence), 'CLAIMS_EXCHANGE_PROFILE_REFERENCE_UNSAFE', raw)
  }
  assert.equal(isUnsafeReference('ENDPOINT:dubai.sandbox.unit-1'), false)
  assert.equal(isUnsafeReference(`ENDPOINT:${'a'.repeat(39)}`), false)
  assert.equal(isUnsafeReference(`ENDPOINT:${'a'.repeat(40)}`), true)
})

test('evidence fields are bounded (T094, T095)', () => {
  const evidence = (patch: Record<string, unknown>) => validateRegistration({ ...register, onboardingEvidence: { ...register.onboardingEvidence, ...patch } })
  for (const issuer of ['x', 'a'.repeat(121), 'Issuer\nTwo', 'Issuer<script>', 'Issuer;DROP', ''])
    assert.equal(code(evidence({ issuer })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', issuer)
  for (const date of ['2026-02-30', '2026-1-01', '01-12-2026', '2026-12-01T00:00:00Z', 20261201])
    assert.equal(code(evidence({ retrievedOn: date })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', String(date))
  assert.equal(code(evidence({ validUntil: '2026-11-30' })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', 'validUntil before retrievedOn')
  assert.equal(code(evidence({ validUntil: '2026-12-01' })), 'OK', 'validUntil on the retrieval day')
  assert.equal(code(evidence({ validUntil: null, checksumSha256: null })), 'OK')
  for (const checksum of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64)]) assert.equal(code(evidence({ checksumSha256: checksum })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', checksum)
})

test('reviews and suspensions are strict (T025, T030)', () => {
  const approve = { priorEventId: id(9), decisionCode: 'APPROVE_INTERNAL_CONFIGURATION', reasonCode: null }
  assert.deepEqual(validateReview(approve), { ok: true, value: approve })
  assert.equal(code(validateReview({ ...approve, reasonCode: 'EVIDENCE_EXPIRED' })), 'CLAIMS_EXCHANGE_PROFILE_INVALID')
  for (const reasonCode of ['EVIDENCE_INCOMPLETE', 'EVIDENCE_UNVERIFIED', 'EVIDENCE_EXPIRED', 'EVIDENCE_REVOKED', 'CREDENTIAL_OWNER_INVALID', 'ROUTE_SCOPE_MISMATCH', 'REFERENCE_FORMAT_UNSAFE'])
    assert.equal(code(validateReview({ ...approve, decisionCode: 'RETURN_CONFIGURATION', reasonCode })), 'OK', reasonCode)
  for (const reasonCode of [null, 'SECURITY_CONCERN', 'free text'])
    assert.equal(code(validateReview({ ...approve, decisionCode: 'RETURN_CONFIGURATION', reasonCode })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', String(reasonCode))
  assert.equal(code(validateReview({ ...approve, decisionCode: 'APPROVED_BY_DHA' })), 'CLAIMS_EXCHANGE_PROFILE_INVALID')
  assert.equal(code(validateReview({ ...approve, actorUserId: id(1) })), 'CLAIMS_EXCHANGE_PROFILE_INVALID')
  assert.equal(code(validateReview({ ...approve, priorEventId: 'x' })), 'CLAIMS_EXCHANGE_PROFILE_INVALID')
  for (const reasonCode of ['EVIDENCE_EXPIRED', 'EVIDENCE_REVOKED', 'CREDENTIAL_CUSTODY_CHANGED', 'SECURITY_CONCERN', 'ROUTE_RETIRED', 'FACILITY_SCOPE_CHANGED'])
    assert.equal(code(validateSuspension({ priorEventId: id(9), reasonCode })), 'OK', reasonCode)
  for (const reasonCode of [null, 'EVIDENCE_INCOMPLETE', 'REACTIVATE'])
    assert.equal(code(validateSuspension({ priorEventId: id(9), reasonCode })), 'CLAIMS_EXCHANGE_PROFILE_INVALID', String(reasonCode))
  assert.equal(code(validateSuspension({ priorEventId: id(9), reasonCode: 'SECURITY_CONCERN', recordedAt: 'x' })), 'CLAIMS_EXCHANGE_PROFILE_INVALID')
})

test('reads take no query or body', () => {
  assert.equal(refusedReadRequest({}, undefined), null)
  assert.equal(refusedReadRequest({}, {}), null)
  assert.notEqual(refusedReadRequest({ secret: '1' }, undefined), null)
  assert.notEqual(refusedReadRequest({}, { a: 1 }), null)
})
