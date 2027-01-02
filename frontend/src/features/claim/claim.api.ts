import { apiRequest } from '../../shared/api/client.ts'
import type {
  ClaimDiagnosis,
  ClaimLine,
  ClaimList,
  ClaimRead,
  ClaimSummary,
  PricingRun,
  PricingRunSummary,
  RunCodingReceipts,
} from './claim.types.ts'

export const listEncounterClaims = (encounterId: string, signal?: AbortSignal) =>
  apiRequest<ClaimList>(`/api/encounters/${encounterId}/claims`, { signal })

export const createClaim = (assessmentId: string) =>
  apiRequest<ClaimSummary>(`/api/pre-claim-readiness-assessments/${assessmentId}/claims`, { method: 'POST', body: '{}' })

export const getClaim = (claimId: string, signal?: AbortSignal) => apiRequest<ClaimRead>(`/api/claims/${claimId}`, { signal })
export const listClaimLines = (claimId: string, signal?: AbortSignal) => apiRequest<{ items: ClaimLine[] }>(`/api/claims/${claimId}/lines`, { signal })
export const addClaimLine = (claimId: string, encounterActivityId: string) =>
  apiRequest<ClaimLine>(`/api/claims/${claimId}/lines`, { method: 'POST', body: JSON.stringify({ encounterActivityId }) })
export const reorderClaimLines = (claimId: string, claimLineIds: string[]) =>
  apiRequest<{ items: ClaimLine[] }>(`/api/claims/${claimId}/lines/order`, { method: 'PUT', body: JSON.stringify({ claimLineIds }) })
export const removeClaimLine = (lineId: string) =>
  apiRequest<ClaimLine>(`/api/claim-lines/${lineId}/remove`, { method: 'POST', body: '{}' })
export const setClaimLineDiagnoses = (lineId: string, claimDiagnosisIds: string[]) =>
  apiRequest<ClaimLine>(`/api/claim-lines/${lineId}/diagnosis-pointers`, { method: 'PUT', body: JSON.stringify({ claimDiagnosisIds }) })

export const listClaimDiagnoses = (claimId: string, signal?: AbortSignal) =>
  apiRequest<{ items: ClaimDiagnosis[] }>(`/api/claims/${claimId}/diagnoses`, { signal })
export const addClaimDiagnosis = (claimId: string, encounterDiagnosisId: string, roleCode: string) =>
  apiRequest<ClaimDiagnosis>(`/api/claims/${claimId}/diagnoses`, {
    method: 'POST',
    body: JSON.stringify({ encounterDiagnosisId, roleCode }),
  })
export const reorderClaimDiagnoses = (claimId: string, claimDiagnosisIds: string[]) =>
  apiRequest<{ items: ClaimDiagnosis[] }>(`/api/claims/${claimId}/diagnoses/order`, {
    method: 'PUT',
    body: JSON.stringify({ claimDiagnosisIds }),
  })
export const removeClaimDiagnosis = (claimDiagnosisId: string) =>
  apiRequest<ClaimDiagnosis>(`/api/claim-diagnoses/${claimDiagnosisId}/remove`, { method: 'POST', body: '{}' })

export const listPricingRuns = (claimId: string, signal?: AbortSignal) =>
  apiRequest<{ items: PricingRunSummary[] }>(`/api/claims/${claimId}/pricing-runs`, { signal })
export const createPricingRun = (claimId: string) =>
  apiRequest<PricingRun>(`/api/claims/${claimId}/pricing-runs`, { method: 'POST', body: '{}' })
export const getPricingRun = (pricingRunId: string, signal?: AbortSignal) =>
  apiRequest<PricingRun>(`/api/claim-pricing-runs/${pricingRunId}`, { signal })
export const getRunCodingReceipts = (runId: string, signal?: AbortSignal) =>
  apiRequest<RunCodingReceipts>(`/api/validation-runs/${runId}/coding-receipts`, { signal })
