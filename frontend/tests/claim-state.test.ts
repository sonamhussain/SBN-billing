import assert from 'node:assert/strict'
import test from 'node:test'
import {
  claimCreationAllowed,
  pricingBusyForClaim,
  pricingOutcomeUnknown,
  pricingRunData,
  readOnlyPricingHistoryAllowed,
  receiptConflict,
  structureConflict,
} from '../src/features/claim/claim-state.ts'
import type { PricingRun } from '../src/features/claim/claim.types.ts'

const run = {
  id: 'run-1',
  claimId: 'claim-1',
  tariffScheduleVersionId: 'tariff-1',
  evaluatedAt: '2026-12-30T10:00:00Z',
  overallResult: 'PRICED',
  lineCount: 1,
  pricedCount: 1,
  currencyCode: 'AED',
  totalExtendedTariffAmount: '10',
  lines: [],
} satisfies PricingRun

test('403 access denial hides a created run total', () => {
  assert.equal(pricingRunData(true, { status: 403 }, undefined, run.id, run, (error) =>
    typeof error === 'object' && error !== null && 'status' in error && error.status === 403), undefined)
})

test('context integrity conflict disables claim creation', () => {
  assert.equal(claimCreationAllowed({
    selectedAssessmentReady: true,
    openedClaimId: '',
    claimHistoryAvailable: true,
    claimsError: false,
    matchingClaims: 0,
    createPermitted: true,
    contextIntegrityValid: false,
    handoffFetching: false,
    writesBlocked: true,
  }), false)
})

test('hiding receipt details does not clear an integrity failure', () => {
  assert.equal(receiptConflict({
    receiptIntegrity: false,
    showDetails: false,
    isFetching: false,
    isError: false,
    forbidden: false,
  }), true)
})

test('superseded handoff still permits read-only pricing history', () => {
  assert.equal(readOnlyPricingHistoryAllowed(true, true, false), true)
})

test('failed line loading blocks pricing and further edits', () => {
  assert.equal(structureConflict({
    linesError: true,
    diagnosesError: false,
    sourceError: false,
  }), true)
})

test('stale busy state from another claim does not disable the reopened claim', () => {
  assert.equal(pricingBusyForClaim({ claimId: 'old-claim', busy: true }, 'reopened-claim'), false)
})

test('only a 4xx answer proves that a pricing run was not saved', () => {
  const answered = (status: number) => Object.assign(new Error('refused'), { status, code: 'ANY' })
  assert.equal(pricingOutcomeUnknown(new TypeError('Failed to fetch')), true)
  assert.equal(pricingOutcomeUnknown(answered(502)), true)
  assert.equal(pricingOutcomeUnknown(answered(409)), false)
  assert.equal(pricingOutcomeUnknown(answered(403)), false)
})
