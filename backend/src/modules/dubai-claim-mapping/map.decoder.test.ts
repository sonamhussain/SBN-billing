import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeCanonicalPayload } from '../claim-payload/claim-payload.serializer.ts'
import type { CanonicalClaimPayloadV1 } from '../claim-payload/claim-payload.types.ts'
import { encodeCanonicalPayloadV2, type CanonicalClaimPayloadV2 } from '../claim-payload/claim-payload.v2.ts'
import { decodeFrozenPayload, moneyScaleOf } from './map.decoder.ts'

// A9.4 D4 — strict UTF-8, literal version dispatch and a byte-identical re-encode with the accepted A6 encoders
// (T013–T015, T058, T059, T067). Synthetic identifiers only.

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const v1 = (): CanonicalClaimPayloadV1 => ({
  schemaVersion: 'A6-PAYLOAD-1',
  header: {
    claimId: id(1),
    claimContractVersion: 'A6-CLAIM-1',
    handoffSchemaVersion: 'PreClaimA6HandoffV1',
    encounterId: id(2),
    serviceDate: '2026-06-15',
    facilityId: id(3),
    facilityRegulatoryProfileId: id(4),
    jurisdictionCode: 'AE-DU',
    assessedValidationRunId: id(5),
    readinessAssessmentId: id(6),
    readinessPolicyVersion: 'A5-READY-1',
    draftAssessmentId: id(7),
    draftContractVersion: 'A6-DRAFT-1',
    draftFingerprint: 'a'.repeat(64),
    pricingRunId: id(8),
    pricingContractVersion: 'A6-PRICE-1',
    approvalDecisionId: id(9),
  },
  commercial: { providerContractId: id(10), tariffScheduleId: id(11), tariffScheduleVersionId: id(12), payerId: id(13), tpaId: null, networkId: id(14), insuranceProductId: null, currencyCode: 'AED' },
  lines: [
    {
      claimLineId: id(21),
      sequence: 1,
      encounterActivityId: id(31),
      serviceId: null,
      procedureCodeId: id(41),
      quantity: '2.5000',
      unitCode: 'mL',
      modifierCodes: ['M2', 'M1'],
      pricingLineResultId: id(51),
      tariffRateId: id(61),
      unitTariffAmount: '125.2500',
      extendedAmount: '313.13',
      currencyCode: 'AED',
      claimDiagnosisIds: [id(71)],
    },
  ],
  diagnoses: [{ claimDiagnosisId: id(71), sequence: 1, encounterDiagnosisId: id(81), roleCode: 'PRINCIPAL', diagnosisCodeId: id(91) }],
  financial: { totalExtendedAmount: '313.13', currencyCode: 'AED' },
  evidence: {
    validationFindingIds: [],
    eligibilityVerificationIds: [],
    priorAuthorizationVersionIds: [],
    authorizationLineIds: [],
    evidenceRequirementIds: [],
    evidenceArtifactVersionIds: [],
    ruleVersionIds: [],
    governingSourceVersionIds: [],
    referenceDatasetVersionIds: [],
  },
  approval: { reviewContractVersion: 'A6-REVIEW-1', decisionId: id(9), reviewedAssessmentId: id(7), reviewFingerprint: 'b'.repeat(64), reviewerUserId: id(99) },
})

const v2 = (): CanonicalClaimPayloadV2 => ({
  ...v1(),
  schemaVersion: 'A6-PAYLOAD-2',
  coding: {
    manifestSha256: 'c'.repeat(64),
    diagnoses: [{ claimDiagnosisId: id(71), encounterDiagnosisId: id(81), receiptId: id(101), codeSystem: 'ICD-10-CM', referenceDatasetVersionId: id(111), membershipId: id(121), sourceRowSha256: 'd'.repeat(64) }],
    lines: [{ claimLineId: id(21), encounterActivityId: id(31), receiptId: id(102), codeSystem: 'CPT', referenceDatasetVersionId: id(112), membershipId: id(122), sourceRowSha256: 'e'.repeat(64) }],
  },
})

const reason = (bytes: Uint8Array) => {
  const r = decodeFrozenPayload(bytes)
  return r.ok ? `OK:${r.value.version}` : r.reason
}
const utf8 = (text: string) => Buffer.from(text, 'utf8')

