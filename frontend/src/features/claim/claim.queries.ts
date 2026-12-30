import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  addClaimDiagnosis,
  addClaimLine,
  createClaim,
  createPricingRun,
  getClaim,
  getPricingRun,
  getRunCodingReceipts,
  listClaimDiagnoses,
  listClaimLines,
  listEncounterClaims,
  listPricingRuns,
  removeClaimDiagnosis,
  removeClaimLine,
  reorderClaimDiagnoses,
  reorderClaimLines,
  setClaimLineDiagnoses,
} from './claim.api.ts'

export const claimKeys = {
  encounterClaims: (organizationId: string, encounterId: string) => ['claims', organizationId, 'encounter', encounterId] as const,
  detail: (organizationId: string, claimId: string) => ['claim', organizationId, claimId] as const,
  lines: (organizationId: string, claimId: string) => ['claim-lines', organizationId, claimId] as const,
  diagnoses: (organizationId: string, claimId: string) => ['claim-diagnoses', organizationId, claimId] as const,
  pricingRuns: (organizationId: string, claimId: string) => ['claim-pricing-runs', organizationId, claimId] as const,
  pricingRun: (organizationId: string, claimId: string, pricingRunId: string) => ['claim-pricing-run', organizationId, claimId, pricingRunId] as const,
  codingReceipts: (organizationId: string, runId: string) => ['coding-receipts', organizationId, runId] as const,
  pricingCreate: (organizationId: string, claimId: string) => ['claim-pricing-create', organizationId, claimId] as const,
}

export function useEncounterClaims(organizationId: string, encounterId: string, enabled: boolean) {
  return useQuery({
    queryKey: claimKeys.encounterClaims(organizationId, encounterId),
    queryFn: async ({ signal }) => (await listEncounterClaims(encounterId, signal)).items,
    enabled: enabled && organizationId !== '' && encounterId !== '',
    retry: false,
  })
}

export function useClaimDetail(organizationId: string, claimId: string, enabled: boolean) {
  return useQuery({
    queryKey: claimKeys.detail(organizationId, claimId),
    queryFn: ({ signal }) => getClaim(claimId, signal),
    enabled: enabled && organizationId !== '' && claimId !== '',
    retry: false,
  })
}

export function useClaimLines(organizationId: string, claimId: string, enabled: boolean) {
  return useQuery({
    queryKey: claimKeys.lines(organizationId, claimId),
    queryFn: async ({ signal }) => (await listClaimLines(claimId, signal)).items.filter((line) => line.removedAt === null),
    enabled: enabled && organizationId !== '' && claimId !== '',
    retry: false,
  })
}

export function useClaimDiagnoses(organizationId: string, claimId: string, enabled: boolean) {
  return useQuery({
    queryKey: claimKeys.diagnoses(organizationId, claimId),
    queryFn: async ({ signal }) => (await listClaimDiagnoses(claimId, signal)).items.filter((diagnosis) => diagnosis.removedAt === null),
    enabled: enabled && organizationId !== '' && claimId !== '',
    retry: false,
  })
}

export function usePricingRuns(organizationId: string, claimId: string, enabled: boolean) {
  return useQuery({
    queryKey: claimKeys.pricingRuns(organizationId, claimId),
    queryFn: async ({ signal }) => (await listPricingRuns(claimId, signal)).items,
    enabled: enabled && organizationId !== '' && claimId !== '',
    retry: false,
  })
}

export function usePricingRun(organizationId: string, claimId: string, runId: string, enabled: boolean) {
  return useQuery({
    queryKey: claimKeys.pricingRun(organizationId, claimId, runId),
    queryFn: ({ signal }) => getPricingRun(runId, signal),
    enabled: enabled && organizationId !== '' && claimId !== '' && runId !== '',
    retry: false,
  })
}

export function useRunCodingReceipts(organizationId: string, runId: string, enabled: boolean) {
  return useQuery({
    queryKey: claimKeys.codingReceipts(organizationId, runId),
    queryFn: ({ signal }) => getRunCodingReceipts(runId, signal),
    enabled: enabled && organizationId !== '' && runId !== '',
    retry: false,
  })
}

export function useCreateClaim(organizationId: string, encounterId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: createClaim,
    retry: 0,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: claimKeys.encounterClaims(organizationId, encounterId) })
    },
  })
}

export function useClaimStructureMutations(organizationId: string, claimId: string, encounterId: string) {
  const client = useQueryClient()
  const refresh = async () => {
    await Promise.all([
      client.refetchQueries({ queryKey: claimKeys.lines(organizationId, claimId), type: 'active' }),
      client.refetchQueries({ queryKey: claimKeys.diagnoses(organizationId, claimId), type: 'active' }),
      client.invalidateQueries({ queryKey: claimKeys.pricingRuns(organizationId, claimId) }),
    ])
  }
  const options = { retry: 0, scope: { id: claimId }, onSuccess: refresh }
  return {
    addLine: useMutation({ ...options, mutationFn: (sourceId: string) => addClaimLine(claimId, sourceId) }),
    reorderLines: useMutation({ ...options, mutationFn: (ids: string[]) => reorderClaimLines(claimId, ids) }),
    removeLine: useMutation({ ...options, mutationFn: removeClaimLine }),
    addDiagnosis: useMutation({
      ...options,
      mutationFn: ({ sourceId, roleCode }: { sourceId: string; roleCode: string }) => addClaimDiagnosis(claimId, sourceId, roleCode),
    }),
    reorderDiagnoses: useMutation({ ...options, mutationFn: (ids: string[]) => reorderClaimDiagnoses(claimId, ids) }),
    removeDiagnosis: useMutation({ ...options, mutationFn: removeClaimDiagnosis }),
    setLineDiagnoses: useMutation({
      ...options,
      mutationFn: ({ lineId, diagnosisIds }: { lineId: string; diagnosisIds: string[] }) => setClaimLineDiagnoses(lineId, diagnosisIds),
    }),
    async refresh() {
      await Promise.all([
        client.refetchQueries({ queryKey: claimKeys.lines(organizationId, claimId), type: 'active' }),
        client.refetchQueries({ queryKey: claimKeys.diagnoses(organizationId, claimId), type: 'active' }),
      ])
      await client.invalidateQueries({ queryKey: claimKeys.pricingRuns(organizationId, claimId) })
      await client.invalidateQueries({ queryKey: claimKeys.detail(organizationId, claimId) })
      await client.invalidateQueries({ queryKey: claimKeys.encounterClaims(organizationId, encounterId) })
    },
  }
}

export function useCreatePricingRun(organizationId: string, claimId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationKey: claimKeys.pricingCreate(organizationId, claimId),
    mutationFn: () => createPricingRun(claimId),
    retry: 0,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: claimKeys.pricingRuns(organizationId, claimId) })
    },
  })
}
