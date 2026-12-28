import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useOrganization } from '../../shared/organization/useOrganization.ts'
import { contextKeys } from '../encounter-context/encounter-context.queries.ts'
import { addEncounterDiagnosis, listEncounterDiagnoses, removeEncounterDiagnosis, reorderEncounterDiagnoses } from './encounter-diagnosis.api.ts'

// No optimistic writes. Reorder and remove return the server's new active list, which replaces the
// cached list; every mutation also refetches the billing context.

export const diagnosisKeys = {
  byEncounter: (organizationId: string, encounterId: string) => ['encounter-diagnoses', organizationId, encounterId] as const,
}

export function useEncounterDiagnoses(encounterId: string, enabled: boolean) {
  const { organizationId } = useOrganization()
  return useQuery({
    queryKey: diagnosisKeys.byEncounter(organizationId, encounterId),
    queryFn: async ({ signal }) => (await listEncounterDiagnoses(encounterId, signal)).items,
    enabled: enabled && organizationId !== '' && encounterId !== '',
  })
}

export function useDiagnosisMutations(encounterId: string) {
  const { organizationId } = useOrganization()
  const client = useQueryClient()
  const refreshContext = () => client.invalidateQueries({ queryKey: contextKeys.detail(encounterId) })

  const add = useMutation({
    mutationFn: (diagnosisCodeId: string) => addEncounterDiagnosis(encounterId, diagnosisCodeId),
    onSuccess: async () => {
      await Promise.all([client.invalidateQueries({ queryKey: diagnosisKeys.byEncounter(organizationId, encounterId) }), refreshContext()])
    },
  })

  const reorder = useMutation({
    mutationFn: (encounterDiagnosisIds: string[]) => reorderEncounterDiagnoses(encounterId, encounterDiagnosisIds),
    onSuccess: async (result) => {
      client.setQueryData(diagnosisKeys.byEncounter(organizationId, encounterId), result.items)
      await refreshContext()
    },
  })

  const remove = useMutation({
    mutationFn: (encounterDiagnosisId: string) => removeEncounterDiagnosis(encounterDiagnosisId),
    onSuccess: async (result) => {
      client.setQueryData(diagnosisKeys.byEncounter(organizationId, encounterId), result.items)
      await refreshContext()
    },
  })

  return { add, reorder, remove }
}
