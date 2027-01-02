import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ApiClientError } from '../../shared/api/client.ts'
import { describeApiFailure } from '../../shared/api/error-message.ts'
import { usePermission } from '../../shared/auth/usePermission.ts'
import { refreshRequiredConflict, structureConflict as hasStructureConflict } from './claim-state.ts'
import { useOrganization } from '../../shared/organization/useOrganization.ts'
import { useEncounterActivities } from '../encounter-activity/encounter-activity.queries.ts'
import type { EncounterActivity } from '../encounter-activity/encounter-activity.types.ts'
import { useProcedureCodeName, useServiceName } from '../encounter-lookups/encounter-lookups.queries.ts'
import { useEncounterDiagnoses } from '../encounter-diagnosis/encounter-diagnosis.queries.ts'
import type { EncounterDiagnosis } from '../encounter-diagnosis/encounter-diagnosis.types.ts'
import { Alert } from '../../shared/ui/Alert.tsx'
import { Button } from '../../shared/ui/Button.tsx'
import { Dialog } from '../../shared/ui/Dialog.tsx'
import { EmptyState } from '../../shared/ui/EmptyState.tsx'
import { ReorderableList } from '../../shared/ui/ReorderableList.tsx'
import { Skeleton } from '../../shared/ui/Skeleton.tsx'
import { claimKeys, useClaimDiagnoses, useClaimLines, useClaimSourceConflict, useClaimStructureMutations } from './claim.queries.ts'
import { listClaimDiagnoses, listClaimLines } from './claim.api.ts'
import type { ClaimDiagnosis, ClaimLine } from './claim.types.ts'
import type { PreClaimA6Handoff } from '../readiness/readiness.types.ts'

const secondaryButton = 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
const roleCodes = ['PRIMARY', 'SECONDARY', 'ADMITTING'] as const

function isInaccessible(error: unknown) {
  return error instanceof ApiClientError && (error.status === 403 || error.status === 404)
}

function ActivitySource({ activity }: { activity: EncounterActivity }) {
  const service = useServiceName(activity.serviceId)
  const procedure = useProcedureCodeName(activity.procedureCodeId)
  return (
    <span>
      {[service, procedure].filter(Boolean).join(' · ') || 'Source label unavailable'} · quantity {activity.quantity}
      {activity.unitCode ? ` ${activity.unitCode}` : ''}{activity.modifierCodes.length ? ` · modifiers ${activity.modifierCodes.join(', ')}` : ''}
    </span>
  )
}

function LineRow({
  line,
  activeDiagnoses,
  disabled,
  canUpdate,
  linkDisabled,
  sourceEligible,
  onRemove,
  onOpenPointers,
}: {
  line: ClaimLine
  activeDiagnoses: ClaimDiagnosis[]
  disabled: boolean
  canUpdate: boolean
  linkDisabled: boolean
  sourceEligible: boolean
  onRemove: () => Promise<void>
  onOpenPointers: (trigger: HTMLButtonElement) => void
}) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const { can } = usePermission()
  const service = useServiceName(line.source.serviceId)
  const procedure = useProcedureCodeName(line.source.procedureCodeId)
  const diagnosisText = line.claimDiagnosisIds
    .map((id) => activeDiagnoses.find((diagnosis) => diagnosis.id === id))
    .filter((diagnosis): diagnosis is ClaimDiagnosis => diagnosis !== undefined)
    .map((diagnosis) => `${diagnosis.source.code} ${diagnosis.source.displayName}`)

  return (
    <div className="space-y-2 p-3 text-sm">
      <div>
        <p className="font-medium">Line {line.sequence}</p>
        <p className="text-slate-700">
          {[service, procedure].filter(Boolean).join(' · ') || 'Source label unavailable'} · quantity {line.source.quantity}
          {line.source.unitCode ? ` ${line.source.unitCode}` : ''}{line.source.modifierCodes.length ? ` · modifiers ${line.source.modifierCodes.join(', ')}` : ''}
        </p>
        <p className="break-all text-xs text-slate-500">Source activity: {line.source.encounterActivityId}</p>
        {!sourceEligible && <p className="text-xs text-amber-900">This existing source is not present in the selected handoff. New edits remain subject to server validation.</p>}
        <p className="text-xs text-slate-600">Linked diagnoses: {diagnosisText.join('; ') || 'None'}</p>
      </div>
      {canUpdate && (
        <div className="flex flex-wrap gap-2">
          {can('claimLine.update') && can('claimDiagnosis.read') && (
            <Button type="button" className={secondaryButton} disabled={linkDisabled} onClick={(event) => onOpenPointers(event.currentTarget)}>Link diagnoses</Button>
          )}
          {can('claimLine.update') && (
            <Dialog
              trigger={<Button type="button" className={secondaryButton} disabled={disabled}>Remove line</Button>}
              title="Remove claim line"
              open={confirmOpen}
              onOpenChange={setConfirmOpen}
            >
              <p className="text-sm text-slate-700">
                Remove this claim row? Its diagnosis links ({diagnosisText.join('; ') || 'none'}; IDs {line.claimDiagnosisIds.join(', ') || 'none'}) will end with it. The encounter activity remains unchanged.
              </p>
              <Button
                type="button"
                className="mt-4"
                disabled={disabled}
                onClick={async () => {
                  await onRemove()
                  setConfirmOpen(false)
                }}
              >
                Confirm removal
              </Button>
            </Dialog>
          )}
        </div>
      )}
    </div>
  )
}

