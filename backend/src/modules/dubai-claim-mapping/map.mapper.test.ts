import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeFrozenPayload, type DecodedPayload } from './map.decoder.ts'
import { mapFrozenClaim, valueTreeOf, type ValidatedFacts } from './map.mapper.ts'
import {
  codingRightsOutcome,
  externalModeFailures,
  identityMatches,
  mappingIdentitySha256Of,
  resolveSyntheticBinding,
  routeAndScopeFailures,
  sourceBindingSha256,
  withIdentityDigest,
  type BindingRow,
} from './map.policy.ts'
import { SYNTHETIC_PACKAGE, validateMappedBytes } from './map.schema.ts'
import { DUBAI_MAPPING_IDENTITY_KEYS, SYNTHETIC_BINDING_SOURCE, type DubaiMappingIdentity } from './map.types.ts'

// A9.4 §6, D9, R1, R2, R4 — the pure mapping against the S1 golden fixture, the S1 binding rule (rows, never values),
// the binding fingerprint, the handoff identity and the external-mode rule. Synthetic identifiers only.

const FIXTURES = new URL('../../../../fixtures/a9/dubai/synthetic-only/', import.meta.url)
const goldenInput = JSON.parse(readFileSync(new URL('s1-golden-input.json', FIXTURES), 'utf8')) as {
  submission: ValidatedFacts['submission']
  frozenPayloadText: string
  provider: { externalRef: string }
  payer: { externalRef: string }
}
const goldenOutput = readFileSync(new URL('s1-golden-output.xml', FIXTURES))

const decodedGolden = (): DecodedPayload => {
  const decoded = decodeFrozenPayload(Buffer.from(goldenInput.frozenPayloadText, 'utf8'))
  assert.ok(decoded.ok)
  return decoded.value
}
const facts = (overrides: Partial<ValidatedFacts> = {}): ValidatedFacts => ({
  submission: goldenInput.submission,
  decoded: decodedGolden(),
  provider: goldenInput.provider,
  payer: goldenInput.payer,
  ...overrides,
})

test('S1 golden: the mapping is byte-identical to the fixture, and its digest is over the emitted bytes (T071, T072)', () => {
  const mapped = mapFrozenClaim(facts(), SYNTHETIC_PACKAGE)
  assert.ok(mapped.ok)
  assert.ok(mapped.bytes.equals(goldenOutput))
  assert.equal(mapped.byteLength, goldenOutput.length)
})

test('100 replays give identical bytes (T095)', () => {
  const first = mapFrozenClaim(facts(), SYNTHETIC_PACKAGE)
  assert.ok(first.ok)
  for (let i = 0; i < 100; i += 1) {
    const again = mapFrozenClaim(facts(), SYNTHETIC_PACKAGE)
    assert.ok(again.ok && again.sha256 === first.sha256 && again.bytes.equals(first.bytes))
  }
})

test('escaping is single and round-trips to the exact source strings (R3, T074)', () => {
  const mapped = mapFrozenClaim(facts({ provider: { externalRef: 'A&amp;B <x> "q" \'a\'\r\n' } }), SYNTHETIC_PACKAGE)
  assert.ok(mapped.ok)
  const text = mapped.bytes.toString('utf8')
  assert.ok(text.includes('<externalRef>A&amp;amp;B &lt;x&gt; &quot;q&quot; &apos;a&apos;&#xD;\n</externalRef>'))
  const check = validateMappedBytes(mapped.bytes, SYNTHETIC_PACKAGE)
  assert.ok(check.ok && check.leaves.includes('A&amp;B <x> "q" \'a\'\r\n'))
})

test('an XML 1.0-illegal character refuses with the path, never the value; nothing is stripped (R3)', () => {
  for (const bad of ['\u0001', '￾', '\uD800', 'ok\u0008']) {
    const mapped = mapFrozenClaim(facts({ payer: { externalRef: bad } }), SYNTHETIC_PACKAGE)
    assert.deepEqual(mapped, { ok: false, failures: [{ code: 'SCHEMA_INVALID', path: '/SyntheticClaim/payer/externalRef' }] })
  }
})

