// FE-04 — the A5.9 readiness contract. An assessment belongs to one exact ValidationRun and is derived by
// the server under A5-READY-1; the client sends no state, policy or counts. READY_FOR_REVIEW means human
// claim review may begin — never approved, ready to submit or accepted by a payer.
export type ReadinessAssessment = {
  id: string
  validationRunId: string
  readinessPolicyVersion: string
  state: string
  assessedAt: string
  createdAt: string
}

export type ReadinessReasonRef = { findingId: string; sequence: number; findingCode: string }

export type ReadinessAssessmentDetail = ReadinessAssessment & {
  reasons: {
    blockedFindings: ReadinessReasonRef[]
    restrictedFindings: ReadinessReasonRef[]
    warningFindings: ReadinessReasonRef[]
    passFindings: ReadinessReasonRef[]
  }
}

// The exact pre-claim handoff for a READY_FOR_REVIEW assessment: references and counts only. There is no
// claim, claim line, price, approver, payload or transmission in it.
export type PreClaimA6HandoffV1 = {
  schemaVersion: 'PreClaimA6HandoffV1'
  readinessAssessmentId: string
  readinessPolicyVersion: string
  readinessState: 'READY_FOR_REVIEW'
  assessedAt: string
  validationRun: { id: string; validatorVersion: string; evaluatedAt: string; encounterId: string }
  findingSummary: { total: number; pass: number; warning: number; restrict: number; fail: number }
  findingRefs: { id: string; sequence: number; layer: string; outcome: string; findingCode: string }[]
  exactReferences: Record<string, string[]>
}

export type HandoffCodingReceiptsV2 = {
  manifestId: string
  manifestSha256: string
  receiptCount: number
  receipts: {
    receiptId: string
    subjectKind: string
    targetId: string
    findingId: string
    decisionCode: string
    codeSystemDatasetId: string | null
    referenceDatasetVersionId: string | null
    membershipId: string | null
  }[]
}

export type PreClaimA6HandoffV2 = Omit<PreClaimA6HandoffV1, 'schemaVersion' | 'readinessPolicyVersion' | 'validationRun'> & {
  schemaVersion: 'PreClaimA6HandoffV2'
  readinessPolicyVersion: 'A5-READY-2'
  validationRun: Omit<PreClaimA6HandoffV1['validationRun'], 'validatorVersion'> & { validatorVersion: 'A5-VAL-2' }
  codingReceipts: HandoffCodingReceiptsV2
}

export type PreClaimA6Handoff = PreClaimA6HandoffV1 | PreClaimA6HandoffV2
