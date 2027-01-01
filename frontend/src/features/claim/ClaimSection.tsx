import { useCallback, useEffect, useState } from 'react'
import { ApiClientError } from '../../shared/api/client.ts'
import { describeApiFailure } from '../../shared/api/error-message.ts'
import { usePermission } from '../../shared/auth/usePermission.ts'
import { formatInstantPrecise } from '../../shared/format/date.ts'
import { useOrganization } from '../../shared/organization/useOrganization.ts'
import { Alert } from '../../shared/ui/Alert.tsx'
import { Button } from '../../shared/ui/Button.tsx'
import { EmptyState } from '../../shared/ui/EmptyState.tsx'
import { RecordSection } from '../../shared/ui/RecordSection.tsx'
import { Skeleton } from '../../shared/ui/Skeleton.tsx'
import { useA6Handoff } from '../readiness/readiness.queries.ts'
import type { PreClaimA6Handoff, ReadinessAssessment } from '../readiness/readiness.types.ts'
import { ClaimStructure } from './ClaimStructure.tsx'
import {
  claimKeys,
  useClaimDetail,
  useCreateClaim,
  useEncounterClaims,
  useRunCodingReceipts,
} from './claim.queries.ts'
import type { ClaimRead, RunCodingReceipts } from './claim.types.ts'
import { PricingHistory } from './PricingHistory.tsx'
import { useIsMutating, useMutationState, useQueryClient } from '@tanstack/react-query'
import {
  claimCreationAllowed,
  refreshRequiredConflict,
  readOnlyPricingHistoryAllowed,
  receiptConflict as hasReceiptConflict,
} from './claim-state.ts'

const secondaryButton = 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50'

function isInaccessible(error: unknown) {
  return error instanceof ApiClientError && (error.status === 403 || error.status === 404)
}

function isValidHandoff(
  value: PreClaimA6Handoff,
  assessmentId: string,
  assessmentRunId: string | undefined,
  encounterId: string,
): boolean {
  const referenceKeys = [
    'encounterActivityIds',
    'encounterDiagnosisIds',
    'eligibilityVerificationIds',
    'priorAuthorizationVersionIds',
    'authorizationLineIds',
    'evidenceRequirementIds',
    'evidenceArtifactVersionIds',
    'ruleVersionIds',
    'governingSourceVersionIds',
    'referenceDatasetVersionIds',
  ] as const
  const exactReferences = value?.exactReferences
  if (
    !value ||
    typeof value !== 'object' ||
    !value.validationRun ||
    !value.findingSummary ||
    !Array.isArray(value.findingRefs) ||
    !exactReferences ||
    !referenceKeys.every((key) =>
      Array.isArray(exactReferences[key]) &&
      exactReferences[key].every((id) => typeof id === 'string') &&
      new Set(exactReferences[key]).size === exactReferences[key].length,
    ) ||
    typeof value.readinessAssessmentId !== 'string' ||
    typeof value.validationRun.id !== 'string' ||
    typeof value.validationRun.validatorVersion !== 'string' ||
    typeof value.validationRun.evaluatedAt !== 'string' ||
    typeof value.validationRun.encounterId !== 'string' ||
    value.readinessAssessmentId !== assessmentId ||
    value.readinessState !== 'READY_FOR_REVIEW' ||
    value.validationRun.id !== assessmentRunId ||
    value.validationRun.encounterId !== encounterId ||
    !Number.isInteger(value.findingSummary.total) ||
    !Number.isInteger(value.findingSummary.pass) ||
    !Number.isInteger(value.findingSummary.warning) ||
    !Number.isInteger(value.findingSummary.restrict) ||
    !Number.isInteger(value.findingSummary.fail)
  ) return false

  if (value.schemaVersion === 'PreClaimA6HandoffV1') {
    return value.readinessPolicyVersion === 'A5-READY-1' && value.validationRun.validatorVersion === 'A5-VAL-1'
  }
  if (value.schemaVersion === 'PreClaimA6HandoffV2') {
    const receipts = value.codingReceipts
    return value.readinessPolicyVersion === 'A5-READY-2' &&
      value.validationRun.validatorVersion === 'A5-VAL-2' &&
      receipts !== null &&
      typeof receipts === 'object' &&
      Array.isArray(receipts.receipts) &&
      Number.isInteger(receipts.receiptCount) &&
      receipts.receiptCount === receipts.receipts.length &&
      typeof receipts.manifestId === 'string' &&
      receipts.manifestId.length > 0 &&
      typeof receipts.manifestSha256 === 'string' &&
      /^[a-f0-9]{64}$/i.test(receipts.manifestSha256) &&
      receipts.receipts.every((receipt) =>
        receipt !== null &&
        typeof receipt === 'object' &&
        typeof receipt.receiptId === 'string' &&
        typeof receipt.subjectKind === 'string' &&
        typeof receipt.targetId === 'string' &&
        typeof receipt.findingId === 'string' &&
        typeof receipt.decisionCode === 'string' &&
        ((receipt.subjectKind === 'DIAGNOSIS' && exactReferences.encounterDiagnosisIds.includes(receipt.targetId)) ||
          (receipt.subjectKind === 'PROCEDURE' && exactReferences.encounterActivityIds.includes(receipt.targetId))),
      ) &&
      new Set(receipts.receipts.map((receipt) => receipt.receiptId)).size === receipts.receipts.length
  }
  return false
}

