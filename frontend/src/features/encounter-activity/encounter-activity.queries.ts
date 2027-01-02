import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useOrganization } from '../../shared/organization/useOrganization.ts'
import { contextKeys } from '../encounter-context/encounter-context.queries.ts'
import { createEncounterActivity, listEncounterActivities, removeEncounterActivity } from './encounter-activity.api.ts'
import type { EncounterActivityInput } from './encounter-activity.types.ts'

// No optimistic writes: the active list and the billing context are refetched after the server confirms.

export const activityKeys = {
  byEncounter: (organizationId: string, encounterId: string) => ['encounter-activities', organizationId, encounterId] as const,
}

export function useEncounterActivities(encounterId: string, enabled: boolean) {
  const { organizationId } = useOrganization()
  return useQuery({
    queryKey: activityKeys.byEncounter(organizationId, encounterId),
    queryFn: async ({ signal }) => (await listEncounterActivities(encounterId, signal)).items,
    enabled: enabled && organizationId !== '' && encounterId !== '',
  })
}

export function useActivityMutations(encounterId: string) {
  const { organizationId } = useOrganization()
  const client = useQueryClient()
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: activityKeys.byEncounter(organizationId, encounterId) }),
      client.invalidateQueries({ queryKey: contextKeys.detail(encounterId) }),
    ])

  const create = useMutation({
    mutationFn: (input: EncounterActivityInput) => createEncounterActivity(encounterId, input),
    onSuccess: refresh,
  })

  const remove = useMutation({
    mutationFn: (encounterActivityId: string) => removeEncounterActivity(encounterActivityId),
    onSuccess: refresh,
  })

  return { create, remove }
}