export function ClaimStructure({
  encounterId,
  claimId,
  handoff,
  writable,
  writesBlocked,
  onBusyChange,
  onStructureChanged,
  onDataConflictChange,
  onStaleConflict,
  onRefreshHandoff,
}: {
  encounterId: string
  claimId: string
  handoff?: PreClaimA6Handoff
  writable: boolean
  writesBlocked: boolean
  onBusyChange: (busy: boolean) => void
  onStructureChanged: () => void
  onDataConflictChange: (blocked: boolean) => void
  onStaleConflict: () => Promise<void>
  onRefreshHandoff: () => Promise<PreClaimA6Handoff | undefined>
}) {
  const { organizationId } = useOrganization()
  const { can } = usePermission()
  const client = useQueryClient()
  const canReadLines = can('claimLine.read')
  const canReadDiagnoses = can('claimDiagnosis.read')
  const lines = useClaimLines(organizationId, claimId, canReadLines)
  const diagnoses = useClaimDiagnoses(organizationId, claimId, canReadDiagnoses)
  const activities = useEncounterActivities(encounterId, can('encounterActivity.read'))
  const encounterDiagnoses = useEncounterDiagnoses(encounterId, can('encounterDiagnosis.read'))
  const mutations = useClaimStructureMutations(organizationId, claimId, encounterId)
  const sourceConflict = useClaimSourceConflict(organizationId, claimId)
  const [roleCode, setRoleCode] = useState<(typeof roleCodes)[number] | ''>('')
  const [newDiagnosisId, setNewDiagnosisId] = useState('')
  const [notice, setNotice] = useState('')
  const [failure, setFailure] = useState('')
  const [removeDiagnosisId, setRemoveDiagnosisId] = useState('')
  const [pointerLine, setPointerLine] = useState<ClaimLine | null>(null)
  const [pointerBaseline, setPointerBaseline] = useState<{ line: ClaimLine; diagnoses: ClaimDiagnosis[] } | null>(null)
  const [pointerIds, setPointerIds] = useState<string[]>([])
  const [confirmClear, setConfirmClear] = useState(false)
  const [pointerNotice, setPointerNotice] = useState('')
  const pointerTriggerRef = useRef<HTMLButtonElement>(null)

  const busy = [
    mutations.addLine,
    mutations.reorderLines,
    mutations.removeLine,
    mutations.addDiagnosis,
    mutations.reorderDiagnoses,
    mutations.removeDiagnosis,
    mutations.setLineDiagnoses,
  ].some((mutation) => mutation.isPending)
  const canReadActivities = can('encounterActivity.read')
  const canReadEncounterDiagnoses = can('encounterDiagnosis.read')
  const activeActivitiesResult = canReadActivities && !isInaccessible(activities.error) ? activities.data : undefined
  const activeSourcesResult = canReadEncounterDiagnoses && !isInaccessible(encounterDiagnoses.error) ? encounterDiagnoses.data : undefined
  const activeLinesResult = canReadLines && !isInaccessible(lines.error) ? lines.data : undefined
  const activeDiagnosesResult = canReadDiagnoses && !isInaccessible(diagnoses.error) ? diagnoses.data : undefined
  const readsForbidden = [activities.error, encounterDiagnoses.error, lines.error, diagnoses.error].some(
    (error) => error instanceof ApiClientError && (error.status === 403 || error.status === 404),
  )
  const hasSourceError = activities.isError || encounterDiagnoses.isError
  const dataConflict = hasStructureConflict({
    linesError: lines.isError,
    diagnosesError: diagnoses.isError,
    sourceError: hasSourceError,
  })
  const editBlocked = !writable || writesBlocked || busy || hasSourceError
  const linesBlocked = editBlocked || !canReadLines || lines.isFetching || lines.isError
  const diagnosesBlocked = editBlocked || !canReadDiagnoses || diagnoses.isFetching || diagnoses.isError
  const pointersBlocked = editBlocked || linesBlocked || diagnosesBlocked
  const activityRefs = handoff?.exactReferences.encounterActivityIds ?? []
  const diagnosisRefs = handoff?.exactReferences.encounterDiagnosisIds ?? []
  const activeActivities = (activeActivitiesResult ?? []).filter((item) => item.removedAt === null && activityRefs.includes(item.id))
  const activeSources = (activeSourcesResult ?? []).filter((item) => diagnosisRefs.includes(item.id))
  const activeLines = activeLinesResult ?? []
  const activeClaimDiagnoses = activeDiagnosesResult ?? []
  const availableActivities = activeActivities.filter((item) => !activeLines.some((line) => line.source.encounterActivityId === item.id))
  const availableDiagnoses = activeSources.filter((item) => !activeClaimDiagnoses.some((diagnosis) => diagnosis.encounterDiagnosisId === item.id))
  const missingActivities = activeActivitiesResult ? activityRefs.filter((id) => !activeActivities.some((item) => item.id === id)) : []
  const missingDiagnoses = activeSourcesResult ? diagnosisRefs.filter((id) => !activeSources.some((item) => item.id === id)) : []
  const sourceLoading = (canReadActivities && activities.isPending) || (canReadEncounterDiagnoses && encounterDiagnoses.isPending)
  const diagnosisSourceWritable = writable && !writesBlocked && canReadDiagnoses && canReadEncounterDiagnoses &&
    !diagnoses.isError && !encounterDiagnoses.isError && diagnoses.data !== undefined && encounterDiagnoses.data !== undefined
  const activitySourceWritable = writable && !writesBlocked && canReadLines && canReadActivities &&
    !lines.isError && !activities.isError && lines.data !== undefined && activities.data !== undefined

  useEffect(() => {
    onDataConflictChange(dataConflict)
    return () => onDataConflictChange(false)
  }, [dataConflict, onDataConflictChange])

  // Messages stand at the top of this section while the rows being edited can be far below, so each new message is
  // scrolled into view. withFailure clears the old one first, so the same message shown again scrolls again.
  const messagesRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!failure && !notice) return
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    messagesRef.current?.scrollIntoView?.({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'nearest' })
  }, [failure, notice])

  const withFailure = async (action: () => Promise<void>) => {
    setFailure('')
    setNotice('')
    onBusyChange(true)
    try {
      await action()
    } catch (error) {
      setFailure(describeApiFailure(error, 'Claim structure'))
      if (refreshRequiredConflict(error)) await onStaleConflict()
      try {
        await reloadStructure()
        onStructureChanged()
      } catch (refreshError) {
        setFailure(`${describeApiFailure(error, 'Claim structure')} Claim records could not be refreshed: ${describeApiFailure(refreshError, 'Refresh')}`)
        onStructureChanged()
      }
    } finally {
      onBusyChange(false)
    }
  }

  const reloadStructure = async ({
    lines: reloadLines = canReadLines,
    diagnoses: reloadDiagnoses = canReadDiagnoses,
  }: { lines?: boolean; diagnoses?: boolean } = {}) => {
    const [freshLines, freshDiagnoses] = await Promise.all([
      reloadLines && canReadLines
        ? listClaimLines(claimId).then((response) => response.items.filter((line) => line.removedAt === null))
        : Promise.resolve(activeLines),
      reloadDiagnoses && canReadDiagnoses
        ? listClaimDiagnoses(claimId).then((response) => response.items.filter((diagnosis) => diagnosis.removedAt === null))
        : Promise.resolve(activeClaimDiagnoses),
    ])
    if (reloadLines && canReadLines) client.setQueryData(claimKeys.lines(organizationId, claimId), freshLines)
    if (reloadDiagnoses && canReadDiagnoses) client.setQueryData(claimKeys.diagnoses(organizationId, claimId), freshDiagnoses)
    return { freshLines, freshDiagnoses }
  }

  const refreshSources = async () => {
    const [freshLines, freshDiagnoses, freshActivities, freshSources] = await Promise.all([
      canReadLines ? lines.refetch() : null,
      canReadDiagnoses ? diagnoses.refetch() : null,
      canReadActivities ? activities.refetch() : null,
      canReadEncounterDiagnoses ? encounterDiagnoses.refetch() : null,
    ])
    if (sourceConflict.sourceIds.length === 0) return
    if ([freshLines, freshDiagnoses, freshActivities, freshSources].some((result) => result?.isError)) return
    const freshHandoff = await onRefreshHandoff()
    if (!freshHandoff) return
    const { encounterActivityIds, encounterDiagnosisIds } = freshHandoff.exactReferences
    const offered = [
      ...(freshActivities?.data ?? []).filter((item) => item.removedAt === null && encounterActivityIds.includes(item.id)),
      ...(freshSources?.data ?? []).filter((item) => encounterDiagnosisIds.includes(item.id)),
    ]
    if (offered.some((item) => sourceConflict.sourceIds.includes(item.id))) return
    sourceConflict.release()
    mutations.addLine.reset()
    mutations.addDiagnosis.reset()
    setFailure('')
  }

  const reorder = (kind: 'line' | 'diagnosis', id: string, toIndex: number) =>
    withFailure(async () => {
      const currentIds = kind === 'line' ? activeLines.map((item) => item.id) : activeClaimDiagnoses.map((item) => item.id)
      const { freshLines, freshDiagnoses } = await reloadStructure({ lines: true, diagnoses: kind === 'diagnosis' })
      const freshIds = kind === 'line' ? freshLines.map((item) => item.id) : freshDiagnoses.map((item) => item.id)
      if (new Set(freshIds).size !== freshIds.length) {
        setNotice('The active structure contains duplicate row IDs. Reordering is blocked until the claim is refreshed and resolved.')
        return
      }
      if (JSON.stringify(currentIds) !== JSON.stringify(freshIds)) {
        setNotice('The structure changed while you were viewing it. The current order is loaded; review it and move the row again to confirm.')
        onStructureChanged()
        return
      }
      const index = freshIds.indexOf(id)
      if (index < 0 || toIndex < 0 || toIndex >= freshIds.length || toIndex === index) return
      const reordered = freshIds.filter((other) => other !== id)
      reordered.splice(toIndex, 0, id)
      if (kind === 'line') await mutations.reorderLines.mutateAsync(reordered)
      else await mutations.reorderDiagnoses.mutateAsync(reordered)
      onStructureChanged()
    })

  const openPointers = (line: ClaimLine) =>
    withFailure(async () => {
      const { freshLines, freshDiagnoses } = await reloadStructure({ lines: true, diagnoses: true })
      const latest = freshLines.find((item) => item.id === line.id)
      if (!latest) {
        setNotice('This line is no longer active. The current structure has been refreshed.')
        return
      }
      setPointerLine(latest)
      setPointerBaseline({ line: latest, diagnoses: freshDiagnoses })
      setPointerIds(latest.claimDiagnosisIds)
      setPointerNotice('')
      setConfirmClear(false)
    })

  const savePointers = () =>
    withFailure(async () => {
      if (!pointerLine || !pointerBaseline) return
      const { freshLines, freshDiagnoses } = await reloadStructure({ lines: true, diagnoses: true })
      const latest = freshLines.find((item) => item.id === pointerLine.id)
      const diagnosisIds = freshDiagnoses.map((item) => item.id)
      if (
        !latest ||
        JSON.stringify(latest.claimDiagnosisIds) !== JSON.stringify(pointerBaseline.line.claimDiagnosisIds) ||
        JSON.stringify(diagnosisIds) !== JSON.stringify(pointerBaseline.diagnoses.map((item) => item.id))
      ) {
        if (latest) {
          setPointerLine(latest)
          setPointerBaseline({ line: latest, diagnoses: freshDiagnoses })
          setPointerIds(latest.claimDiagnosisIds.filter((id) => diagnosisIds.includes(id)))
        }
        setPointerNotice('The line or diagnosis list changed while this dialog was open. The latest state is shown; review and save again.')
        onStructureChanged()
        return
      }
      if (pointerIds.length === 0 && !confirmClear) {
        setPointerNotice('Confirm clearing all diagnosis links before saving.')
        return
      }
      if (new Set(pointerIds).size !== pointerIds.length || pointerIds.some((id) => !diagnosisIds.includes(id))) {
        setPointerNotice('Only unique active diagnoses from this claim can be linked.')
        return
      }
      await mutations.setLineDiagnoses.mutateAsync({ lineId: pointerLine.id, diagnosisIds: pointerIds })
      setPointerLine(null)
      setPointerBaseline(null)
      onStructureChanged()
    })

  return (
    <section className="space-y-4 border-t border-slate-200 pt-4" aria-labelledby="claim-structure-title">
      <div>
        <h3 id="claim-structure-title" className="font-semibold text-slate-950">Claim structure</h3>
        <p className="text-xs text-slate-600">Only exact encounter source IDs in this assessment&apos;s handoff are eligible. Source facts remain read-only.</p>
      </div>
      <div ref={messagesRef} className="scroll-mb-6 scroll-mt-24 space-y-4 empty:hidden">
        {(failure || mutations.addLine.error || mutations.reorderLines.error || mutations.removeLine.error ||
          mutations.addDiagnosis.error || mutations.reorderDiagnoses.error || mutations.removeDiagnosis.error || mutations.setLineDiagnoses.error) && (
          <Alert tone="danger">{failure || 'A claim structure change failed. Refresh the claim before trying again.'}</Alert>
        )}
        {notice && <Alert tone="danger">{notice}</Alert>}
        {sourceConflict.sourceIds.length > 0 && (
          <Alert tone="danger">
            The server refused source {sourceConflict.sourceIds.join(', ')} because it is not in this claim&apos;s handoff. Edits and pricing are blocked.
            Refresh claim and encounter sources. They stay blocked while that source is still offered; in that case, run a new validation and readiness assessment.
          </Alert>
        )}
      </div>
      {sourceLoading && <Skeleton className="h-12 w-full" />}
      {hasSourceError && <Alert tone="danger">Encounter sources could not be refreshed. Source selection is paused.</Alert>}
      {!canReadActivities && <p className="text-sm text-slate-600">Encounter activities are not available to you; line source selection is hidden.</p>}
      {!canReadEncounterDiagnoses && <p className="text-sm text-slate-600">Encounter diagnoses are not available to you; diagnosis source selection is hidden.</p>}
      {missingActivities.length > 0 && (
        <Alert>Unresolved activity references: {missingActivities.join(', ')}. Refresh encounter activities before editing.</Alert>
      )}
      {missingDiagnoses.length > 0 && (
        <Alert>Unresolved diagnosis references: {missingDiagnoses.join(', ')}. Refresh encounter diagnoses before editing.</Alert>
      )}
      <Button
        type="button"
        className={secondaryButton}
        disabled={sourceLoading || readsForbidden}
        onClick={() => void refreshSources()}
      >
        Refresh claim and encounter sources
      </Button>

      <div className="space-y-2">
        <h4 className="font-medium">Diagnoses</h4>
        <p className="text-xs text-slate-600">Role changes are remove + re-add; relink affected lines to the new claim diagnosis ID.</p>
        {!canReadDiagnoses && <p className="text-sm text-slate-600">Claim diagnoses are not available to you.</p>}
        {canReadDiagnoses && diagnoses.isPending && <Skeleton className="h-10 w-full" />}
        {diagnoses.isError && <Alert tone="danger">Claim diagnoses could not be loaded. Editing is paused.</Alert>}
        {activeClaimDiagnoses.length === 0 && activeDiagnosesResult && !diagnoses.isError && <EmptyState title="No diagnoses assigned to this claim" />}
        {activeClaimDiagnoses.length > 0 && (
          <ReorderableList
            items={activeClaimDiagnoses}
            itemLabel={(diagnosis) => `diagnosis ${diagnosis.source.code}`}
            maxHeight="max-h-40"
            reorderable={can('claimDiagnosis.update')}
            disabled={diagnosesBlocked || !canReadLines}
            onMove={(id, toIndex) => void reorder('diagnosis', id, toIndex)}
          >
            {(diagnosis) => (
              <div className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                <span>
                  {diagnosis.sequence}. {diagnosis.source.code} — {diagnosis.source.displayName}
                  <span className="ml-2 font-medium">{diagnosis.roleCode}</span>
                  <span className="block break-all text-xs text-slate-500">Source diagnosis: {diagnosis.encounterDiagnosisId}</span>
                </span>
                {can('claimDiagnosis.update') && (
                  <div className="flex gap-2">
                    <Dialog
                      trigger={<Button type="button" className={secondaryButton} disabled={diagnosesBlocked || !canReadLines}>Remove</Button>}
                      title="Remove claim diagnosis"
                      open={removeDiagnosisId === diagnosis.id}
                      onOpenChange={(open) => setRemoveDiagnosisId(open ? diagnosis.id : '')}
                    >
                      <p className="text-sm text-slate-700">Removing this diagnosis clears its links from active claim lines. The encounter diagnosis is unchanged.</p>
                      <p className="mt-2 text-xs text-slate-600">
                        Affected lines: {activeLines.filter((line) => line.claimDiagnosisIds.includes(diagnosis.id)).map((line) => `${line.sequence} (${line.id})`).join(', ') || 'none'}
                      </p>
                      <Button
                        type="button"
                        className="mt-4"
                        disabled={editBlocked}
                        onClick={() =>
                          void withFailure(async () => {
                            const { freshDiagnoses, freshLines } = await reloadStructure({ lines: true, diagnoses: true })
                            const fresh = freshDiagnoses.find((item) => item.id === diagnosis.id)
                            const currentAffected = freshLines
                              .filter((line) => line.claimDiagnosisIds.includes(diagnosis.id))
                              .map((line) => line.id)
                            const shownAffected = activeLines
                              .filter((line) => line.claimDiagnosisIds.includes(diagnosis.id))
                              .map((line) => line.id)
                            if (!fresh || JSON.stringify(fresh) !== JSON.stringify(diagnosis) || JSON.stringify(currentAffected) !== JSON.stringify(shownAffected)) {
                              setNotice('This diagnosis changed while the confirmation was open. Review the refreshed state before removing it.')
                              setRemoveDiagnosisId('')
                              onStructureChanged()
                              return
                            }
                            await mutations.removeDiagnosis.mutateAsync(diagnosis.id)
                            setRemoveDiagnosisId('')
                            onStructureChanged()
                          })
                        }
                      >
                        Confirm removal
                      </Button>
                    </Dialog>
                  </div>
                )}
              </div>
            )}
          </ReorderableList>
        )}
        {can('claimDiagnosis.create') && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              if (!newDiagnosisId || !roleCode || !diagnosisSourceWritable || diagnosesBlocked) return
              void withFailure(async () => {
                await mutations.addDiagnosis.mutateAsync({ sourceId: newDiagnosisId, roleCode })
                setNewDiagnosisId('')
                setRoleCode('')
                onStructureChanged()
              })
            }}
          >
            <label className="min-w-52 flex-1 text-sm">
              Encounter diagnosis
              <select className="mt-1 min-h-10 w-full rounded-md border border-slate-300 bg-white px-3" value={newDiagnosisId} onChange={(event) => setNewDiagnosisId(event.target.value)} disabled={diagnosesBlocked || !diagnosisSourceWritable}>
                <option value="">Choose an eligible diagnosis</option>
                {availableDiagnoses.map((diagnosis: EncounterDiagnosis) => (
                  <option key={diagnosis.id} value={diagnosis.id}>{diagnosis.diagnosisCode.code} — {diagnosis.diagnosisCode.displayName}</option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              Role <span aria-hidden="true" className="text-red-600">*</span>
              <select aria-required="true" className="mt-1 min-h-10 rounded-md border border-slate-300 bg-white px-3" value={roleCode} onChange={(event) => setRoleCode(event.target.value as typeof roleCode)} disabled={diagnosesBlocked || !diagnosisSourceWritable}>
                <option value="">Choose role</option>
                {roleCodes.map((role) => <option key={role} value={role}>{role}</option>)}
              </select>
            </label>
            <Button type="submit" disabled={diagnosesBlocked || !diagnosisSourceWritable || !newDiagnosisId || !roleCode}>Add diagnosis</Button>
          </form>
        )}
      </div>

      <div className="space-y-2">
        <h4 className="font-medium">Service lines</h4>
        {!canReadLines && <p className="text-sm text-slate-600">Claim lines are not available to you.</p>}
        {canReadLines && lines.isPending && <Skeleton className="h-10 w-full" />}
        {lines.isError && <Alert tone="danger">Claim lines could not be loaded. Editing is paused.</Alert>}
        {activeLines.length === 0 && activeLinesResult && !lines.isError && <EmptyState title="No service lines on this claim" />}
        {activeLines.length > 0 && (
          <ReorderableList
            items={activeLines}
            itemLabel={(line) => `line ${line.sequence}`}
            maxHeight="max-h-80"
            reorderable={can('claimLine.update')}
            disabled={linesBlocked}
            onMove={(id, toIndex) => void reorder('line', id, toIndex)}
          >
            {(line) => (
              <LineRow
                line={line}
                activeDiagnoses={activeClaimDiagnoses}
                disabled={linesBlocked}
                linkDisabled={pointersBlocked}
                canUpdate={can('claimLine.update')}
                sourceEligible={handoff ? activityRefs.includes(line.source.encounterActivityId) : true}
                onOpenPointers={(trigger) => {
                  pointerTriggerRef.current = trigger
                  void openPointers(line)
                }}
                onRemove={() =>
                  withFailure(async () => {
                    const { freshLines } = await reloadStructure({ lines: true, diagnoses: false })
                    const fresh = freshLines.find((item) => item.id === line.id)
                    if (!fresh || JSON.stringify(fresh) !== JSON.stringify(line)) {
                      setNotice('This line changed while confirmation was open. Review the refreshed state before removing it.')
                      onStructureChanged()
                      return
                    }
                    await mutations.removeLine.mutateAsync(line.id)
                    onStructureChanged()
                  })
                }
              />
            )}
          </ReorderableList>
        )}
        {can('claimLine.create') && (
          <div className="space-y-2">
            <h5 className="text-sm font-medium">Eligible encounter activities</h5>
            {availableActivities.length === 0 && activeActivitiesResult && !activities.isError && <EmptyState title="No eligible activities available" />}
            {availableActivities.map((activity) => (
              <div key={activity.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 p-3 text-sm">
                <span className="min-w-0 flex-1"><ActivitySource activity={activity} /><span className="block break-all text-xs text-slate-500">Source activity: {activity.id}</span></span>
                <Button
                  type="button"
                  className={secondaryButton}
                  disabled={linesBlocked || !activitySourceWritable}
                  onClick={() =>
                    void withFailure(async () => {
                      await mutations.addLine.mutateAsync({ sourceId: activity.id })
                      onStructureChanged()
                    })
                  }
                >
                  Add service line
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {pointerLine && (
        <Dialog
          trigger={<span />}
          title="Link line to diagnoses"
          open={pointerLine !== null}
          onOpenChange={(open) => {
            if (!open) {
              setPointerLine(null)
              setPointerBaseline(null)
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            pointerTriggerRef.current?.focus()
          }}
        >
          <p className="text-sm text-slate-600">Choose the active claim diagnosis IDs for this line. Saving replaces the complete link set.</p>
          <div className="mt-3 space-y-2">
            {activeClaimDiagnoses.map((diagnosis) => (
              <label key={diagnosis.id} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={pointerIds.includes(diagnosis.id)}
                  disabled={editBlocked}
                  onChange={(event) => {
                    setPointerIds(event.target.checked ? [...pointerIds, diagnosis.id] : pointerIds.filter((id) => id !== diagnosis.id))
                    setConfirmClear(false)
                  }}
                />
                <span>{diagnosis.source.code} — {diagnosis.source.displayName} · {diagnosis.roleCode}</span>
              </label>
            ))}
          </div>
          {pointerIds.length === 0 && (
            <label className="mt-3 flex items-start gap-2 text-sm text-amber-900">
              <input type="checkbox" checked={confirmClear} onChange={(event) => setConfirmClear(event.target.checked)} />
              Confirm clearing all diagnosis links.
            </label>
          )}
          {pointerNotice && <Alert>{pointerNotice}</Alert>}
          <Button type="button" className="mt-4" disabled={editBlocked} onClick={() => void savePointers()}>Save diagnosis links</Button>
        </Dialog>
      )}
    </section>
  )
}