function hasReceiptIntegrity(handoff: PreClaimA6Handoff, detail: RunCodingReceipts): boolean {
  if (handoff.schemaVersion !== 'PreClaimA6HandoffV2') return false
  const expected = handoff.codingReceipts
  const manifest = detail?.manifest
  if (
    !detail ||
    typeof detail !== 'object' ||
    detail.validationRunId !== handoff.validationRun.id ||
    detail.validatorVersion !== handoff.validationRun.validatorVersion ||
    detail.verificationStatus !== 'VERIFIED_AS_RECORDED' ||
    !manifest ||
    typeof manifest !== 'object' ||
    !Array.isArray(manifest.receipts) ||
    manifest.manifestId !== expected.manifestId ||
    manifest.manifestSha256 !== expected.manifestSha256 ||
    manifest.receiptCount !== expected.receiptCount ||
    manifest.receiptCount !== manifest.receipts.length ||
    manifest.receipts.length !== expected.receipts.length
  ) return false
  const actual = new Map(manifest.receipts.map((receipt) => [receipt.receiptId, receipt]))
  if (actual.size !== expected.receipts.length || new Set(expected.receipts.map((receipt) => receipt.receiptId)).size !== expected.receipts.length) return false
  return expected.receipts.every((receipt) => {
    const recorded = actual.get(receipt.receiptId)
    return recorded !== undefined &&
      recorded.subjectKind === receipt.subjectKind &&
      recorded.targetId === receipt.targetId &&
      recorded.findingId === receipt.findingId &&
      recorded.decisionCode === receipt.decisionCode &&
      recorded.codeSystemDatasetId === receipt.codeSystemDatasetId &&
      recorded.referenceDatasetVersionId === receipt.referenceDatasetVersionId &&
      recorded.membershipId === receipt.membershipId
  })
}

function claimBindingIsCurrent(claim: ClaimRead, handoff: PreClaimA6Handoff, encounterId: string) {
  return Boolean(claim && typeof claim === 'object' && claim.source && typeof claim.source === 'object') &&
    claim.id !== '' &&
    claim.encounterId === encounterId &&
    claim.preClaimReadinessAssessmentId === handoff.readinessAssessmentId &&
    claim.source.validationRunId === handoff.validationRun.id &&
    claim.source.readinessState === 'READY_FOR_REVIEW' &&
    claim.handoffSchemaVersion === handoff.schemaVersion
}

