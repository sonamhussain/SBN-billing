import type { PricingRun } from './claim.types.ts'

export function pricingRunData(
  readable: boolean,
  selectedError: unknown,
  selectedData: PricingRun | undefined,
  selectedRunId: string,
  createdRun: PricingRun | null,
  isInaccessible: (error: unknown) => boolean,
  runsInaccessible: boolean,
) {
  if (!readable || runsInaccessible || (selectedError !== undefined && isInaccessible(selectedError))) return undefined
  return selectedData ?? (createdRun?.id === selectedRunId ? createdRun : undefined)
}

export function claimCreationAllowed({
  selectedAssessmentReady,
  openedClaimId,
  claimHistoryAvailable,
  claimsError,
  matchingClaims,
  createPermitted,
  contextIntegrityValid,
  handoffFetching,
  writesBlocked,
  blocked,
}: {
  selectedAssessmentReady: boolean
  openedClaimId: string
  claimHistoryAvailable: boolean
  claimsError: boolean
  matchingClaims: number
  createPermitted: boolean
  contextIntegrityValid: boolean
  handoffFetching: boolean
  writesBlocked: boolean
  blocked: boolean
}) {
  return selectedAssessmentReady &&
    openedClaimId === '' &&
    claimHistoryAvailable &&
    !claimsError &&
    matchingClaims === 0 &&
    createPermitted &&
    contextIntegrityValid &&
    !handoffFetching &&
    !writesBlocked &&
    !blocked
}

export function receiptConflict({
  receiptIntegrity,
  showDetails,
  isFetching,
  isError,
  forbidden,
}: {
  receiptIntegrity: boolean | null
  showDetails: boolean
  isFetching: boolean
  isError: boolean
  forbidden: boolean
}) {
  return receiptIntegrity === false ||
    (showDetails && (isFetching || (isError && !forbidden)))
}

export function readOnlyPricingHistoryAllowed(
  readable: boolean,
  claimDetailAvailable: boolean,
  bindingValid: boolean,
) {
  return readable && claimDetailAvailable && !bindingValid
}

export function structureConflict({
  linesError,
  diagnosesError,
  sourceError,
}: {
  linesError: boolean
  diagnosesError: boolean
  sourceError: boolean
}) {
  return linesError || diagnosesError || sourceError
}

export function pricingBusyForClaim(
  busyState: { claimId: string; busy: boolean },
  activeClaimId: string,
) {
  return busyState.claimId === activeClaimId && busyState.busy
}

function conflictCode(error: unknown) {
  if (!(error instanceof Error) || !('status' in error) || error.status !== 409 || !('code' in error)) return ''
  return String(error.code)
}

export function refreshRequiredConflict(error: unknown) {
  return ['READINESS_SUPERSEDED_BY_NEWER_VALIDATION', 'VALIDATION_RUN_RECENCY_AMBIGUOUS', 'CLAIM_BINDING_INTEGRITY_CONFLICT']
    .includes(conflictCode(error))
}

export function sourceNotInHandoff(error: unknown) {
  return conflictCode(error) === 'CLAIM_SOURCE_NOT_IN_HANDOFF'
}

// Only a 4xx answer says that the server refused the request and saved nothing. After a lost connection or a server
// error the run may have been saved.
export function pricingOutcomeUnknown(error: unknown) {
  if (!(error instanceof Error) || !('status' in error) || typeof error.status !== 'number') return true
  return error.status < 400 || error.status >= 500
}