test('any unmapped mandatory field fails closed as MISSING_FIELD (T060)', () => {
  const decoded = decodedGolden()
  const broken = { ...decoded, payload: { ...decoded.payload, header: { ...decoded.payload.header, encounterId: undefined as unknown as string } } } as DecodedPayload
  assert.deepEqual(mapFrozenClaim(facts({ decoded: broken }), SYNTHETIC_PACKAGE), { ok: false, failures: [{ code: 'MISSING_FIELD', path: '/SyntheticClaim/header/encounterId' }] })
  const nulled = { ...decoded, payload: { ...decoded.payload, commercial: { ...decoded.payload.commercial, payerId: null as unknown as string } } } as DecodedPayload
  assert.deepEqual(mapFrozenClaim(facts({ decoded: nulled }), SYNTHETIC_PACKAGE), { ok: false, failures: [{ code: 'MISSING_FIELD', path: '/SyntheticClaim/commercial/payerId' }] })
})

test('line and diagnosis sequence stay contiguous; modifier order is preserved (T055–T057)', () => {
  const decoded = decodedGolden()
  const swapped = { ...decoded, payload: { ...decoded.payload, lines: [...decoded.payload.lines].reverse() } } as DecodedPayload
  const mapped = mapFrozenClaim(facts({ decoded: swapped }), SYNTHETIC_PACKAGE)
  assert.ok(!mapped.ok && mapped.failures.every((f) => f.code === 'SCHEMA_INVALID'))
  const tree = valueTreeOf(facts()) as { lines: { line: { modifiers: { modifier: string[] } }[] } }
  assert.deepEqual(tree.lines.line[0].modifiers.modifier, ['M2', 'M1'])
})

test('a V1 freeze maps its coding element as the null form', () => {
  const decoded = decodedGolden()
  const { coding: _coding, ...rest } = decoded.payload as Extract<DecodedPayload, { version: 'A6-PAYLOAD-2' }>['payload']
  const v1 = { version: 'A6-PAYLOAD-1', payload: { ...rest, schemaVersion: 'A6-PAYLOAD-1' }, moneyScale: 2 } as DecodedPayload
  const mapped = mapFrozenClaim(facts({ decoded: v1, submission: { ...goldenInput.submission, payloadSchemaVersion: 'A6-PAYLOAD-1' } }), SYNTHETIC_PACKAGE)
  assert.ok(mapped.ok && mapped.bytes.toString('utf8').includes('<coding null="true"/>'))
})

// ---- D9 / S1 — rows are counted, never values ------------------------------------------------------------------

const FAC = '00000000-0000-4000-8000-000000000003'
const PAY = '00000000-0000-4000-8000-000000000013'
const row = (id: string, value: string, target: { facilityId?: string; payerId?: string }, source: string = SYNTHETIC_BINDING_SOURCE): BindingRow => ({
  id,
  sourceSystem: source,
  externalValue: value,
  facilityId: target.facilityId ?? null,
  payerId: target.payerId ?? null,
})

test('S1: exactly one row is accepted; none is MISSING_FIELD; two or more is AMBIGUOUS_MAPPING even with identical values (T053, T054)', () => {
  const one = resolveSyntheticBinding([row('r1', 'P-1', { payerId: PAY })], 'PAYER', PAY)
  assert.ok(one.ok && one.binding.a29RowId === 'r1' && one.binding.externalValue === 'P-1')
  assert.deepEqual(resolveSyntheticBinding([], 'PROVIDER', FAC), { ok: false, failure: { code: 'MISSING_FIELD', path: '/SyntheticClaim/provider/externalRef' }, matchingRows: 0 })
  const distinct = [row('r1', 'P-1', { payerId: PAY }), row('r2', 'P-2', { payerId: PAY })]
  const identical = [row('r1', 'P-1', { payerId: PAY }), row('r2', 'P-1', { payerId: PAY })]
  const three = [...identical, row('r3', 'P-1', { payerId: PAY })]
  for (const rows of [distinct, identical, three, [...identical].reverse()]) {
    const answer = resolveSyntheticBinding(rows, 'PAYER', PAY)
    assert.deepEqual(answer, { ok: false, failure: { code: 'AMBIGUOUS_MAPPING', path: '/SyntheticClaim/payer/externalRef' }, matchingRows: rows.length })
  }
})