export function ClaimSection({
  encounterId,
  selectedAssessment,
  blocked,
}: {
  encounterId: string
  selectedAssessment: ReadinessAssessment | null
  blocked: boolean
}) {
  const { organizationId } = useOrganization()
  const { can } = usePermission()
  const client = useQueryClient()
  const canReadClaims = can('claim.read')
  const canReadHandoff = can('preClaimA6Handoff.read')
  const readablePricing = can('claimPricing.read')
  const claims = useEncounterClaims(organizationId, encounterId, canReadClaims)
  const claimHistory = canReadClaims && !isInaccessible(claims.error) ? claims.data : undefined
  const [openedClaimId, setOpenedClaimId] = useState('')
  const [createError, setCreateError] = useState('')
  const [showReceiptDetails, setShowReceiptDetails] = useState(false)
  const [pricingReset, setPricingReset] = useState(0)
  const [structureBusy, setStructureBusy] = useState(false)
  const [structureConflict, setStructureConflict] = useState(false)
  const [staleConflict, setStaleConflict] = useState(false)
  const [failedReceiptRunId, setFailedReceiptRunId] = useState('')
  const historyClaim = claimHistory?.find((claim) => claim.id === openedClaimId)
  const targetAssessmentId = historyClaim?.preClaimReadinessAssessmentId ?? selectedAssessment?.id ?? ''
  const handoffQuery = useA6Handoff(targetAssessmentId, canReadHandoff)
  const claimDetail = useClaimDetail(organizationId, openedClaimId, canReadClaims && openedClaimId !== '')
  const create = useCreateClaim(organizationId, encounterId)
  const pricingBusy = useIsMutating({
    mutationKey: claimKeys.pricingCreate(organizationId, openedClaimId),
    status: 'pending',
  }) > 0
  const pricingMutationErrors = useMutationState({
    filters: { mutationKey: claimKeys.pricingCreate(organizationId, openedClaimId) },
    select: (mutation) => mutation.state.error,
  })
  const latestPricingMutationError = pricingMutationErrors.at(-1)
  const uncertainPricingResult = latestPricingMutationError !== undefined &&
    (latestPricingMutationError instanceof TypeError ||
      (latestPricingMutationError instanceof ApiClientError && latestPricingMutationError.status >= 500))
  const onDataConflictChange = useCallback((blocked: boolean) => setStructureConflict(blocked), [])
  const handoff = handoffQuery.data
  const isSelectedAssessmentReady = selectedAssessment?.state === 'READY_FOR_REVIEW'
  const handoffValid = Boolean(
    canReadHandoff &&
    handoff &&
    targetAssessmentId &&
    isValidHandoff(handoff, targetAssessmentId, historyClaim?.source.validationRunId ?? selectedAssessment?.validationRunId, encounterId),
  )
  const receiptAccess = can('validationRun.read') && can('codingRelease.read')
  const handoffV2 = handoff?.schemaVersion === 'PreClaimA6HandoffV2' ? handoff : null
  const receipts = useRunCodingReceipts(
    organizationId,
    handoffV2?.validationRun.id ?? '',
    showReceiptDetails && Boolean(handoffV2) && receiptAccess,
  )
  const receiptDenied = isInaccessible(receipts.error)
  const receiptForbidden = receipts.error instanceof ApiClientError && receipts.error.status === 403
  const receiptData = receiptDenied ? undefined : receipts.data
  const receiptIntegrity = handoffV2 && receiptData ? hasReceiptIntegrity(handoffV2, receiptData) : null
  const currentReceiptRunId = handoffV2?.validationRun.id ?? ''
  useEffect(() => {
    if (receipts.isSuccess) {
      // oxlint-disable-next-line react/set-state-in-effect
      setFailedReceiptRunId('')
    } else if (
      receipts.error instanceof ApiClientError &&
      receipts.error.status !== 403 &&
      currentReceiptRunId !== ''
    ) {
      // oxlint-disable-next-line react/set-state-in-effect
      setFailedReceiptRunId(currentReceiptRunId)
    }
  }, [currentReceiptRunId, receipts.error, receipts.isSuccess])
  const receiptConflict = Boolean(handoffV2 && (hasReceiptConflict({
    receiptIntegrity,
    showDetails: showReceiptDetails,
    isFetching: receipts.isFetching,
    isError: receipts.isError,
    forbidden: receiptForbidden,
  }) || failedReceiptRunId === currentReceiptRunId))
  const bindingValid = Boolean(
    canReadClaims &&
    handoffValid &&
    handoff &&
    !handoffQuery.isError &&
    !claimDetail.isError &&
    (!openedClaimId || (
      claimDetail.data &&
      claimDetail.data.id === openedClaimId &&
      claimBindingIsCurrent(claimDetail.data, handoff, encounterId)
    )),
  )
  const openedAssessmentMatches = historyClaim
    ? (claimHistory ?? []).filter((claim) => claim.preClaimReadinessAssessmentId === historyClaim.preClaimReadinessAssessmentId)
    : []
  const contextIntegrityValid = handoffValid && bindingValid && !receiptConflict
  const writesBlocked = blocked || !bindingValid || receiptConflict || structureConflict || staleConflict || uncertainPricingResult ||
    create.isPending || create.isError || structureBusy || pricingBusy ||
    claimDetail.isFetching || claimDetail.isError || handoffQuery.isFetching || handoffQuery.isError ||
    openedAssessmentMatches.length > 1 || (Boolean(openedClaimId) && (!claimHistory || claims.isError || claims.isFetching || !canReadClaims))
  const matchingClaims = selectedAssessment
    ? (claimHistory ?? []).filter((claim) => claim.preClaimReadinessAssessmentId === selectedAssessment.id)
    : []
  const createPermitted = can('claim.create')
  const createAvailable = claimCreationAllowed({
    selectedAssessmentReady: Boolean(selectedAssessment && isSelectedAssessmentReady),
    openedClaimId,
    claimHistoryAvailable: Boolean(claimHistory),
    claimsError: claims.isError,
    matchingClaims: matchingClaims.length,
    createPermitted,
    contextIntegrityValid,
    handoffFetching: handoffQuery.isFetching,
    writesBlocked,
    blocked,
  })
  const handleStaleConflict = useCallback(async () => {
    setStaleConflict(true)
    const result = await handoffQuery.refetch()
    const freshValid = Boolean(result.data && isValidHandoff(
      result.data,
      targetAssessmentId,
      historyClaim?.source.validationRunId ?? selectedAssessment?.validationRunId,
      encounterId,
    ))
    setStaleConflict(!freshValid)
  }, [encounterId, handoffQuery, historyClaim?.source.validationRunId, selectedAssessment?.validationRunId, targetAssessmentId])
  const refreshUncertainPricing = async () => {
    await Promise.all([
      client.refetchQueries({ queryKey: claimKeys.detail(organizationId, openedClaimId), type: 'active' }),
      client.refetchQueries({ queryKey: claimKeys.pricingRuns(organizationId, openedClaimId), type: 'active' }),
    ])
    const detailState = client.getQueryState(claimKeys.detail(organizationId, openedClaimId))
    const runsState = client.getQueryState(claimKeys.pricingRuns(organizationId, openedClaimId))
    if (detailState?.status === 'success' && runsState?.status === 'success') {
      client.getMutationCache().findAll({ mutationKey: claimKeys.pricingCreate(organizationId, openedClaimId) })
        .forEach((mutation) => client.getMutationCache().remove(mutation))
    }
  }

  const structureChanged = () => {
    setShowReceiptDetails(false)
    setPricingReset((value) => value + 1)
    void client.invalidateQueries({ queryKey: claimKeys.pricingRuns(organizationId, openedClaimId) })
  }

  return (
    <RecordSection
      title="Claim"
      description="Create or open the claim bound to one exact readiness assessment, build its structure from eligible encounter sources, and inspect explicitly saved pricing runs."
    >
      {!canReadClaims && <Alert>Claim history is not available to you. Create is hidden until the encounter claim list can be read.</Alert>}
      {canReadClaims && claims.isPending && <Skeleton className="h-14 w-full" />}
      {claims.isError && <Alert tone="danger">Claim history could not be loaded. Refresh before creating or opening a claim.</Alert>}
      {claims.isError && canReadClaims && !isInaccessible(claims.error) && (
        <Button type="button" className={secondaryButton} disabled={claims.isFetching} onClick={() => void claims.refetch()}>
          Refresh claim history
        </Button>
      )}
      {canReadClaims && claimHistory && !claims.isError && (
        <div className="space-y-3">
          <h3 className="font-medium text-slate-950">Encounter claim history</h3>
          {claimHistory.length === 0 ? (
            <EmptyState title="No claims recorded for this encounter" />
          ) : (
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200">
              {claimHistory.map((claim) => (
                <li key={claim.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                  <span>
                    <span className="font-mono text-xs">{claim.id}</span>
                    <span className="ml-2 text-slate-600">
                      Assessment {claim.preClaimReadinessAssessmentId} · {claim.source.readinessState} · {formatInstantPrecise(claim.createdAt)}
                    </span>
                  </span>
                  <Button
                    type="button"
                    className={secondaryButton}
                    aria-pressed={openedClaimId === claim.id}
                    onClick={() => {
                      setCreateError('')
                      setShowReceiptDetails(false)
                      create.reset()
                      setOpenedClaimId(openedClaimId === claim.id ? '' : claim.id)
                    }}
                  >
                    {openedClaimId === claim.id ? 'Close claim' : 'Open claim'}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {selectedAssessment && openedClaimId && historyClaim?.preClaimReadinessAssessmentId !== selectedAssessment.id && (
        <p className="mt-4 text-sm text-slate-600">Close the opened claim to act on the separately selected assessment.</p>
      )}
      {selectedAssessment && (!openedClaimId || historyClaim?.preClaimReadinessAssessmentId === selectedAssessment.id) && (
        <div className="mt-4 space-y-3 rounded-md border border-slate-200 bg-slate-50 p-3">
          <p className="font-medium">Selected assessment</p>
          <p className="break-all text-xs text-slate-600">{selectedAssessment.id} · {selectedAssessment.state} · validation run {selectedAssessment.validationRunId}</p>
          {matchingClaims.length > 1 && <Alert tone="danger">Multiple claims match this assessment. Creation and editing are stopped; retain history and resolve the duplicate.</Alert>}
          {matchingClaims.length === 1 && (
            <p className="text-sm">A claim already exists for this assessment. Open the exact matching claim from encounter history.</p>
          )}
          {claims.isPending && <p className="text-sm text-slate-600">Waiting for encounter claim history before enabling create.</p>}
          {claims.isError && <p className="text-sm text-red-700">Claim creation is hidden because encounter history is unavailable.</p>}
          {!isSelectedAssessmentReady && <p className="text-sm text-amber-900">This assessment is not ready for review. Changes are unavailable.</p>}
          {!canReadHandoff && <Alert tone="danger">Handoff access is required to confirm this assessment before claim changes.</Alert>}
          {canReadHandoff && handoffQuery.isPending && <Skeleton className="h-10 w-full" />}
          {handoffQuery.isError && <Alert tone="danger">{describeApiFailure(handoffQuery.error, 'Pre-claim handoff')} Changes are unavailable until the handoff is refreshed.</Alert>}
          {handoffQuery.isError && (
            <Button type="button" className={secondaryButton} disabled={handoffQuery.isFetching} onClick={() => void handoffQuery.refetch()}>
              Refresh handoff
            </Button>
          )}
          {canReadHandoff && handoff && !handoffValid && <Alert tone="danger">The handoff does not match this assessment, validation run and encounter, or its versioned evidence is inconsistent. Changes are blocked.</Alert>}
          {handoffValid && handoff && (
            <div className="space-y-2 text-sm">
              <p>
                Handoff {handoff.schemaVersion} · {handoff.readinessPolicyVersion} · validated {formatInstantPrecise(handoff.validationRun.evaluatedAt)}
              </p>
              <p className="text-xs text-slate-600">
                Findings {handoff.findingSummary.total}: pass {handoff.findingSummary.pass} · warning {handoff.findingSummary.warning} · restrict {handoff.findingSummary.restrict} · fail {handoff.findingSummary.fail}
              </p>
              {handoff.schemaVersion === 'PreClaimA6HandoffV1' ? (
                <p className="text-xs text-slate-600">Legacy record · no coding receipts are inferred or displayed as verified.</p>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-slate-600">
                    Coding receipts: {handoff.codingReceipts.receiptCount} · manifest {handoff.codingReceipts.manifestId} · digest {handoff.codingReceipts.manifestSha256}
                  </p>
                  {!receiptAccess ? (
                    <p className="text-xs text-slate-600">Receipt details are hidden without both validationRun.read and codingRelease.read.</p>
                  ) : (
                    <Button type="button" className={secondaryButton} onClick={() => setShowReceiptDetails(!showReceiptDetails)}>
                      {showReceiptDetails ? 'Hide receipt details' : 'Show receipt details'}
                    </Button>
                  )}
                  {showReceiptDetails && receiptAccess && (
                    <>
                      {receipts.isPending && <Skeleton className="h-10 w-full" />}
                      {receiptForbidden && <Alert>Coding receipt details are unavailable with the current access. Cached details are hidden.</Alert>}
                      {receiptDenied && !receiptForbidden && <Alert tone="danger">The coding receipt record is unavailable. Claim changes are paused.</Alert>}
                      {receipts.isError && !receiptDenied && <Alert tone="danger">Coding receipt details could not be verified. Claim changes are paused.</Alert>}
                      {receiptData && (
                        <p className="text-xs text-slate-700">Verification status: {receiptData.verificationStatus}</p>
                      )}
                      {receiptData?.verificationStatus === 'LEGACY_PROVENANCE_UNVERIFIED' && (
                        <Alert tone="danger">This record has no verified coding manifest. Receipt-based edits are blocked.</Alert>
                      )}
                      {receiptData && receiptIntegrity === false && receiptData.verificationStatus !== 'LEGACY_PROVENANCE_UNVERIFIED' && (
                        <Alert tone="danger">Receipt integrity mismatch: run, manifest, digest or receipt data differs from the handoff. Resolve this before editing.</Alert>
                      )}
                      {receiptIntegrity && receiptData?.manifest?.receipts.map((receipt) => (
                        <div key={receipt.receiptId} className="rounded border border-slate-200 bg-white p-2 text-xs">
                          <span className="font-medium">{receipt.decisionCode}</span>
                          <span className="ml-2">{receipt.subjectKind} source {receipt.targetId}</span>
                          <span className="ml-2 text-slate-600">finding {receipt.findingId}</span>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          {createPermitted && canReadClaims && claimHistory && !claims.isError && matchingClaims.length === 0 && (
            <Button
              type="button"
              disabled={!createAvailable || create.isPending}
              onClick={() => {
                if (!selectedAssessment) return
                setCreateError('')
                create.mutate(selectedAssessment.id, {
                  onSuccess: (claim) => {
                    setOpenedClaimId(claim.id)
                  },
                  onError: (error) => {
                    if (error instanceof ApiClientError && error.code === 'CLAIM_ALREADY_EXISTS') {
                      setCreateError('A claim was created in another tab. Encounter history is refreshing; open the exact assessment match.')
                      void client.invalidateQueries({ queryKey: claimKeys.encounterClaims(organizationId, encounterId) })
                    } else {
                      setCreateError(describeApiFailure(error, 'Claim creation'))
                    }
                    if (refreshRequiredConflict(error)) void handleStaleConflict()
                  },
                })
              }}
            >
              {create.isPending ? 'Creating claim…' : 'Create claim'}
            </Button>
          )}
          {createError && <Alert tone="danger">{createError}</Alert>}
          {create.isError && (
            <Button
              type="button"
              className={secondaryButton}
              disabled={claims.isFetching}
              onClick={() => {
                void claims.refetch().then((result) => {
                  if (!result.isError) {
                    create.reset()
                    setCreateError('')
                  }
                })
              }}
            >
              Refresh encounter claims
            </Button>
          )}
        </div>
      )}

      {openedClaimId && (
        <div className="mt-4 space-y-4 rounded-md border border-slate-200 p-3">
          {!canReadHandoff && <Alert tone="danger">Handoff access is unavailable. The claim remains in history, but edits are blocked.</Alert>}
          {handoffQuery.isError && <Alert tone="danger">{describeApiFailure(handoffQuery.error, 'Pre-claim handoff')} Claim edits are blocked.</Alert>}
          {handoffQuery.isError && (
            <Button type="button" className={secondaryButton} disabled={handoffQuery.isFetching} onClick={() => void handoffQuery.refetch()}>
              Refresh handoff
            </Button>
          )}
          {claimDetail.isPending && <Skeleton className="h-12 w-full" />}
          {claimDetail.isError && <Alert tone="danger">{describeApiFailure(claimDetail.error, 'Claim')} Claim edits are paused.</Alert>}
          {claimDetail.data && openedAssessmentMatches.length > 1 && <Alert tone="danger">Multiple claims match this assessment. History remains readable, but edits are stopped.</Alert>}
          {claimDetail.data && !claimDetail.isError && !handoffQuery.isFetching && !bindingValid && <Alert tone="danger">Claim identity or current handoff binding does not match. The claim remains readable; edits are blocked.</Alert>}
          {uncertainPricingResult && (
            <Alert tone="danger">
              The pricing reply was lost or the server failed after the request. A run may have been saved. Writes are paused until the claim and run list refresh successfully.
              <Button type="button" className={`${secondaryButton} mt-2`} onClick={() => void refreshUncertainPricing()}>
                Refresh claim and pricing history
              </Button>
            </Alert>
          )}
          {claimDetail.data && readOnlyPricingHistoryAllowed(readablePricing, true, bindingValid) && (
            <PricingHistory
              key={`${organizationId}:${openedClaimId}:read-only`}
              organizationId={organizationId}
              claimId={openedClaimId}
              structureWritable={false}
              writesBlocked
              onStaleConflict={handleStaleConflict}
            />
          )}
          {handoffV2 && failedReceiptRunId === currentReceiptRunId && !showReceiptDetails && (
            <Alert tone="danger">A coding receipt check failed for this validation run. Claim changes remain paused until a later check succeeds.</Alert>
          )}
          {claimDetail.data && !claimDetail.isError && handoff && bindingValid && (
            <>
              <div>
                <h3 className="font-semibold">Claim {claimDetail.data.id}</h3>
                <p className="break-all text-xs text-slate-600">
                  Assessment {claimDetail.data.preClaimReadinessAssessmentId} · run {claimDetail.data.source.validationRunId} · {claimDetail.data.handoffSchemaVersion}
                </p>
              </div>
              <ClaimStructure
                key={`${organizationId}:${encounterId}:${openedClaimId}`}
                encounterId={encounterId}
                claimId={openedClaimId}
                handoff={handoff}
                writable={!writesBlocked}
                writesBlocked={writesBlocked}
                onBusyChange={setStructureBusy}
                onStructureChanged={structureChanged}
                onDataConflictChange={onDataConflictChange}
                onStaleConflict={handleStaleConflict}
              />
              <PricingHistory
                key={`${organizationId}:${openedClaimId}:${pricingReset}`}
                organizationId={organizationId}
                claimId={openedClaimId}
                structureWritable={!writesBlocked}
                writesBlocked={writesBlocked}
                onStaleConflict={handleStaleConflict}
              />
            </>
          )}
          {claimDetail.data && !claimDetail.isError && !bindingValid &&
            handoffQuery.error instanceof ApiClientError &&
            handoffQuery.error.status === 409 &&
            handoffQuery.error.code === 'READINESS_SUPERSEDED_BY_NEWER_VALIDATION' && (
              <ClaimStructure
                key={`${organizationId}:${encounterId}:${openedClaimId}:read-only`}
                encounterId={encounterId}
                claimId={openedClaimId}
                writable={false}
                writesBlocked
                onBusyChange={setStructureBusy}
                onStructureChanged={structureChanged}
                onDataConflictChange={onDataConflictChange}
                onStaleConflict={handleStaleConflict}
              />
            )}
        </div>
      )}
    </RecordSection>
  )
}
