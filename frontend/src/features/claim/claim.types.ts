export type ClaimSummary = {
  id: string
  encounterId: string
  preClaimReadinessAssessmentId: string
  claimContractVersion: string
  handoffSchemaVersion: string
  createdByUserId: string
  createdAt: string
}

export type ClaimRead = ClaimSummary & {
  source: { validationRunId: string; readinessState: string }
}

export type ClaimList = { items: ClaimRead[] }

export type ClaimLine = {
  id: string
  claimId: string
  sequence: number
  removedAt: string | null
  source: {
    encounterActivityId: string
    serviceId: string | null
    procedureCodeId: string | null
    quantity: string
    unitCode: string | null
    modifierCodes: string[]
  }
  claimDiagnosisIds: string[]
}

export type ClaimDiagnosis = {
  id: string
  claimId: string
  encounterDiagnosisId: string
  sequence: number
  roleCode: string
  removedAt: string | null
  source: { diagnosisCodeId: string; code: string; displayName: string }
}

export type ClaimPricingLine = {
  claimLineId: string
  encounterActivityId: string
  lineSequenceAtEvaluation: number
  outcome: string
  tariffRateId: string | null
  unitTariffAmount: string | null
  quantityAtEvaluation: string
  extendedTariffAmount: string | null
  currencyCode: string | null
}

export type PricingRunSummary = {
  id: string
  claimId: string
  tariffScheduleVersionId: string
  evaluatedAt: string
  overallResult: string
  lineCount: number
  pricedCount: number
  currencyCode: string | null
  totalExtendedTariffAmount: string | null
}

export type PricingRun = PricingRunSummary & { lines: ClaimPricingLine[] }
export type CodingReceipt = {
  receiptId: string
  subjectKind: string
  targetId: string
  findingId: string
  masterCodeId: string
  decisionCode: string
  codeSystem: string | null
  codeSystemDatasetId: string | null
  releaseImportId: string | null
  referenceDatasetVersionId: string | null
  membershipId: string | null
}

export type RunCodingReceipts = {
  contractVersion: string
  validationRunId: string
  validatorVersion: string
  verificationStatus: 'VERIFIED_AS_RECORDED' | 'LEGACY_PROVENANCE_UNVERIFIED'
  manifest: null | {
    manifestId: string
    manifestSha256: string
    receiptCount: number
    receipts: CodingReceipt[]
  }
  evaluatedAt: string
}