test('A6-PAYLOAD-1 and A6-PAYLOAD-2 decode by their literal version, byte-identically (T013, T014)', () => {
  const one = encodeCanonicalPayload(v1(), 2).bytes
  const two = encodeCanonicalPayloadV2(v2(), 2).bytes
  const d1 = decodeFrozenPayload(one)
  const d2 = decodeFrozenPayload(two)
  assert.equal(d1.ok && d1.value.version, 'A6-PAYLOAD-1')
  assert.equal(d2.ok && d2.value.version, 'A6-PAYLOAD-2')
  assert.deepEqual(d1.ok && d1.value.payload, v1())
  assert.deepEqual(d2.ok && d2.value.payload, v2())
  assert.equal(d1.ok && d1.value.moneyScale, 2)
})

test('an unknown payload literal is refused, never guessed from the shape (T015)', () => {
  const text = encodeCanonicalPayload(v1(), 2).text
  assert.equal(reason(utf8(text.replace('"A6-PAYLOAD-1"', '"A6-PAYLOAD-3"'))), 'UNKNOWN_VERSION')
  // A V1 body labelled V2 is a V2 without a coding section: the V2 encoder refuses it.
  assert.equal(reason(utf8(text.replace('"A6-PAYLOAD-1"', '"A6-PAYLOAD-2"'))), 'REENCODE_REFUSED')
  // A V2 body labelled V1 carries an unrecognized field for V1 (T067).
  assert.equal(reason(utf8(encodeCanonicalPayloadV2(v2(), 2).text.replace('"A6-PAYLOAD-2"', '"A6-PAYLOAD-1"'))), 'REENCODE_REFUSED')
})

test('invalid UTF-8 and a byte-order mark are refused (R3)', () => {
  const good = encodeCanonicalPayload(v1(), 2).bytes
  assert.equal(reason(Buffer.concat([good.subarray(0, 10), Buffer.from([0xc3, 0x28]), good.subarray(10)])), 'INVALID_UTF8')
  assert.equal(reason(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), good])), 'NOT_JSON_OBJECT')
  assert.equal(reason(utf8('[]')), 'NOT_JSON_OBJECT')
})

test('malformed numbers are refused; decimals stay strings (T058)', () => {
  const text = encodeCanonicalPayload(v1(), 2).text
  assert.equal(reason(utf8(text.replace('"quantity":"2.5000"', '"quantity":"2.5e0"'))), 'REENCODE_REFUSED')
  assert.equal(reason(utf8(text.replace('"quantity":"2.5000"', '"quantity":"02.5000"'))), 'REENCODE_REFUSED')
  assert.equal(reason(utf8(text.replace('"quantity":"2.5000"', '"quantity":2.5'))), 'REENCODE_REFUSED')
  assert.equal(reason(utf8(text.replace('"extendedAmount":"313.13"', '"extendedAmount":"313.1"'))), 'REENCODE_REFUSED')
  assert.equal(reason(utf8(text.replace('"extendedAmount":"313.13"', '"extendedAmount":"-0.00"'))), 'REENCODE_REFUSED')
  assert.equal(reason(utf8(text.replaceAll('"313.13"', '"1e3"'))), 'MONEY_SCALE')
  assert.equal(reason(utf8(text.replace('"sequence":1', '"sequence":1e0'))), 'REENCODE_MISMATCH')
  assert.equal(moneyScaleOf('10'), 0)
  assert.equal(moneyScaleOf('10.1234'), 4)
  assert.equal(moneyScaleOf('10.12345'), null)
  assert.equal(moneyScaleOf(10), null)
})

test('unexpected, missing and duplicated fields are refused (T067)', () => {
  const text = encodeCanonicalPayload(v1(), 2).text
  assert.equal(reason(utf8(text.replace('"currencyCode":"AED"}', '"currencyCode":"AED","extra":"x"}'))), 'REENCODE_REFUSED')
  assert.equal(reason(utf8(text.replace('"tpaId":null,', ''))), 'REENCODE_REFUSED')
  // A duplicated key parses (the last wins), but the re-encode differs from the frozen bytes.
  assert.equal(reason(utf8(text.replace('"tpaId":null,', '"tpaId":null,"tpaId":null,'))), 'REENCODE_MISMATCH')
  // Reformatted but equal JSON is not the frozen byte sequence.
  assert.equal(reason(utf8(JSON.stringify(JSON.parse(text), null, 1))), 'REENCODE_MISMATCH')
})

test('null and missing remain distinguished (T059)', () => {
  const text = encodeCanonicalPayload(v1(), 2).text
  assert.equal(reason(utf8(text.replace('"tpaId":null', '"tpaId":""'))), 'REENCODE_REFUSED')
  assert.equal(reason(utf8(text.replace('"unitCode":"mL"', '"unitCode":null'))), 'OK:A6-PAYLOAD-1')
})
