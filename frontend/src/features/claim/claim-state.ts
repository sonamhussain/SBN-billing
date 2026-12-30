import type { PricingRun } from './claim.types.ts'

export function pricingRunData(
  readable: boolean,
  selectedError: unknown,
  selectedData: PricingRun | undefined,
  selectedRunId: string,
  createdRun: PricingRun | null,
  isInaccessible: (error: unknown) => boolean,
) {
  if (!readable || (selectedError !== undefined && isInaccessible(selectedError))) return undefined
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
}) {
  return selectedAssessmentReady &&
    openedClaimId === '' &&
    claimHistoryAvailable &&
    !claimsError &&
    matchingClaims === 0 &&
    createPermitted &&
    contextIntegrityValid &&
    !handoffFetching &&
    !writesBlocked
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
