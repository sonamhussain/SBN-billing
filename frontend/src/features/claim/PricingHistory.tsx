import { useState } from 'react'
import type { PricingRun } from './claim.types.ts'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import { ApiClientError } from '../../shared/api/client.ts'
import { usePermission } from '../../shared/auth/usePermission.ts'
import { describeApiFailure } from '../../shared/api/error-message.ts'
import { formatInstantPrecise } from '../../shared/format/date.ts'
import { Alert } from '../../shared/ui/Alert.tsx'
import { Button } from '../../shared/ui/Button.tsx'
import { EmptyState } from '../../shared/ui/EmptyState.tsx'
import { Skeleton } from '../../shared/ui/Skeleton.tsx'
import { claimKeys, useCreatePricingRun, usePricingRun, usePricingRuns } from './claim.queries.ts'
import { pricingRunData, refreshRequiredConflict } from './claim-state.ts'

const secondaryButton = 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50'

function isInaccessible(error: unknown) {
  return error instanceof ApiClientError && (error.status === 403 || error.status === 404)
}

export function PricingHistory({
  organizationId,
  claimId,
  structureWritable,
  writesBlocked,
  onStaleConflict,
}: {
  organizationId: string
  claimId: string
  structureWritable: boolean
  writesBlocked: boolean
  onStaleConflict: () => Promise<void>
}) {
  const client = useQueryClient()
  const { can } = usePermission()
  const readable = can('claimPricing.read')
  const runs = usePricingRuns(organizationId, claimId, readable)
  const [selectedRunId, setSelectedRunId] = useState('')
  const [createdRun, setCreatedRun] = useState<PricingRun | null>(null)
  const [allowCreateAgain, setAllowCreateAgain] = useState(false)
  const selected = usePricingRun(organizationId, claimId, selectedRunId, readable)
  const create = useCreatePricingRun(organizationId, claimId)
  const pendingMutations = useIsMutating({
    mutationKey: claimKeys.pricingCreate(organizationId, claimId),
    status: 'pending',
  })
  const pricingPending = create.isPending || pendingMutations > 0
  const canCreate = can('claimPricing.create')
  const requestErrorCode =
    create.error && typeof create.error === 'object' && 'code' in create.error ? String(create.error.code) : ''
  const isContextUnresolved = requestErrorCode === 'PRICING_COMMERCIAL_CONTEXT_UNRESOLVED'
  const visibleRuns = readable && !isInaccessible(runs.error) ? runs.data : undefined
  const runsInaccessible = isInaccessible(runs.error)
  const selectedRunData = pricingRunData(
    readable,
    selected.error,
    selected.data,
    selectedRunId,
    createdRun,
    isInaccessible,
    runsInaccessible,
  )

  return (
    <section className="space-y-3 border-t border-slate-200 pt-4" aria-labelledby="pricing-history-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 id="pricing-history-title" className="font-semibold text-slate-950">Pricing runs</h3>
          <p className="text-xs text-slate-600">Each deliberate run is saved separately against the claim&apos;s bound tariff version.</p>
        </div>
        {canCreate && (
          <Button
            type="button"
            disabled={!structureWritable || writesBlocked || pricingPending || create.isError || runs.isFetching ||
              (!readable && create.isSuccess && !allowCreateAgain) ||
              (readable && (runs.isError || selected.isError || selected.isFetching))}
            onClick={() => {
              if (!readable && create.isSuccess && !allowCreateAgain) {
                create.reset()
                setAllowCreateAgain(true)
                return
              }
              create.mutate(undefined, {
                onSuccess: (result) => {
                  setSelectedRunId(result.id)
                  setCreatedRun(result)
                },
                onError: (error) => {
                  void client.invalidateQueries({ queryKey: claimKeys.pricingRuns(organizationId, claimId) })
                  void client.invalidateQueries({ queryKey: claimKeys.detail(organizationId, claimId) })
                  if (refreshRequiredConflict(error)) void onStaleConflict()
                },
              })
            }}
          >
            {pricingPending ? 'Running pricing…' : !readable && create.isSuccess && !allowCreateAgain ? 'Run again' : 'Run pricing'}
          </Button>
        )}
      </div>
      {!readable && <p className="text-sm text-slate-600">Pricing history is not available to you.</p>}
      {!readable && create.isSuccess && createdRun && (
        <Alert>Pricing run {createdRun.id} was saved successfully. Its result is available to users with pricing history access.</Alert>
      )}
      {readable && runs.isPending && <Skeleton className="h-12 w-full" />}
      {runs.isError && (
        <div className="space-y-2">
          <Alert tone="danger">{describeApiFailure(runs.error, 'Pricing history')}</Alert>
          {!isInaccessible(runs.error) && (
            <Button type="button" className={secondaryButton} disabled={runs.isFetching} onClick={() => void runs.refetch()}>
              Refresh pricing history
            </Button>
          )}
        </div>
      )}
      {visibleRuns && visibleRuns.length === 0 && <EmptyState title="No pricing runs saved" />}
      {visibleRuns && visibleRuns.length > 0 && (
        <ul className="divide-y divide-slate-200 rounded-md border border-slate-200">
          {visibleRuns.map((run) => (
            <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
              <span>
                <span className="font-medium">{run.overallResult}</span>
                <span className="ml-2 text-xs text-slate-600">
                  {run.pricedCount}/{run.lineCount} lines · {formatInstantPrecise(run.evaluatedAt)} · tariff version {run.tariffScheduleVersionId}
                </span>
              </span>
              <Button
                type="button"
                className={secondaryButton}
                aria-pressed={selectedRunId === run.id}
                onClick={() => {
                  setSelectedRunId(run.id)
                  setCreatedRun(null)
                }}
              >
                {selectedRunId === run.id ? 'Selected run' : 'Inspect run'}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {selectedRunId && (
        <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
          {readable && selected.isPending && <Skeleton className="h-16 w-full" />}
          {selected.isError && <Alert tone="danger">{describeApiFailure(selected.error, 'Pricing run')}</Alert>}
          {selected.isError && !isInaccessible(selected.error) && (
            <Button type="button" className={secondaryButton} disabled={selected.isFetching} onClick={() => void selected.refetch()}>
              Refresh selected run
            </Button>
          )}
          {selectedRunData && (
            <div className="space-y-3">
              <div>
                <p className="font-medium text-slate-950">
                  {selectedRunData.overallResult} · evaluated {formatInstantPrecise(selectedRunData.evaluatedAt)}
                </p>
                <p className="text-xs text-slate-600">
                  Run {selectedRunData.id} · tariff version {selectedRunData.tariffScheduleVersionId} · {selectedRunData.pricedCount}/{selectedRunData.lineCount} lines priced
                </p>
                {selectedRunData.overallResult === 'PRICED' && (
                  <p className="mt-1 text-sm font-medium">
                    Total {selectedRunData.totalExtendedTariffAmount ?? '—'} {selectedRunData.currencyCode ?? ''}
                  </p>
                )}
                {selectedRunData.overallResult === 'INCOMPLETE' && <p className="mt-1 text-sm">Incomplete run — no claim total is available.</p>}
              </div>
              {selectedRunData.lines.length === 0 ? (
                <p className="text-sm text-slate-600">This run contains no evaluated lines.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[42rem] text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-300 text-slate-600">
                        <th className="py-2 pr-3">Line at evaluation</th>
                        <th className="py-2 pr-3">Quantity</th>
                        <th className="py-2 pr-3">Unit tariff</th>
                        <th className="py-2 pr-3">Outcome</th>
                        <th className="py-2 pr-3">Amount</th>
                        <th className="py-2">Currency</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedRunData.lines.map((line) => (
                        <tr key={line.claimLineId} className="border-b border-slate-200">
                          <td className="py-2 pr-3">{line.lineSequenceAtEvaluation} · {line.claimLineId}</td>
                          <td className="py-2 pr-3">{line.quantityAtEvaluation}</td>
                          <td className="py-2 pr-3">{line.unitTariffAmount ?? '—'}</td>
                          <td className="py-2 pr-3">{line.outcome}</td>
                          <td className="py-2 pr-3">{line.extendedTariffAmount ?? '—'}</td>
                          <td className="py-2">{line.currencyCode ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {create.isError && (
        <div className="space-y-2">
          <Alert tone="danger">
            {isContextUnresolved
              ? 'Pricing was refused because the bound commercial context is unresolved. Review the bound provider contract and tariff setup; no pricing run was saved.'
              : describeApiFailure(create.error, 'Pricing')}
          </Alert>
          <p className="text-xs text-slate-600">No request is retried. Refresh the saved run history and claim before another deliberate pricing request.</p>
          {readable && (
            <Button
              type="button"
              className={secondaryButton}
              disabled={runs.isFetching}
              onClick={async () => {
                const refreshed = await runs.refetch()
                await client.refetchQueries({ queryKey: claimKeys.detail(organizationId, claimId), type: 'active' })
                if (!refreshed.isError) create.reset()
              }}
            >
              Refresh claim and pricing history
            </Button>
          )}
        </div>
      )}
    </section>
  )
}