test('S1: rows of another source system or another target never match', () => {
  const rows = [row('r1', 'X', { payerId: PAY }, 'OTHER'), row('r2', 'Y', { facilityId: FAC }), row('r3', 'Z', { payerId: FAC })]
  assert.equal(resolveSyntheticBinding(rows, 'PAYER', PAY).ok, false)
  const provider = resolveSyntheticBinding(rows, 'PROVIDER', FAC)
  assert.ok(provider.ok && provider.binding.a29RowId === 'r2')
})

test('R1: the binding fingerprint changes with an edited value or another row, never with a touch', () => {
  const provider = resolveSyntheticBinding([row('r1', 'P-1', { facilityId: FAC })], 'PROVIDER', FAC)
  const payer = resolveSyntheticBinding([row('r2', 'Q-1', { payerId: PAY })], 'PAYER', PAY)
  assert.ok(provider.ok && payer.ok)
  const base = sourceBindingSha256(provider.binding, payer.binding)
  assert.equal(sourceBindingSha256({ ...provider.binding }, { ...payer.binding }), base)
  assert.notEqual(sourceBindingSha256({ ...provider.binding, externalValue: 'P-2' }, payer.binding), base)
  assert.notEqual(sourceBindingSha256({ ...provider.binding, a29RowId: 'r9' }, payer.binding), base)
  assert.notEqual(sourceBindingSha256(payer.binding, provider.binding), base)
})

// ---- R2 — the handoff identity -----------------------------------------------------------------------------------

const identity = (): DubaiMappingIdentity =>
  withIdentityDigest({
    contractVersion: 'A9-DUBAI-MAP-1',
    mappingTableVersion: 'MAP-TABLE-1',
    submissionId: '00000000-0000-4000-8000-000000000500',
    payloadSchemaVersion: 'A6-PAYLOAD-2',
    payloadSha256: 'a'.repeat(64),
    facilityId: FAC,
    messageFamily: 'CLAIM_SUBMISSION',
    mode: 'SYNTHETIC_FIXTURE',
    routeType: 'DUBAI_DHPO_ECLAIMLINK',
    environment: 'SANDBOX',
    routeCandidateContract: 'A9-ROUTE-SELECT-1',
    routeProfileVersionId: '00000000-0000-4000-8000-000000000600',
    routeFingerprintSha256: 'b'.repeat(64),
    schemaPackageId: 'SBN-SYNTHETIC-DUBAI-CLAIM-1',
    schemaPackageSha256: 'c'.repeat(64),
    sourceBindingSha256: 'd'.repeat(64),
    verdict: 'SYNTHETIC_CONFORMANT',
    outputSha256: (mapFrozenClaim(facts(), SYNTHETIC_PACKAGE) as { sha256: string }).sha256,
    outputByteLength: goldenOutput.length,
  })

test('R2: the identity has the exact key order and a recomputable digest (T101, T128)', () => {
  const value = identity()
  assert.deepEqual(Object.keys(value), [...DUBAI_MAPPING_IDENTITY_KEYS])
  const { mappingIdentitySha256, ...rest } = value
  assert.equal(mappingIdentitySha256Of(rest), mappingIdentitySha256)
})

test('R2: the documented A9.5 comparison refuses any single differing field and altered bytes (T102, T128)', () => {
  const accepted = identity()
  assert.equal(identityMatches(accepted, identity(), goldenOutput), true)
  for (const key of DUBAI_MAPPING_IDENTITY_KEYS) {
    const value = accepted[key]
    const changed = typeof value === 'number' ? value + 1 : `${String(value)}x`
    assert.equal(identityMatches(accepted, { ...accepted, [key]: changed } as DubaiMappingIdentity, goldenOutput), false, key)
  }
  const flipped = Buffer.from(goldenOutput)
  flipped[200] ^= 0x01
  assert.equal(identityMatches(accepted, identity(), flipped), false)
  assert.equal(identityMatches(accepted, identity(), null), false)
})

