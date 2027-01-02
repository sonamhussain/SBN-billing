import { apiRequest } from '../../shared/api/client.ts'

// FE-03 — read-only A2/A4.2 master reads the Encounter workspace needs for human-readable options and
// labels. Only existing routes: there is no organization-wide Facility list, so Facility names are read
// by ID from a Clinician's recorded facility assignments.

export type ClinicianOption = { id: string; displayName: string }
export type FacilityLabel = { id: string; name: string }
export type ServiceOption = { id: string; internalCode: string; displayName: string }
export type ProcedureCodeOption = {
  id: string
  internalCode: string
  displayName: string
  codeSystem: string | null
  externalCode: string | null
}
export type DiagnosisCodeOption = { id: string; code: string; displayName: string }

// A4.2 — a recorded period in which a Clinician practised at a Facility. A chooser aid only: the
// backend resolves the exact assignment for the service date.
export type ClinicianFacilityAssignment = {
  id: string
  clinicianId: string
  facilityId: string
  effectiveFrom: string
  effectiveTo: string | null
}

async function items<T>(path: string, signal?: AbortSignal) {
  return (await apiRequest<{ items: T[] }>(path, { signal })).items
}

export const listClinicians = (organizationId: string, signal?: AbortSignal) => items<ClinicianOption>(`/api/organizations/${organizationId}/clinicians`, signal)
export const listServices = (organizationId: string, signal?: AbortSignal) => items<ServiceOption>(`/api/organizations/${organizationId}/services`, signal)
export const listProcedureCodes = (organizationId: string, signal?: AbortSignal) =>
  items<ProcedureCodeOption>(`/api/organizations/${organizationId}/procedure-codes`, signal)
export const listDiagnosisCodes = (organizationId: string, signal?: AbortSignal) =>
  items<DiagnosisCodeOption>(`/api/organizations/${organizationId}/diagnosis-codes`, signal)
export const listFacilityAssignments = (clinicianId: string, signal?: AbortSignal) =>
  items<ClinicianFacilityAssignment>(`/api/clinicians/${clinicianId}/facility-assignments`, signal)

export const getClinician = (id: string, signal?: AbortSignal) => apiRequest<ClinicianOption>(`/api/clinicians/${id}`, { signal })
export const getFacility = (id: string, signal?: AbortSignal) => apiRequest<FacilityLabel>(`/api/facilities/${id}`, { signal })
export const getService = (id: string, signal?: AbortSignal) => apiRequest<ServiceOption>(`/api/services/${id}`, { signal })
export const getProcedureCode = (id: string, signal?: AbortSignal) => apiRequest<ProcedureCodeOption>(`/api/procedure-codes/${id}`, { signal })
export const getDiagnosisCode = (id: string, signal?: AbortSignal) => apiRequest<DiagnosisCodeOption>(`/api/diagnosis-codes/${id}`, { signal })