// ---- step 6 and R4 -------------------------------------------------------------------------------------------------

const candidate = (over: Record<string, unknown> = {}) =>
  ({
    contractVersion: 'A9-ROUTE-SELECT-1',
    organizationId: 'org',
    facilityId: FAC,
    routeType: 'DUBAI_DHPO_ECLAIMLINK',
    environment: 'SANDBOX',
    profileVersionId: 'v',
    profileFingerprintSha256: 'f',
    regulatoryProfileId: 'rp',
    status: 'ROUTE_CANDIDATE',
    reasons: [],
    transportAuthorized: false,
    evaluatedAt: '2026-12-10T00:00:00.000Z',
    ...over,
  }) as never

test('step 6: route, usability and scope failures in the fixed order (T036–T040)', () => {
  const frozen = { organizationId: 'org', facilityId: FAC, jurisdictionCode: 'AE-DU', facilityRegulatoryProfileId: 'rp' }
  assert.deepEqual(routeAndScopeFailures('DUBAI_DHPO_ECLAIMLINK', candidate(), frozen), [])
  assert.deepEqual(routeAndScopeFailures('CONTROLLED_SYNTHETIC', candidate({ regulatoryProfileId: null }), frozen), [{ code: 'ROUTE_MISMATCH', path: null }])
  assert.deepEqual(routeAndScopeFailures('DUBAI_DHPO_ECLAIMLINK', candidate({ status: 'NOT_SELECTABLE' }), frozen), [{ code: 'PROFILE_UNUSABLE', path: null }])
  assert.deepEqual(routeAndScopeFailures('DUBAI_DHPO_ECLAIMLINK', candidate({ regulatoryProfileId: 'other' }), frozen), [{ code: 'SCOPE_MISMATCH', path: null }])
  assert.deepEqual(routeAndScopeFailures('DUBAI_DHPO_ECLAIMLINK', candidate(), { ...frozen, jurisdictionCode: 'AE-AZ' }), [{ code: 'SCOPE_MISMATCH', path: null }])
  assert.deepEqual(
    routeAndScopeFailures('CONTROLLED_SYNTHETIC', candidate({ status: 'NOT_SELECTABLE', organizationId: 'x' }), frozen).map((f) => f.code),
    ['ROUTE_MISMATCH', 'PROFILE_UNUSABLE', 'SCOPE_MISMATCH'],
  )
})

test('R4: CODE_RIGHTS_BLOCKED only when frozen rights are known unavailable; SCHEMA_MISSING always (T063, T080)', () => {
  const rights = new Map([['ICD-10-CM', 'APPROVED'], ['CPT', 'BLOCKED']])
  assert.equal(codingRightsOutcome(['ICD-10-CM'], rights), 'KNOWN_AVAILABLE')
  assert.equal(codingRightsOutcome(['ICD-10-CM', 'CPT'], rights), 'KNOWN_UNAVAILABLE')
  assert.equal(codingRightsOutcome(['HCPCS-LEVEL-II'], rights), 'KNOWN_UNAVAILABLE')
  assert.equal(codingRightsOutcome(null, rights), 'UNKNOWN')
  assert.equal(codingRightsOutcome([], new Map()), 'KNOWN_AVAILABLE')
  assert.deepEqual(externalModeFailures('KNOWN_UNAVAILABLE').map((f) => f.code), ['CODE_RIGHTS_BLOCKED', 'SCHEMA_MISSING'])
  assert.deepEqual(externalModeFailures('UNKNOWN').map((f) => f.code), ['SCHEMA_MISSING'])
  assert.deepEqual(externalModeFailures('KNOWN_AVAILABLE').map((f) => f.code), ['SCHEMA_MISSING'])
})
